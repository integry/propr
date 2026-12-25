/**
 * Internal lifecycle for repository dependency-cache seeds on one local Docker
 * daemon. No provider launch, setup hook, API or configuration calls this yet:
 * a separately reviewed, credential-free producer and consumer must be wired
 * before enabling cache reuse. Only this worker-owned code may name a volume.
 */
import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { StorageLifecycle, storageControlRoot } from '../../storage/lifecycle.js';
import type { ClaimOwnerProbe } from '../../storage/claimOwner.js';

const sha256 = (value: string): string => createHash('sha256').update(value).digest('hex');
const SHA256 = /^[a-f0-9]{64}$/;
const COMMIT = /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/;
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const LABEL = 'propr.dependency-seed';
const MAX_RECORDS = 32;
const MAX_RECORD_BYTES = 4096;
const MAX_SEED_BYTES = 512 * 1024 * 1024;
const MAX_RESERVED_BYTES = 4 * 1024 * 1024 * 1024;
const READY_IDLE_MS = 7 * 24 * 60 * 60_000;
const UNFINISHED_IDLE_MS = 60 * 60_000;
const GATE_WAIT_MS = 1000;
// Background cleanup may wait for the existing gate's proven-owner recovery.
const CLEANUP_GATE_WAIT_MS = 10_000;
const MAX_CLEANUP_CANDIDATES = 4;
const BUILD_TARGET = '/opt/propr/dependency-cache-builder';
const SEED_TARGET = '/opt/propr/dependency-cache-seed';

/** All fields come from worker-verified identities, not repository config or raw task input. */
export interface RepositoryDependencySeedScope {
    repositoryId: number;
    installationId: number;
    baseCommit: string;
    lockDigest: string;
    imageDigest: string;
    /** A non-secret digest identifying the physical credential/trust domain. */
    credentialBoundary: string;
    manager: 'npm' | 'pnpm';
    managerVersion: string;
}

/** Attestation by the future trusted producer, not proof inferred from a volume label. */
export interface DependencySeedArtifact { digest: string; bytes: number }

interface SeedRecord {
    version: 1;
    scope: string;
    nonce: string;
    daemon: string;
    createdAt: number;
    lastUsedAt: number;
    artifact: DependencySeedArtifact | null;
}

type DockerCommand = (args: readonly string[]) => Promise<string>;
export type DependencySeedVolumeMount = readonly ['--mount', string];
type VolumeMountArgs = DependencySeedVolumeMount;
export interface DependencySeedBuilderIdentity { readonly daemonDigest: string }
export type DependencySeedAttachment<T> = { attached: false } | { attached: true; value: T };
const exec = promisify(execFile);

// A storage claim records only host/pid/start, not the daemon or a proven
// container identity. Even an inspect on the pinned local socket cannot prove
// a missing container-like hostname was on that daemon. Never reclaim a
// recorded holder here, and never query the ambient Docker context. An
// uncertain abandoned holder requires operator recovery. Strict empty-only
// gate reclamation also refuses malformed/unreadable present records; only a
// genuinely empty, aged directory can be removed atomically.
const seedClaimOwnerProbe: ClaimOwnerProbe = {
    hostname: () => '',
    pidExists: () => true,
    containerStartedAt: () => Promise.resolve(undefined),
};

/** The first implementation supports the standard local Unix socket only. */
export function localDependencySeedDocker(environment: NodeJS.ProcessEnv = process.env): DockerCommand | null {
    if (environment.DOCKER_CONTEXT || (environment.DOCKER_HOST && environment.DOCKER_HOST !== 'unix:///var/run/docker.sock')) return null;
    // Explicit endpoint, no remote context or inherited agent/container env flags.
    const env = { ...environment };
    delete env.DOCKER_HOST;
    delete env.DOCKER_CONTEXT;
    return async args => {
        try {
            const { stdout } = await exec('docker', ['--host', 'unix:///var/run/docker.sock', ...args], { env, timeout: 15_000, maxBuffer: 128 * 1024 });
            return stdout;
        } catch { throw new Error('Local dependency seed Docker operation unavailable'); }
    };
}

function scopeKey(scope: RepositoryDependencySeedScope): string | null {
    if (!scope || typeof scope !== 'object') return null;
    if (!Number.isSafeInteger(scope.repositoryId) || scope.repositoryId <= 0
        || !Number.isSafeInteger(scope.installationId) || scope.installationId <= 0
        || typeof scope.baseCommit !== 'string' || !COMMIT.test(scope.baseCommit)
        || typeof scope.lockDigest !== 'string' || !SHA256.test(scope.lockDigest)
        || typeof scope.imageDigest !== 'string' || !SHA256.test(scope.imageDigest)
        || typeof scope.credentialBoundary !== 'string' || !SHA256.test(scope.credentialBoundary)
        || !['npm', 'pnpm'].includes(scope.manager) || typeof scope.managerVersion !== 'string' || scope.managerVersion.length > 64 || !/^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]{1,32})?$/.test(scope.managerVersion)) return null;
    return sha256(JSON.stringify([1, scope.repositoryId, scope.installationId, scope.baseCommit, scope.lockDigest,
        scope.imageDigest, scope.credentialBoundary, scope.manager, scope.managerVersion]));
}

function isArtifact(value: unknown): value is DependencySeedArtifact {
    if (!value || typeof value !== 'object') return false;
    const item = value as DependencySeedArtifact;
    return typeof item.digest === 'string' && SHA256.test(item.digest) && Number.isSafeInteger(item.bytes)
        && item.bytes > 0 && item.bytes <= MAX_SEED_BYTES;
}

function isRecord(value: unknown, key: string): value is SeedRecord {
    if (!value || typeof value !== 'object') return false;
    const record = value as SeedRecord;
    return record.version === 1 && record.scope === key && typeof record.nonce === 'string' && UUID.test(record.nonce)
        && typeof record.daemon === 'string' && SHA256.test(record.daemon)
        && Number.isSafeInteger(record.createdAt) && record.createdAt > 0 && Number.isSafeInteger(record.lastUsedAt)
        && record.lastUsedAt >= record.createdAt && (record.artifact === null || isArtifact(record.artifact));
}

/** The Docker operator is trusted. Never accept names, labels, mount paths or filesystem paths from a repository. */
export class RepositoryDependencySeedVolumes {
    private readonly instance: string;
    private readonly root: string;
    private readonly records: string;
    private readonly lifecycle: StorageLifecycle;
    private readonly uid: number;

    constructor(instanceId: string, private readonly docker: DockerCommand, options: { controlRoot?: string; now?: () => number } = {}) {
        if (!instanceId || instanceId.length > 256) throw new Error('Dependency seeds require a stable instance identity');
        const uid = process.geteuid?.();
        if (uid === undefined) throw new Error('Dependency seeds require a local Unix ownership boundary');
        this.uid = uid;
        this.instance = sha256(instanceId);
        this.root = path.join(options.controlRoot ?? storageControlRoot(), 'repository-dependency-seeds', this.instance);
        this.records = path.join(this.root, 'records');
        this.lifecycle = new StorageLifecycle(path.join(this.root, 'lifecycle'), seedClaimOwnerProbe, { strictEmptyGateReclaim: true });
        this.now = options.now ?? Date.now;
    }

    private readonly now: () => number;

    /**
     * The registry, its gate and metadata are worker-private authorization.
     * Check both ownership and writability of every ancestor before creating
     * anything under it. A root/current-owner sticky directory such as /tmp
     * cannot be used by another UID to replace an owned child; all other
     * group/world-writable ancestors are refused. Private registry directories
     * themselves must be owned by this worker and inaccessible to other UIDs.
     */
    private async checkDirectory(directory: string, privateDirectory: boolean): Promise<void> {
        const stat = await fs.lstat(directory);
        const trustedOwner = stat.uid === this.uid || stat.uid === 0;
        const trustedAncestor = trustedOwner && (!(stat.mode & 0o022) || !!(stat.mode & 0o1000));
        const privateOwner = stat.uid === this.uid && !(stat.mode & 0o077);
        if (!stat.isDirectory() || stat.isSymbolicLink() || !(privateDirectory ? privateOwner : trustedAncestor)) {
            throw new Error('Unsafe dependency seed registry directory');
        }
    }

    /** Create each directory only after checking its parent, never through an existing symlink. */
    private async initialize(): Promise<void> {
        const privateRoot = path.resolve(path.dirname(this.root));
        for (const directory of [this.records, path.join(this.lifecycle.root, 'readers')]) {
            const absolute = path.resolve(directory);
            let current = path.parse(absolute).root;
            await this.checkDirectory(current, false);
            for (const part of absolute.slice(current.length).split(path.sep).filter(Boolean)) {
                current = path.join(current, part);
                try { await fs.mkdir(current, { mode: 0o700 }); }
                catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
                await this.checkDirectory(current, current === privateRoot || current.startsWith(privateRoot + path.sep));
            }
        }
        // The lifecycle library's gate directory is created/removed by another
        // process under the private parent. Never inspect a symlinked gate.
        const gate = path.join(this.lifecycle.root, 'gate');
        try { await this.checkDirectory(gate, false); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    }

    private async inventory(): Promise<SeedRecord[]> {
        await this.checkDirectory(this.records, true);
        const dir = await fs.opendir(this.records);
        const records: SeedRecord[] = [];
        for await (const entry of dir) {
            // Unknown files or a corrupt/incomplete record are not cleanup authority.
            if (records.length >= MAX_RECORDS || !entry.isFile() || !/^[a-f0-9]{64}\.json$/.test(entry.name)) {
                throw new Error('Dependency seed registry requires inspection');
            }
            const handle = await fs.open(path.join(this.records, entry.name), constants.O_RDONLY | constants.O_NOFOLLOW);
            try {
                const stat = await handle.stat();
                if (!stat.isFile() || stat.nlink !== 1 || stat.size > MAX_RECORD_BYTES || stat.uid !== this.uid || (stat.mode & 0o7777) !== 0o600) throw new Error('Unsafe dependency seed record');
                const value: unknown = JSON.parse(await handle.readFile('utf8'));
                if (!isRecord(value, entry.name.slice(0, -5))) throw new Error('Invalid dependency seed record');
                records.push(value);
            } finally { await handle.close(); }
        }
        return records;
    }

    private async persist(record: SeedRecord, signal?: AbortSignal): Promise<void> {
        await this.checkDirectory(this.root, true);
        await this.checkDirectory(this.records, true);
        const name = path.join(this.records, `${record.scope}.json`);
        // Temporary files stay outside the inventory; a crash before rename leaves
        // no authorization to use/delete a volume that was not first recorded.
        const temporary = path.join(this.root, `record-${randomUUID()}`);
        const handle = await fs.open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
        try {
            try { await handle.chmod(0o600); await handle.writeFile(JSON.stringify(record)); await handle.sync(); }
            finally { await handle.close(); }
            // Linearization point: cancellation before this atomic publication
            // leaves the earlier unpublished record. A completed rename wins
            // over later cancellation; consumer visibility remains gated.
            signal?.throwIfAborted();
            await fs.rename(temporary, name);
            const directory = await fs.open(this.records, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
            try { await directory.sync(); } finally { await directory.close(); }
        } finally { await fs.unlink(temporary).catch(() => undefined); }
    }

    private async daemon(): Promise<string> {
        const id = (await this.docker(['info', '--format', '{{.ID}}'])).trim();
        if (!id || id.length > 256 || /\s/.test(id)) throw new Error('Dependency seed daemon identity unavailable');
        return sha256(id);
    }

    private name(record: SeedRecord): string {
        return `propr-dependency-seed-${this.instance.slice(0, 16)}-${record.nonce}`;
    }

    private labels(record: SeedRecord): Record<string, string> {
        return { [LABEL]: '1', [`${LABEL}.instance`]: this.instance, [`${LABEL}.scope`]: record.scope,
            [`${LABEL}.nonce`]: record.nonce, [`${LABEL}.daemon`]: record.daemon };
    }

    private async verified(record: SeedRecord): Promise<boolean> {
        if (record.daemon !== await this.daemon()) return false;
        const inspected: unknown = JSON.parse(await this.docker(['volume', 'inspect', this.name(record)]));
        if (!Array.isArray(inspected) || inspected.length !== 1) return false;
        const volume = inspected[0] as { Name?: unknown; Driver?: unknown; Scope?: unknown; Labels?: unknown; Options?: unknown };
        if (volume.Name !== this.name(record) || volume.Driver !== 'local' || volume.Scope !== 'local'
            || (volume.Options !== null && (!volume.Options || typeof volume.Options !== 'object' || Array.isArray(volume.Options) || Object.keys(volume.Options).length))) return false;
        const labels = this.labels(record);
        return !!volume.Labels && typeof volume.Labels === 'object'
            && Object.keys(volume.Labels).length === Object.keys(labels).length
            && Object.entries(labels).every(([key, value]) => (volume.Labels as Record<string, unknown>)[key] === value);
    }

    private mount(record: SeedRecord, readOnly: boolean): VolumeMountArgs {
        const target = readOnly ? SEED_TARGET : BUILD_TARGET;
        return Object.freeze(['--mount', `type=volume,source=${this.name(record)},target=${target},volume-nocopy${readOnly ? ',readonly' : ''}`]);
    }

    private async unused(record: SeedRecord): Promise<boolean> {
        // Includes stopped containers; never forcibly remove a referenced volume.
        return !(await this.docker(['ps', '-aq', '--filter', `volume=${this.name(record)}`])).trim();
    }

    /** Called under the gate only when no Docker create was issued. */
    private async removeUncreatedReservation(record: SeedRecord): Promise<void> {
        const owned = (await this.inventory()).find(item => item.scope === record.scope);
        if (owned && owned.nonce === record.nonce && owned.daemon === record.daemon && owned.artifact === null) {
            await fs.unlink(path.join(this.records, `${record.scope}.json`));
        }
    }

    /**
     * Allocate exactly one generation. Only a trusted, credential-free builder
     * may receive this write mount. It MUST enforce the byte cap before writing,
     * return after its container is gone, attest the validated artifact, and
     * never retain the mount. There is intentionally no runtime caller yet.
     * Failure leaves an unpublished record for conservative cleanup.
     */
    async prepare(scope: RepositoryDependencySeedScope, build: (mount: VolumeMountArgs, maxBytes: number, identity: DependencySeedBuilderIdentity) => Promise<DependencySeedArtifact>,
        options: { signal?: AbortSignal; expectedDaemonDigest?: string } = {}): Promise<boolean> {
        const { signal, expectedDaemonDigest } = options;
        const key = scopeKey(scope);
        if (!key || signal?.aborted) return false;
        try {
            await this.initialize();
            return await this.lifecycle.exclusive(async () => {
                signal?.throwIfAborted();
                const records = await this.inventory();
                if (records.some(record => record.scope === key) || records.length >= MAX_RECORDS
                    || records.reduce((sum, record) => sum + (record.artifact?.bytes ?? MAX_SEED_BYTES), MAX_SEED_BYTES) > MAX_RESERVED_BYTES) return false;
                const now = this.now(), daemon = await this.daemon();
                signal?.throwIfAborted();
                if (expectedDaemonDigest !== undefined && expectedDaemonDigest !== daemon) return false;
                const record: SeedRecord = { version: 1, scope: key, nonce: randomUUID(), daemon, createdAt: now, lastUsedAt: now, artifact: null };
                await this.persist(record, signal); // durable ownership before any Docker mutation
                if (signal?.aborted) {
                    // The initial record is durable, but no Docker create was
                    // issued. Under this gate remove only our exact empty
                    // reservation instead of stranding the scope needlessly.
                    await this.removeUncreatedReservation(record);
                    return false;
                }
                const labels = Object.entries(this.labels(record)).flatMap(([name, value]) => ['--label', `${name}=${value}`]);
                const created = (await this.docker(['volume', 'create', '--driver', 'local', ...labels, this.name(record)])).trim();
                if (created !== this.name(record) || !await this.verified(record) || !await this.unused(record)) return false;
                signal?.throwIfAborted();
                const result = await build(this.mount(record, false), MAX_SEED_BYTES, Object.freeze({ daemonDigest: record.daemon }));
                // Snapshot the trusted producer receipt before any later await.
                const artifact = result && Object.freeze({ digest: result.digest, bytes: result.bytes });
                signal?.throwIfAborted();
                if (!isArtifact(artifact) || !await this.verified(record) || !await this.unused(record)) return false;
                signal?.throwIfAborted();
                await this.persist({ ...record, artifact, lastUsedAt: Math.max(record.lastUsedAt, this.now()) }, signal);
                return true;
            }, GATE_WAIT_MS);
        } catch { return false; }
    }

    /**
     * A consumer must attach the returned read-only mount while the callback is
     * active (or discard it), and validate the attested artifact in the container
     * before copying it into the ephemeral cache. Never retain argv for a later
     * launch. The gate prevents our cleanup during attachment; Docker then
     * protects the volume for as long as a container references it.
     */
    async withSeed<T>(scope: RepositoryDependencySeedScope, attach: (mount: VolumeMountArgs, artifact: DependencySeedArtifact) => Promise<T>): Promise<DependencySeedAttachment<T>> {
        const key = scopeKey(scope);
        if (!key) return { attached: false };
        // Never swallow errors from the actual consumer launch and retry it.
        let invoked = false;
        try {
            await this.initialize();
            return await this.lifecycle.exclusive(async () => {
                const record = (await this.inventory()).find(item => item.scope === key);
                if (!record?.artifact || !await this.verified(record)) return { attached: false };
                await this.persist({ ...record, lastUsedAt: Math.max(record.lastUsedAt, this.now()) });
                invoked = true;
                return { attached: true, value: await attach(this.mount(record, true), Object.freeze({ ...record.artifact })) };
            }, GATE_WAIT_MS);
        } catch (error) {
            if (invoked) throw error;
            return { attached: false };
        }
    }

    /** At most four expired registered objects; never scans/removes arbitrary Docker volumes. */
    async cleanupExpired(): Promise<number> {
        try {
            await this.initialize();
            return await this.lifecycle.exclusive(async () => {
                let removed = 0;
                const now = this.now();
                const expired = (await this.inventory()).filter(record => now - record.lastUsedAt >= (record.artifact ? READY_IDLE_MS : UNFINISHED_IDLE_MS))
                    .sort((a, b) => a.scope.localeCompare(b.scope));
                const offset = expired.length ? (Math.floor(now / UNFINISHED_IDLE_MS) * MAX_CLEANUP_CANDIDATES) % expired.length : 0;
                for (const record of [...expired.slice(offset), ...expired.slice(0, offset)].slice(0, MAX_CLEANUP_CANDIDATES)) {
                    try {
                        if (!await this.verified(record) || !await this.unused(record)) continue;
                        const result = await this.docker(['volume', 'rm', this.name(record)]);
                        if (result.trim() !== this.name(record)) continue;
                        await fs.unlink(path.join(this.records, `${record.scope}.json`));
                        removed++;
                    } catch { /* uncertain identity/liveness: retain record and volume */ }
                }
                return removed;
            }, CLEANUP_GATE_WAIT_MS);
        } catch { return 0; }
    }
}
