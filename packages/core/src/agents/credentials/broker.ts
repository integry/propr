import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { AgentType } from '../types.js';
import {
    CredentialStoreLeaseRevokedError, withCredentialStoreLock, type CredentialStoreLease, type CredentialStoreLockOptions,
} from './credentialStoreLock.js';
import { noteStagedClaudeLogin } from './claudeRunLogin.js';
import { hasCompleteClaudeOAuthLogin } from './claudeCredentialRefresh.js';
import { isLegacyOpenCodeDatabase, isLegacyOpenCodeStoreFile, isManagedOpenCodeLogin, refreshOpenCodeLogin } from './openCodeLoginDatabase.js';
import { mergePiCredentialRefreshes } from './piCredentialRefresh.js';
import { parseDotenv } from './dotenv.js';
import { operatorMutatedSince, readOperatorMutations, type OperatorMutationState } from './operatorMutations.js';
import {
    isLoginCredentialEntry, providerCredentialManifest, type CredentialStoreKind, type ProviderCredentialManifest,
} from './providerManifests.js';

import { CredentialBrokerError, lstatInside, readRegularFileInside, type BoundedFileRead } from './credentialStoreReads.js';
export { CredentialBrokerError, lstatInside, readRegularFileInside, type BoundedFileRead } from './credentialStoreReads.js';

/**
 * Credential broker: materialises a per-run copy of a provider's credential
 * store and writes refreshed tokens back afterwards.
 *
 * The API is transport-neutral. {@link CredentialBroker.materialize} returns
 * the files a run receives (`files`) and the paths it must hand back
 * (`outputs`); {@link CredentialBroker.commit} takes those returned files.
 * The Docker runtime stages the files in a per-run host directory it
 * bind-mounts; a remote runtime can upload them and download the outputs.
 */

export interface CredentialStoreRequest {
    /** Unique within one run; names the store's staging directory. */
    id: string;
    provider: AgentType;
    store: CredentialStoreKind;
    /** Canonical host directory the files are read from and refreshed tokens written to. */
    canonicalRoot: string;
    readOnly?: boolean;
}

export interface CredentialFile {
    /** POSIX path relative to the store root. */
    path: string;
    content: Buffer;
    mode: number;
    mtimeMs: number;
    /** Owner of the canonical file, so a privileged stager can preserve it like `cp -p`. */
    uid: number;
    gid: number;
    refresh: boolean;
}

export type CredentialSkipReason = 'symlink' | 'not-regular' | 'api-key-env' | 'oversized' | 'unmanaged-database';

export interface CredentialStoreBundle {
    id: string;
    provider: AgentType;
    store: CredentialStoreKind;
    canonicalRoot: string;
    files: CredentialFile[];
    /** Directories (relative) to create even when empty, parents first. */
    directories: string[];
    /** Refreshable paths the runtime returns after the run (present or not). */
    outputs: string[];
    skipped: Array<{ path: string; reason: CredentialSkipReason }>;
    /** sha256 of each output at materialisation; `null` when it did not exist. */
    baseline: Record<string, string | null>;
    /** The store's operator mutations, read before its files without the store lock (see `operatorMutations.ts`). */
    operatorMutations: OperatorMutationState;
}

export interface CredentialBundle {
    stores: CredentialStoreBundle[];
    /** Secrets the run receives as environment variables instead of files (e.g. an API key from `.env`). */
    secretEnv: Record<string, string>;
}

export interface ReturnedCredentialFile {
    storeId: string;
    path: string;
    content: Buffer;
    mtimeMs: number;
}

export type CredentialWriteBackOutcome =
    /** Identical to what the run received. */
    | 'unchanged'
    /** The run refreshed it and the canonical copy had not moved: written back. */
    | 'written'
    /** Another writer changed the canonical copy, but the run's copy is newer: written back. */
    | 'written-newer'
    /** The canonical copy is newer, or the returned credential is not an acceptable refresh: kept. */
    | 'kept-canonical'
    /** The operator replaced or removed the credential after the run was staged: kept. */
    | 'kept-operator-change';

export interface CredentialWriteBackResult {
    storeId: string;
    path: string;
    outcome: CredentialWriteBackOutcome;
}

export interface CredentialBrokerOptions {
    lock: CredentialStoreLockOptions;
    /** Bounds a store copy so a misconfigured directory cannot be duplicated per run. */
    maxFiles?: number;
    maxBytes?: number;
    /** Test hook: runs after a replacement is prepared, immediately before it is published. */
    onBeforePublish?: (relative: string) => void;
}

export interface MaterializeOptions {
    /** Variables the run already defines (with a value): API-key runs skip token files, secret files never override. */
    definedEnv?: Iterable<string>;
}

const DEFAULT_MAX_FILES = 2_000;
const DEFAULT_MAX_BYTES = 32 * 1024 * 1024;
const MAX_SECRET_ENV_FILE_BYTES = 64 * 1024;
/** Token files are small; a returned file beyond this is not a credential and is ignored. */
export const MAX_RETURNED_CREDENTIAL_BYTES = 1024 * 1024;

/** Write-back attempts per store; a revoked attempt re-acquires the lock and re-decides from the then-current canonical file. */
const MAX_WRITE_BACK_ATTEMPTS = 3;

// Fingerprints of complete file bytes for change detection, not password
// verifiers. Preserve the digest format used by durable Fly recovery metadata.
const sha256 = (content: Buffer): string => createHash('sha256').update(content).digest('hex');

export function openCodeDatabaseInUse(root: string, prefix = ''): boolean {
    return ['-wal', '-shm', '-journal'].some(suffix => !!lstatInside(root, prefix + 'opencode.db' + suffix));
}

type LoginSource = 'legacy' | 'unmanaged-database' | 'oversized' | BoundedFileRead;

/** OpenCode 2 may leave auth.json behind on logout. Decide once, before
 * reading *any* login files, and stage only the database bytes we inspected. */
export function openCodeLoginSource(root: string, prefix: '' | 'xdg-data/opencode/' = ''): LoginSource {
    const file = prefix + 'opencode.db';
    const inUse = () => openCodeDatabaseInUse(root, prefix);
    const legacy = () => isLegacyOpenCodeStoreFile(root, file);
    if (inUse()) return legacy() ? 'legacy' : 'unmanaged-database';
    if (!lstatInside(root, file)) return inUse() ? 'unmanaged-database' : 'legacy';
    const db = readRegularFileInside(root, file, MAX_RETURNED_CREDENTIAL_BYTES);
    if (db === 'oversized') return legacy() ? 'legacy' : 'oversized';
    if (inUse()) return legacy() ? 'legacy' : 'unmanaged-database';
    if (!db) return 'unmanaged-database';
    if (isLegacyOpenCodeDatabase(db.content)) return 'legacy';
    return isManagedOpenCodeLogin(db.content) ? db : 'unmanaged-database';
}

/** The config-tree fallback is also legacy-only; a data mount's authoritative
 * database takes precedence regardless of the ordering of the requests. */
function openCodeSources(requests: readonly CredentialStoreRequest[]): Map<string, LoginSource> {
    const sources = new Map<string, LoginSource>();
    for (const request of requests) {
        if (request.provider === 'opencode' && request.store === 'data') sources.set(request.id, openCodeLoginSource(request.canonicalRoot));
    }
    const legacy = [...sources.values()].every(source => source === 'legacy');
    for (const request of requests) {
        if (request.provider !== 'opencode' || request.store !== 'config') continue;
        const fallback = legacy && openCodeLoginSource(request.canonicalRoot, 'xdg-data/opencode/') === 'legacy';
        sources.set(request.id, fallback ? 'legacy' : 'unmanaged-database');
    }
    return sources;
}

export function assertOpenCodeLoginUnchanged(root: string, expected: Buffer | null, expectedLegacyAuth?: Buffer | null): void {
    const current = readRegularFileInside(root, 'opencode.db', MAX_RETURNED_CREDENTIAL_BYTES);
    const matches = expected ? current && current !== 'oversized' && current.content.equals(expected) : !lstatInside(root, 'opencode.db');
    if (!matches || openCodeDatabaseInUse(root)) throw new CredentialBrokerError('OpenCode database changed or is in use. Close OpenCode and try again.');
    if (expectedLegacyAuth === undefined) return;
    if (expectedLegacyAuth === null) {
        if (!lstatInside(root, 'auth.json')) return;
    } else if (fs.realpathSync(root) === path.resolve(root)) {
        const auth = readRegularFileInside(root, 'auth.json', MAX_RETURNED_CREDENTIAL_BYTES);
        if (auth && auth !== 'oversized' && auth.content.equals(expectedLegacyAuth)) return;
    }
    throw new CredentialBrokerError('OpenCode legacy login changed before saving. Close OpenCode and try again.');
}

class StoreReader {
    private readonly files: CredentialFile[] = [];
    private readonly directories: string[] = [];
    private readonly skipped: CredentialStoreBundle['skipped'] = [];
    private bytes = 0;

    constructor(private readonly root: string, private readonly limits: { maxFiles: number; maxBytes: number }) {}

    readOpenCodeLogin(source: LoginSource): boolean {
        if (typeof source === 'string') {
            if (source !== 'legacy') this.skip('opencode.db', source);
            else {
                const stat = lstatInside(this.root, 'opencode.db');
                if (stat && stat !== 'symlink' && stat.size > MAX_RETURNED_CREDENTIAL_BYTES) this.skip('opencode.db', 'oversized');
            }
            return false;
        }
        this.addReadFile('opencode.db', source, true);
        return true;
    }

    /** Reads one manifest entry; false when a file was left out for exceeding its own `maxBytes`. */
    readEntry(relative: string, type: 'file' | 'directory', refresh: boolean, maxBytes?: number): boolean {
        const stat = lstatInside(this.root, relative);
        if (!stat) return true;
        if (stat === 'symlink') { this.skipped.push({ path: relative, reason: 'symlink' }); return true; }
        if (type === 'file') {
            if (!stat.isFile()) { this.skipped.push({ path: relative, reason: 'not-regular' }); return true; }
            // An entry with its own bound is left out past it instead of failing the whole store.
            if (maxBytes !== undefined && stat.size > maxBytes) { this.skipped.push({ path: relative, reason: 'oversized' }); return false; }
            this.addFile(relative, stat, refresh);
            return true;
        }
        if (!stat.isDirectory()) { this.skipped.push({ path: relative, reason: 'not-regular' }); return true; }
        this.walk(relative);
        return true;
    }

    private walk(relative: string): void {
        this.directories.push(relative);
        for (const name of fs.readdirSync(path.join(this.root, relative)).sort()) {
            const child = `${relative}/${name}`;
            const stat = fs.lstatSync(path.join(this.root, child));
            if (stat.isSymbolicLink()) this.skipped.push({ path: child, reason: 'symlink' });
            else if (stat.isDirectory()) this.walk(child);
            else if (stat.isFile()) this.addFile(child, stat, false);
            else this.skipped.push({ path: child, reason: 'not-regular' });
        }
    }

    private addFile(relative: string, stat: fs.Stats, refresh: boolean): void {
        if (this.files.length + 1 > this.limits.maxFiles || this.bytes + stat.size > this.limits.maxBytes) this.overLimit();
        // Bounded by the remaining budget, so a file growing after the lstat cannot be read whole.
        const read = readRegularFileInside(this.root, relative, this.limits.maxBytes - this.bytes);
        if (read === 'oversized') this.overLimit();
        if (!read) return;
        this.addReadFile(relative, read, refresh);
    }

    private addReadFile(relative: string, read: BoundedFileRead, refresh: boolean): void {
        const { content, stat: readStat } = read;
        if (this.files.length + 1 > this.limits.maxFiles || this.bytes + content.length > this.limits.maxBytes) this.overLimit();
        this.bytes += content.length;
        this.files.push({ path: relative, content, mode: readStat.mode & 0o777, mtimeMs: readStat.mtimeMs, uid: readStat.uid, gid: readStat.gid, refresh });
    }

    private overLimit(): never {
        throw new CredentialBrokerError(
            `Credential store ${this.root} exceeds the per-run copy limit (${this.limits.maxFiles} files / ${this.limits.maxBytes} bytes); ` +
            'trim the directory or set PROPR_AGENT_CREDENTIAL_BROKER=legacy',
        );
    }

    skip(relative: string, reason: CredentialSkipReason): void {
        this.skipped.push({ path: relative, reason });
    }

    result(): Pick<CredentialStoreBundle, 'files' | 'directories' | 'skipped'> {
        return { files: this.files, directories: this.directories, skipped: this.skipped };
    }
}


function ownerFor(root: string, relative: string): { uid: number; gid: number } | undefined {
    let current = path.join(root, relative);
    while (current.startsWith(root)) {
        try { const stat = fs.statSync(current); return { uid: stat.uid, gid: stat.gid }; } catch { /* missing: try the parent */ }
        const parent = path.dirname(current);
        if (parent === current) break;
        current = parent;
    }
    return undefined;
}

const isMissingPath = (error: unknown): boolean => ['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '');

/**
 * Atomically replace `root/relative`, keeping the canonical owner and mode and
 * the run's refresh time. The replacement is prepared in the lease's
 * publication directory and renamed out of it, so once a stale takeover has
 * revoked the lease the rename fails rather than overwriting a newer token.
 */
function writeCanonical(
    root: string, file: ReturnedCredentialFile, mode: number, publication: { lease: CredentialStoreLease; onBeforePublish?: (relative: string) => void },
): void {
    const relative = file.path;
    const { lease, onBeforePublish } = publication;
    const target = path.join(root, relative);
    const parent = path.dirname(target);
    if (lstatInside(root, relative) === 'symlink') {
        throw new CredentialBrokerError(`Refusing to write a refreshed credential through a symlink: ${target}`);
    }
    const owner = ownerFor(root, relative);
    fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
    const temporary = path.join(lease.publicationDir, `${randomBytes(6).toString('hex')}.tmp`);
    let fd: number;
    try { fd = fs.openSync(temporary, 'wx', mode); } catch (error) {
        if (isMissingPath(error)) throw new CredentialStoreLeaseRevokedError(root, lease.epoch);
        throw error;
    }
    try {
        fs.writeSync(fd, file.content);
        if (process.getuid?.() === 0 && owner) fs.fchownSync(fd, owner.uid, owner.gid);
        // open() applied the worker's umask; the rename must carry the canonical mode exactly.
        fs.fchmodSync(fd, mode);
        fs.fsyncSync(fd);
    } catch (error) {
        fs.closeSync(fd);
        fs.rmSync(temporary, { force: true });
        throw error;
    }
    fs.closeSync(fd);
    try {
        const seconds = file.mtimeMs / 1000;
        fs.utimesSync(temporary, seconds, seconds);
        onBeforePublish?.(relative);
        fs.renameSync(temporary, target);
    } catch (error) {
        fs.rmSync(temporary, { force: true });
        // The prepared file moved away with the revoked publication directory.
        if (isMissingPath(error) && !fs.existsSync(lease.publicationDir)) throw new CredentialStoreLeaseRevokedError(root, lease.epoch);
        throw error;
    }
}

/** Copy the store's secret-env file values the run does not define itself into `secretEnv`. */
function extractSecretEnv(
    root: string, manifest: ProviderCredentialManifest, definedEnv: Set<string>, secretEnv: Record<string, string>,
): void {
    for (const source of manifest.secretEnvFiles ?? []) {
        const canonical = readRegularFileInside(root, source.path, MAX_SECRET_ENV_FILE_BYTES);
        if (!canonical || canonical === 'oversized') continue;
        const values = parseDotenv(canonical.content.toString('utf8'));
        for (const name of source.variables) {
            const value = values.get(name);
            if (value && !definedEnv.has(name) && !(name in secretEnv)) secretEnv[name] = value;
        }
    }
}

export class CredentialBroker {
    constructor(private readonly options: CredentialBrokerOptions) {}

    materialize(requests: readonly CredentialStoreRequest[], options: MaterializeOptions = {}): CredentialBundle {
        const definedEnv = new Set(options.definedEnv ?? []);
        const ids = new Set<string>();
        const secretEnv: Record<string, string> = {};
        const plans = requests.map(request => {
            if (ids.has(request.id) || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(request.id)) throw new CredentialBrokerError(`Invalid or duplicate credential store id: ${request.id}`);
            ids.add(request.id);
            const manifest = providerCredentialManifest(request.provider, request.store);
            if (!manifest) throw new CredentialBrokerError(`No credential manifest for ${request.provider} ${request.store} store`);
            // Capture operator mutations before reading any login file, including
            // the database used below to choose between 1.x and 2.x.
            return { request, manifest, operatorMutations: readOperatorMutations(path.resolve(request.canonicalRoot)) };
        });
        const loginSources = openCodeSources(requests);
        const stores = plans.map(({ request, manifest, operatorMutations }) => {
            const source = loginSources.get(request.id);
            const entries = source && source !== 'legacy'
                ? manifest.entries.filter(entry => !isLoginCredentialEntry(entry) || entry.path === 'opencode.db')
                : manifest.entries;
            return this.materializeStore(request, { ...manifest, entries }, { definedEnv, secretEnv, operatorMutations, source });
        });
        return { stores, secretEnv };
    }

    private materializeStore(request: CredentialStoreRequest, manifest: ProviderCredentialManifest, plan: {
        definedEnv: Set<string>; secretEnv: Record<string, string>; operatorMutations: OperatorMutationState; source?: LoginSource;
    }): CredentialStoreBundle {
        const { definedEnv, secretEnv, operatorMutations, source } = plan;
        const root = path.resolve(request.canonicalRoot);
        const reader = new StoreReader(root, { maxFiles: this.options.maxFiles ?? DEFAULT_MAX_FILES, maxBytes: this.options.maxBytes ?? DEFAULT_MAX_BYTES });
        extractSecretEnv(root, manifest, definedEnv, secretEnv);
        // A key the run defines itself or one the broker extracted above (a
        // nonempty value in the store's secret file) both make this an API-key
        // run, so the stored login is withheld either way.
        const apiKeyRun = (manifest.apiKeyEnv ?? []).some(name => definedEnv.has(name) || Boolean(secretEnv[name]));
        const outputs: string[] = [];
        for (const entry of manifest.entries) {
            const refresh = entry.type === 'file' && entry.refresh === true;
            if (apiKeyRun && isLoginCredentialEntry(entry)) { reader.skip(entry.path, 'api-key-env'); continue; }
            const included = source && entry.path === 'opencode.db'
                ? reader.readOpenCodeLogin(source)
                : reader.readEntry(entry.path, entry.type, refresh, entry.type === 'file' ? entry.maxBytes : undefined);
            if (refresh && !request.readOnly && included) outputs.push(entry.path);
        }
        const { files, directories, skipped } = reader.result();
        // The login a Claude run starts with, so its failure is noted against it (see claudeRunLogin.ts).
        if (request.provider === 'claude' && request.store === 'config') {
            noteStagedClaudeLogin(root, files.find(file => file.path === '.credentials.json')?.content);
        }
        const baseline: Record<string, string | null> = {};
        for (const output of outputs) {
            const staged = files.find(candidate => candidate.path === output);
            baseline[output] = staged ? sha256(staged.content) : null;
        }
        return { id: request.id, provider: request.provider, store: request.store, canonicalRoot: root, files, directories, outputs, skipped, baseline, operatorMutations };
    }

    /**
     * Write refreshed token files back to their canonical stores. Only
     * declared outputs are considered; a file the run deleted is never
     * propagated. Each store is updated under its lock: when the canonical
     * file still matches what the run received the refreshed copy is written,
     * otherwise the more recently modified copy wins. A returned Claude OAuth
     * file with either token missing or malformed is never written. An operator
     * replacement or removal after staging is kept, and a removed file is not
     * recreated. A write-back whose lock was taken over as stale before it
     * published re-acquires the lock and
     * decides again against the then-current canonical file.
     */
    async commit(bundle: CredentialBundle, returned: readonly ReturnedCredentialFile[]): Promise<CredentialWriteBackResult[]> {
        const results: CredentialWriteBackResult[] = [];
        for (const store of bundle.stores) {
            const candidates = returned.filter(file => file.storeId === store.id && store.outputs.includes(file.path)
                && file.content.length <= MAX_RETURNED_CREDENTIAL_BYTES);
            const changed = candidates.filter(file => sha256(file.content) !== store.baseline[file.path]);
            for (const file of candidates) if (!changed.includes(file)) results.push({ storeId: store.id, path: file.path, outcome: 'unchanged' });
            let pending = changed;
            for (let attempt = 1; pending.length > 0; attempt++) {
                try {
                    await withCredentialStoreLock(store.canonicalRoot, this.options.lock, lease => {
                        while (pending.length > 0) {
                            results.push({ storeId: store.id, path: pending[0].path, outcome: this.writeBack(store, pending[0], lease) });
                            pending = pending.slice(1);
                        }
                    });
                } catch (error) {
                    if (!(error instanceof CredentialStoreLeaseRevokedError) || attempt >= MAX_WRITE_BACK_ATTEMPTS) throw error;
                }
            }
        }
        return results;
    }

    private refreshLogin(store: CredentialStoreBundle, file: ReturnedCredentialFile, current: BoundedFileRead | undefined, lease: CredentialStoreLease): CredentialWriteBackOutcome {
        if (operatorMutatedSince(store.operatorMutations, readOperatorMutations(store.canonicalRoot), file.path)) return 'kept-operator-change';
        if (!current || sha256(current.content) !== store.baseline[file.path] || openCodeDatabaseInUse(store.canonicalRoot)) return 'kept-canonical';
        const merged = refreshOpenCodeLogin(current.content, file.content);
        if (!merged || merged.length > MAX_RETURNED_CREDENTIAL_BYTES) return 'kept-canonical';
        writeCanonical(store.canonicalRoot, { ...file, content: merged }, current.stat.mode & 0o777, { lease, onBeforePublish: relative => {
            this.options.onBeforePublish?.(relative);
            assertOpenCodeLoginUnchanged(store.canonicalRoot, current.content);
        } });
        return 'written';
    }

    private writeBackOpenCode(store: CredentialStoreBundle, file: ReturnedCredentialFile, current: BoundedFileRead | undefined,
        lease: CredentialStoreLease): CredentialWriteBackOutcome | undefined {
        if (store.provider !== 'opencode') return;
        if (file.path === 'opencode.db') return this.refreshLogin(store, file, current, lease);
        // A legacy run can finish after a managed login switched to 2.x.
        // Recheck authority under the same lock used to install the new DB.
        if (store.store === 'data' && ['auth.json', 'account.json'].includes(file.path)
            && openCodeLoginSource(store.canonicalRoot) !== 'legacy') return 'kept-canonical';
    }

    private writeBack(store: CredentialStoreBundle, file: ReturnedCredentialFile, lease: CredentialStoreLease): CredentialWriteBackOutcome {
        // Bounded like the store copy: the canonical file may have grown since the run started.
        const current = readRegularFileInside(store.canonicalRoot, file.path, this.options.maxBytes ?? DEFAULT_MAX_BYTES);
        if (current === 'oversized') {
            throw new CredentialBrokerError(`Canonical credential ${path.join(store.canonicalRoot, file.path)} exceeds the per-run copy limit; not writing back over it`);
        }
        const currentHash = current ? sha256(current.content) : null;
        if (currentHash === sha256(file.content)) return 'unchanged';
        const received = store.files.find(candidate => candidate.path === file.path);
        const mode = current ? current.stat.mode & 0o777 : received?.mode ?? 0o600;
        const openCode = this.writeBackOpenCode(store, file, current, lease);
        if (openCode) return openCode;
        if (store.provider === 'pi') {
            if (operatorMutatedSince(store.operatorMutations, readOperatorMutations(store.canonicalRoot), file.path)) return 'kept-operator-change';
            const merged = current && received && mergePiCredentialRefreshes(received.content, file.content, current.content);
            if (!merged || merged.length > MAX_RETURNED_CREDENTIAL_BYTES) return 'kept-canonical';
            writeCanonical(store.canonicalRoot, { ...file, content: merged }, mode, { lease, onBeforePublish: this.options.onBeforePublish });
            return 'written';
        }
        return this.writeBackRegularFile(store, file, { current, currentHash, mode }, lease);
    }

    private writeBackRegularFile(store: CredentialStoreBundle, file: ReturnedCredentialFile, snapshot: {
        current: BoundedFileRead | undefined; currentHash: string | null; mode: number;
    }, lease: CredentialStoreLease): CredentialWriteBackOutcome {
        const { current, currentHash, mode } = snapshot;
        const matchesBaseline = currentHash === store.baseline[file.path];
        // An operator change after staging is never overridden on recency: the
        // run's token belongs to the replaced or removed login.
        if (!matchesBaseline && operatorMutatedSince(store.operatorMutations, readOperatorMutations(store.canonicalRoot), file.path)) return 'kept-operator-change';
        if (!matchesBaseline && current && current.stat.mtimeMs >= file.mtimeMs) return 'kept-canonical';
        if (store.provider === 'claude' && store.store === 'config' && file.path === '.credentials.json'
            && !hasCompleteClaudeOAuthLogin(file.content)) return 'kept-canonical';
        writeCanonical(store.canonicalRoot, file, mode, { lease, onBeforePublish: this.options.onBeforePublish });
        return matchesBaseline ? 'written' : 'written-newer';
    }
}
