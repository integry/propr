/**
 * Stage 1b: a narrow verified public pnpm v9 input planner. It never consults a
 * mutable worktree, runs repository code, or contacts a package registry.
 * Only future worker-owned, authorized fresh default-base work may call it.
 */
import { createHash } from 'node:crypto';
import { isAlias, isPair, isScalar, parseDocument, visit } from 'yaml';
import type { PaginatedOctokitInstance } from '../../auth/githubAuth.js';
import { assertGitHubRepositoryIdentity } from '../../git/repositoryPaths.js';

const ROOT_MANIFEST = 'package.json';
const ROOT_LOCK = 'pnpm-lock.yaml';
const MANIFEST_LIMIT = 128 * 1024;
const LOCK_LIMIT = 4 * 1024 * 1024;
const TREE_LIMIT = 10_000;
const PACKAGE_LIMIT = 2_000;
const AST_LIMIT = 150_000;
const SHA1 = /^[a-f0-9]{40}$/;
const SHA256 = /^[a-f0-9]{64}$/;
const VERSION = /^(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})(?:-[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)*)?$/;
const DEPENDENCY_FIELDS = ['dependencies', 'devDependencies', 'optionalDependencies'] as const;
const UNSUPPORTED_FILES = new Set(['.npmrc', '.pnpmfile', '.pnpmfile.cjs', '.pnpmfile.js', 'pnpm-workspace.yaml', 'pnpm-workspace.yml']);
const UNSUPPORTED_MANIFEST_KEYS = ['pnpm', 'workspaces', 'overrides', 'resolutions', 'dependenciesMeta', 'peerDependencies', 'peerDependenciesMeta'];
const NPM_REGISTRY = 'https://registry.npmjs.org';

type JsonObject = Record<string, unknown>;
type DependencyField = typeof DEPENDENCY_FIELDS[number];
export interface PublicPnpmPackageMetadata {
    readonly engines?: Readonly<Record<string, string>>;
    readonly cpu?: readonly string[];
    readonly os?: readonly string[];
    readonly libc?: readonly string[];
    readonly hasBin?: boolean;
    readonly requiresBuild?: boolean;
    readonly optional?: boolean;
}
export interface PublicPnpmRootReference {
    readonly field: DependencyField;
    readonly name: string;
    readonly specifier: string;
    readonly version: string;
}
export interface PublicPnpmSnapshotReference {
    readonly field: 'dependencies' | 'optionalDependencies';
    readonly name: string;
    readonly version: string;
}
export interface PublicPnpmSnapshot {
    readonly key: string;
    readonly optional?: boolean;
    readonly references: readonly PublicPnpmSnapshotReference[];
}
export interface PublicPnpmReplayGraph {
    readonly settings: Readonly<{ autoInstallPeers?: boolean; excludeLinksFromLockfile?: boolean }>;
    readonly roots: readonly PublicPnpmRootReference[];
    readonly snapshots: readonly PublicPnpmSnapshot[];
}
export interface PublicPnpmSeedPackage {
    readonly name: string;
    readonly version: string;
    readonly integrity: string;
    readonly tarball: string;
    readonly metadata: PublicPnpmPackageMetadata;
}
export interface PublicPnpmSeedPlan {
    readonly format: 'propr-public-pnpm-tarballs-v2';
    readonly repositoryId: number;
    readonly installationId: number;
    readonly baseCommit: string;
    readonly lockDigest: string;
    readonly imageDigest: string;
    readonly credentialBoundary: string;
    readonly manager: 'pnpm';
    readonly managerVersion: string;
    readonly packages: readonly PublicPnpmSeedPackage[];
    readonly graph: PublicPnpmReplayGraph;
}
export type PublicPnpmSeedPlanResult =
    | { eligible: true; plan: PublicPnpmSeedPlan }
    | { eligible: false; reason: 'invalid-source' | 'source-unavailable' | 'unsupported-input' };

export interface PublicPnpmSeedSource {
    /** Worker-authenticated installation client and immutable installation/repository IDs. */
    octokit: Pick<PaginatedOctokitInstance, 'request'>;
    owner: string;
    repo: string;
    repositoryId: number;
    installationId: number;
    /** Already verified fresh default-base identity; not a PR head or caller-supplied branch. */
    expectedDefaultBranch: string;
    expectedBaseCommit: string;
    /** Immutable runtime image and non-secret physical credential/trust-scope identity, not credentials. */
    imageDigest: string;
    credentialBoundary: string;
    /** Exact trusted runtime tool version; the future helper must separately attest it. */
    managerVersion: string;
    signal?: AbortSignal;
}

const verifiedPlans = new WeakSet<PublicPnpmSeedPlan>();
/** A plan is authorized for the in-process artifact writer only after the exact Git snapshot loader succeeds. */
export function isVerifiedPublicPnpmSeedPlan(value: PublicPnpmSeedPlan): boolean {
    return verifiedPlans.has(value);
}

class UnsupportedInput extends Error {}
function requireInput(condition: unknown): asserts condition {
    if (!condition) throw new UnsupportedInput('Unsupported dependency seed input');
}

function object(value: unknown, allowed?: readonly string[]): JsonObject {
    requireInput(!!value && typeof value === 'object' && !Array.isArray(value));
    const result = value as JsonObject;
    requireInput(Object.getPrototypeOf(result) === Object.prototype || Object.getPrototypeOf(result) === null);
    requireInput(Object.keys(result).every(key => !['__proto__', 'constructor', 'prototype', '<<'].includes(key) && (!allowed || allowed.includes(key))));
    return result;
}

function sourceText(bytes: Buffer): string {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
}

/** Refuse YAML aliases, anchors, explicit tags, duplicate keys and too-large/deep ASTs before JS conversion. */
function parseDocumentStrict(text: string, json: boolean): unknown {
    if (json) JSON.parse(text); // accept JSON syntax only, then use YAML's duplicate-key checks
    const document = parseDocument(text, { uniqueKeys: true, strict: true, ...(json ? { schema: 'json' } : {}) });
    requireInput(!document.errors.length && !document.warnings.length);
    let count = 0;
    visit(document, (_key, node, path) => {
        requireInput(++count <= AST_LIMIT && path.length <= 24);
        requireInput(!isAlias(node) && !(node && typeof node === 'object' && ('anchor' in node && node.anchor || 'tag' in node && node.tag)));
        if (isPair(node)) requireInput(isScalar(node.key) && typeof node.key.value === 'string' && !['__proto__', 'constructor', 'prototype', '<<'].includes(node.key.value));
    });
    return document.toJS({ maxAliasCount: 0 });
}

function positiveId(value: unknown): value is number {
    return Number.isSafeInteger(value) && (value as number) > 0;
}

function validName(value: string): boolean {
    return value.length <= 214 && /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/.test(value);
}
function validVersion(value: unknown): value is string {
    return typeof value === 'string' && value.length <= 64 && VERSION.test(value);
}
function packageKey(name: string, version: string): string {
    return `${name}@${version}`;
}
function parsePackageKey(key: string): { name: string; version: string } {
    const at = key.lastIndexOf('@');
    const name = key.slice(0, at), version = key.slice(at + 1);
    requireInput(at > 0 && validName(name) && validVersion(version));
    return { name, version };
}
function exactIntegrity(value: unknown): value is string {
    if (typeof value !== 'string' || !/^sha512-[A-Za-z0-9+/]{86}==$/.test(value)) return false;
    const digest = value.slice('sha512-'.length);
    return Buffer.from(digest, 'base64').length === 64 && Buffer.from(digest, 'base64').toString('base64') === digest;
}
function canonicalTarball(name: string, version: string): string {
    return `${NPM_REGISTRY}/${name}/-/${name.split('/').at(-1)}-${version}.tgz`;
}

/** Preserve only bounded, declarative platform/build metadata used by the
 * supported lock schema. Free-form deprecation messages are not forwarded. */
function packageMetadata(value: JsonObject): PublicPnpmPackageMetadata {
    const metadata: { engines?: Readonly<Record<string, string>>; cpu?: readonly string[]; os?: readonly string[];
        libc?: readonly string[]; hasBin?: boolean; requiresBuild?: boolean; optional?: boolean } = {};
    if (value.engines !== undefined) {
        const engines = object(value.engines, ['node', 'npm', 'pnpm']);
        const validated: Record<string, string> = {};
        for (const key of Object.keys(engines).sort()) {
            const range = engines[key];
            requireInput(typeof range === 'string' && range.length > 0 && range.length <= 128 && /^[0-9A-Za-z.*+<>=~^| -]+$/.test(range));
            validated[key] = range;
        }
        metadata.engines = Object.freeze(validated);
    }
    for (const key of ['cpu', 'os', 'libc'] as const) {
        if (value[key] === undefined) continue;
        const entries = value[key];
        requireInput(Array.isArray(entries) && entries.length <= 32 && entries.every(entry => typeof entry === 'string' && /^!?[a-z0-9][a-z0-9._-]{0,31}$/.test(entry)));
        metadata[key] = Object.freeze([...entries]);
    }
    for (const key of ['hasBin', 'requiresBuild', 'optional'] as const) {
        if (value[key] === undefined) continue;
        requireInput(typeof value[key] === 'boolean');
        metadata[key] = value[key];
    }
    if (value.deprecated !== undefined) requireInput(typeof value.deprecated === 'string');
    return Object.freeze(metadata);
}

function parsePackages(value: unknown): Map<string, PublicPnpmSeedPackage> {
    const packages = object(value);
    const entries = Object.entries(packages);
    requireInput(entries.length > 0 && entries.length <= PACKAGE_LIMIT);
    return new Map(entries.map(([key, raw]) => {
        const { name, version } = parsePackageKey(key);
        const metadata = object(raw, ['resolution', 'engines', 'cpu', 'os', 'libc', 'hasBin', 'deprecated', 'requiresBuild', 'optional']);
        const resolution = object(metadata.resolution, ['integrity', 'tarball']);
        // Standard pnpm v9 omits the tarball for registry packages. For the
        // authenticated public source only, derive the fixed official URL;
        // this is not a claim about the original registry. Only exact
        // matching SHA-512 bytes may enter the later artifact.
        const tarball = canonicalTarball(name, version);
        requireInput(exactIntegrity(resolution.integrity) && (!Object.hasOwn(resolution, 'tarball') || resolution.tarball === tarball));
        return [key, Object.freeze({ name, version, integrity: resolution.integrity, tarball, metadata: packageMetadata(metadata) })];
    }));
}

function stableParts(version: string): number[] {
    return version.split('.').map(Number);
}
function compare(left: number[], right: number[]): number {
    for (let i = 0; i < 3; i++) if (left[i] !== right[i]) return left[i] - right[i];
    return 0;
}

/** Deliberately narrow exact or simple caret/tilde stable ranges; aliases/tags/wildcards/complex ranges are unsupported. */
function supportedSpecifier(specifier: unknown, version: string): boolean {
    if (typeof specifier !== 'string' || specifier.length > 65) return false;
    if (specifier.length <= 64 && VERSION.test(specifier)) return specifier === version;
    const operator = specifier[0], lower = specifier.slice(1);
    if (!['^', '~'].includes(operator) || !validVersion(lower) || lower.includes('-') || version.includes('-')) return false;
    const parts = stableParts(lower), actual = stableParts(version);
    if (compare(actual, parts) < 0) return false;
    const [major, minor, patch] = parts;
    const upper = operator === '~' ? [major, minor + 1, 0] : major ? [major + 1, 0, 0] : minor ? [0, minor + 1, 0] : [0, 0, patch + 1];
    return compare(actual, upper) < 0;
}
function dependencyMap(value: unknown): JsonObject {
    const result = value === undefined ? {} : object(value);
    requireInput(Object.keys(result).length <= PACKAGE_LIMIT);
    return result;
}
function requireReference(name: string, version: unknown, packages: Map<string, PublicPnpmSeedPackage>): string {
    requireInput(validName(name) && validVersion(version));
    const key = packageKey(name, version);
    requireInput(packages.has(key));
    return key;
}

function rootReferences(manifest: JsonObject, importerValue: unknown, packages: Map<string, PublicPnpmSeedPackage>): readonly PublicPnpmRootReference[] {
    const importer = object(importerValue, DEPENDENCY_FIELDS);
    const roots: PublicPnpmRootReference[] = [];
    const seen = new Set<string>();
    for (const field of DEPENDENCY_FIELDS) {
        const declared = dependencyMap(manifest[field]), locked = dependencyMap(importer[field]);
        requireInput(Object.keys(declared).length === Object.keys(locked).length);
        for (const name of Object.keys(locked).sort()) {
            requireInput(!seen.has(name) && Object.hasOwn(declared, name));
            const entry = object(locked[name], ['specifier', 'version']);
            requireInput(typeof entry.specifier === 'string' && entry.specifier === declared[name] && validVersion(entry.version) && supportedSpecifier(entry.specifier, entry.version));
            requireReference(name, entry.version, packages);
            roots.push(Object.freeze({ field, name, specifier: entry.specifier, version: entry.version }));
            seen.add(name);
        }
    }
    requireInput(roots.length > 0);
    return Object.freeze(roots);
}

function completeSnapshots(value: unknown, packages: Map<string, PublicPnpmSeedPackage>, roots: readonly PublicPnpmRootReference[]): readonly PublicPnpmSnapshot[] {
    const snapshots = object(value);
    requireInput(Object.keys(snapshots).length === packages.size);
    const edges = new Map<string, string[]>();
    const graph: PublicPnpmSnapshot[] = [];
    for (const key of Object.keys(snapshots).sort()) {
        requireInput(packages.has(key));
        const entry = object(snapshots[key], ['dependencies', 'optionalDependencies', 'optional']);
        const refs: string[] = [];
        const references: PublicPnpmSnapshotReference[] = [];
        for (const field of ['dependencies', 'optionalDependencies'] as const) {
            const dependencies = dependencyMap(entry[field]);
            for (const name of Object.keys(dependencies).sort()) {
                const version = dependencies[name];
                requireInput(validVersion(version));
                refs.push(requireReference(name, version, packages));
                references.push(Object.freeze({ field, name, version }));
            }
        }
        requireInput(entry.optional === undefined || typeof entry.optional === 'boolean');
        graph.push(Object.freeze({ key, ...(entry.optional === undefined ? {} : { optional: entry.optional }), references: Object.freeze(references) }));
        edges.set(key, refs);
    }
    const seen = new Set<string>();
    const pending = roots.map(root => packageKey(root.name, root.version));
    while (pending.length) {
        const key = pending.pop()!;
        if (seen.has(key)) continue;
        seen.add(key);
        pending.push(...edges.get(key)!);
    }
    requireInput(seen.size === packages.size); // no missing or unrelated/unreachable packages
    return Object.freeze(graph);
}

/** Pure lock/manifest validation reused by the native helper. Does not mint
 * an authenticated public source plan or grant registry access. */
export function planInputs(manifestBytes: Buffer, lockBytes: Buffer, managerVersion: string): {
    lockDigest: string; packages: readonly PublicPnpmSeedPackage[]; graph: PublicPnpmReplayGraph;
} {
    const manifest = object(parseDocumentStrict(sourceText(manifestBytes), true));
    requireInput(manifest.packageManager === `pnpm@${managerVersion}` && UNSUPPORTED_MANIFEST_KEYS.every(key => !Object.hasOwn(manifest, key)));
    const lock = object(parseDocumentStrict(sourceText(lockBytes), false), ['lockfileVersion', 'settings', 'importers', 'packages', 'snapshots']);
    requireInput(lock.lockfileVersion === '9.0');
    const settings: { autoInstallPeers?: boolean; excludeLinksFromLockfile?: boolean } = {};
    if (lock.settings !== undefined) {
        const configured = object(lock.settings, ['autoInstallPeers', 'excludeLinksFromLockfile']);
        for (const key of ['autoInstallPeers', 'excludeLinksFromLockfile'] as const) {
            if (!Object.hasOwn(configured, key)) continue;
            requireInput(typeof configured[key] === 'boolean');
            settings[key] = configured[key];
        }
    }
    const importers = object(lock.importers, ['.']);
    requireInput(Object.hasOwn(importers, '.'));
    const packages = parsePackages(lock.packages);
    const roots = rootReferences(manifest, importers['.'], packages);
    const snapshots = completeSnapshots(lock.snapshots, packages, roots);
    // Exact bytes, including ignored root scripts/configuration, remain in the
    // identity without exposing them to a future producer. The v2 domain also
    // invalidates old disabled v1 raw artifacts that lacked the replay graph.
    const hash = createHash('sha256').update('propr-public-pnpm-seed-input-v2\0');
    for (const bytes of [manifestBytes, lockBytes]) {
        const length = Buffer.alloc(4); length.writeUInt32BE(bytes.length);
        hash.update(length).update(bytes);
    }
    return { lockDigest: hash.digest('hex'), packages: Object.freeze([...packages.keys()].sort().map(key => packages.get(key)!)),
        graph: Object.freeze({ settings: Object.freeze(settings), roots, snapshots }) };
}

interface GitTreeEntry { path?: string; mode?: string; type?: string; sha?: string; size?: number }
function regularBlob(entries: readonly GitTreeEntry[], filename: string, maxBytes: number): { sha: string; size: number } {
    const matches = entries.filter(entry => entry.path === filename);
    requireInput(matches.length === 1);
    const { type, mode, sha, size } = matches[0];
    requireInput(type === 'blob' && (mode === '100644' || mode === '100755') && typeof sha === 'string' && SHA1.test(sha)
        && positiveId(size) && size <= maxBytes);
    return { sha, size };
}
function verifyBlob(data: { sha?: string; size?: number | null; encoding?: string; content?: string }, expected: { sha: string; size: number }): Buffer {
    requireInput(data.sha === expected.sha && data.size === expected.size && data.encoding === 'base64' && typeof data.content === 'string');
    // GitHub wraps base64 lines; refuse unexpected characters and oversized response.
    requireInput(data.content.length <= Math.ceil(expected.size / 3) * 4 + Math.ceil(expected.size / 45) * 2 + 4);
    const encoded = data.content.replace(/\r?\n/g, '');
    const bytes = Buffer.from(encoded, 'base64');
    requireInput(bytes.length === expected.size && bytes.toString('base64') === encoded);
    // GitHub uses the Git SHA-1 object identifier for this exact blob; the
    // cache's independent complete-input digest uses SHA-256.
    const hash = createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
    requireInput(hash === expected.sha);
    return bytes;
}

function validSource(source: PublicPnpmSeedSource): boolean {
    const { owner, repo, repositoryId, installationId, expectedBaseCommit, expectedDefaultBranch, managerVersion, imageDigest, credentialBoundary } = source;
    if (typeof owner !== 'string' || typeof repo !== 'string') return false;
    try { assertGitHubRepositoryIdentity(owner, repo); } catch { return false; }
    return positiveId(repositoryId) && positiveId(installationId) && typeof expectedBaseCommit === 'string' && SHA1.test(expectedBaseCommit)
        && validVersion(managerVersion) && typeof imageDigest === 'string' && SHA256.test(imageDigest)
        && typeof credentialBoundary === 'string' && SHA256.test(credentialBoundary) && typeof expectedDefaultBranch === 'string'
        && expectedDefaultBranch.length > 0 && expectedDefaultBranch.length <= 256
        && [...expectedDefaultBranch].every(char => char.charCodeAt(0) >= 32 && char.charCodeAt(0) !== 127);
}
function matchesPublicRepository(repository: { id?: number; full_name?: string; private?: boolean; visibility?: string; fork?: boolean; default_branch?: string },
    source: PublicPnpmSeedSource): boolean {
    return repository.id === source.repositoryId && typeof repository.full_name === 'string'
        && repository.full_name.toLowerCase() === `${source.owner}/${source.repo}`.toLowerCase()
        && repository.private === false && repository.visibility === 'public' && repository.fork === false
        && repository.default_branch === source.expectedDefaultBranch;
}
function validateTree(tree: { sha?: string; truncated?: boolean; tree?: GitTreeEntry[] }, expected: string): GitTreeEntry[] {
    requireInput(tree.sha === expected && tree.truncated === false && Array.isArray(tree.tree) && tree.tree.length <= TREE_LIMIT);
    requireInput(tree.tree.every(entry => typeof entry.path === 'string' && entry.path.length > 0 && entry.path.length <= 255
        && !entry.path.includes('/') && !UNSUPPORTED_FILES.has(entry.path)));
    requireInput(new Set(tree.tree.map(entry => entry.path)).size === tree.tree.length);
    return tree.tree;
}

/**
 * Read the authenticated current public default branch, exact Git tree and
 * regular root blobs, then recheck identity, public visibility and base head.
 * The worker must separately prove installation consent and that the fresh
 * worktree still starts at this commit before use. No mutable checkout,
 * symlink-dereferencing contents endpoint or private repo is read; no package
 * names are sent to any registry by this function.
 */
export async function loadPublicPnpmSeedPlan(source: PublicPnpmSeedSource): Promise<PublicPnpmSeedPlanResult> {
    if (!source) return { eligible: false, reason: 'invalid-source' };
    // Capture every identity field and the authenticated method once, before
    // any asynchronous reads. Mutable caller state must never change which
    // repository is authorized for the exact identity recorded in the plan.
    const { octokit, owner, repo, repositoryId, installationId, expectedBaseCommit, expectedDefaultBranch, managerVersion, imageDigest, credentialBoundary, signal: callerSignal } = source;
    const snapshot = Object.freeze({ octokit, owner, repo, repositoryId, installationId, expectedBaseCommit, expectedDefaultBranch, managerVersion, imageDigest, credentialBoundary, signal: callerSignal });
    const requestMethod = octokit?.request;
    if (!validSource(snapshot) || typeof requestMethod !== 'function') return { eligible: false, reason: 'invalid-source' };
    const githubRequest = requestMethod.bind(octokit);
    const timeout = AbortSignal.timeout(30_000);
    const signal = callerSignal ? AbortSignal.any([callerSignal, timeout]) : timeout;
    const request = { signal };
    const readRepository = async () => (await githubRequest('GET /repos/{owner}/{repo}', { owner, repo, request })).data;
    const branchRef = `heads/${expectedDefaultBranch}`;
    const readHead = async () => (await githubRequest('GET /repos/{owner}/{repo}/git/ref/{ref}', { owner, repo, ref: branchRef, request })).data;
    const matchesHead = (head: { ref: string; object: { type: string; sha: string } }) =>
        head.ref === `refs/${branchRef}` && head.object.type === 'commit' && head.object.sha === expectedBaseCommit;
    try {
        signal.throwIfAborted();
        if (!matchesPublicRepository(await readRepository(), snapshot)) return { eligible: false, reason: 'invalid-source' };
        // Use the exact heads namespace; an unqualified commits endpoint
        // could resolve a same-name tag instead of the default branch.
        if (!matchesHead(await readHead())) return { eligible: false, reason: 'invalid-source' };
        const commit = (await githubRequest('GET /repos/{owner}/{repo}/git/commits/{commit_sha}', { owner, repo, commit_sha: expectedBaseCommit, request })).data;
        const treeSha = commit.tree.sha;
        if (commit.sha !== expectedBaseCommit || !SHA1.test(treeSha)) return { eligible: false, reason: 'invalid-source' };
        const tree = validateTree((await githubRequest('GET /repos/{owner}/{repo}/git/trees/{tree_sha}', { owner, repo, tree_sha: treeSha, request })).data, treeSha);
        const manifest = regularBlob(tree, ROOT_MANIFEST, MANIFEST_LIMIT), lock = regularBlob(tree, ROOT_LOCK, LOCK_LIMIT);
        const read = async (entry: { sha: string; size: number }) => verifyBlob((await githubRequest('GET /repos/{owner}/{repo}/git/blobs/{file_sha}', {
            owner, repo, file_sha: entry.sha, request,
        })).data, entry);
        const manifestBytes = await read(manifest), lockBytes = await read(lock);
        signal.throwIfAborted();
        const { lockDigest, packages, graph } = planInputs(manifestBytes, lockBytes, managerVersion);
        if (!matchesPublicRepository(await readRepository(), snapshot)) return { eligible: false, reason: 'invalid-source' };
        if (!matchesHead(await readHead())) return { eligible: false, reason: 'invalid-source' };
        signal.throwIfAborted();
        const plan = Object.freeze({ format: 'propr-public-pnpm-tarballs-v2' as const, repositoryId, installationId,
            baseCommit: expectedBaseCommit, lockDigest, imageDigest, credentialBoundary, manager: 'pnpm' as const, managerVersion, packages, graph });
        verifiedPlans.add(plan);
        return { eligible: true, plan };
    } catch (error) {
        return { eligible: false, reason: error instanceof UnsupportedInput || error instanceof SyntaxError || error instanceof TypeError ? 'unsupported-input' : 'source-unavailable' };
    }
}
