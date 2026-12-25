/** Strict pure serialized planner boundary inside the networkless helper.
 * Rebuilding and comparing the canonical lock graph proves supported shape,
 * not public source/consent. No authenticated-source brand is minted here. */
import { planInputs, type PublicPnpmSeedPlan } from './publicPnpmSeedPlan.js';

const PACKAGE_LIMIT = 2_000;
type ObjectValue = Record<string, unknown>;
function requirePlan(condition: unknown): asserts condition {
    if (!condition) throw new Error('Unsupported serialized pnpm plan');
}
function object(value: unknown, allowed: readonly string[]): ObjectValue {
    requirePlan(!!value && typeof value === 'object' && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype);
    const result = value as ObjectValue;
    requirePlan(Object.keys(result).every(key => allowed.includes(key)));
    return result;
}
function list(value: unknown): unknown[] {
    requirePlan(Array.isArray(value) && value.length <= PACKAGE_LIMIT);
    return value;
}
function put(target: ObjectValue, key: string, value: unknown): void {
    requirePlan(!Object.hasOwn(target, key));
    target[key] = value;
}
function positiveId(value: unknown): value is number { return typeof value === 'number' && Number.isSafeInteger(value) && value > 0; }
function digest(value: unknown, size: number): value is string { return typeof value === 'string' && value.length === size && /^[a-f0-9]+$/.test(value); }
function scope(raw: ObjectValue): Omit<PublicPnpmSeedPlan, 'packages' | 'graph'> {
    const { format, repositoryId, installationId, baseCommit, lockDigest, imageDigest, credentialBoundary, manager, managerVersion } = raw;
    requirePlan(format === 'propr-public-pnpm-tarballs-v2' && manager === 'pnpm' && positiveId(repositoryId) && positiveId(installationId)
        && digest(baseCommit, 40) && digest(lockDigest, 64) && digest(imageDigest, 64) && digest(credentialBoundary, 64)
        && typeof managerVersion === 'string' && managerVersion.length <= 64 && /^(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})(?:-[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)*)?$/.test(managerVersion));
    return { format, repositoryId, installationId, baseCommit, lockDigest, imageDigest, credentialBoundary, manager, managerVersion };
}
function packageMap(raw: unknown): ObjectValue {
    const packages: ObjectValue = Object.create(null);
    for (const rawPackage of list(raw)) {
        const entry = object(rawPackage, ['name', 'version', 'integrity', 'tarball', 'metadata']);
        requirePlan(typeof entry.name === 'string' && typeof entry.version === 'string');
        const metadata = object(entry.metadata, ['engines', 'cpu', 'os', 'libc', 'hasBin', 'requiresBuild', 'optional']);
        put(packages, `${entry.name}@${entry.version}`, { resolution: { integrity: entry.integrity, tarball: entry.tarball }, ...metadata });
    }
    return packages;
}
function rootMaps(raw: unknown, managerVersion: string): { manifest: ObjectValue; importer: ObjectValue } {
    const manifest: ObjectValue = { packageManager: `pnpm@${managerVersion}` }, importer: ObjectValue = Object.create(null);
    for (const rawRoot of list(raw)) {
        const root = object(rawRoot, ['field', 'name', 'specifier', 'version']);
        requirePlan(typeof root.field === 'string' && ['dependencies', 'devDependencies', 'optionalDependencies'].includes(root.field) && typeof root.name === 'string');
        put((manifest[root.field] ??= Object.create(null)) as ObjectValue, root.name, root.specifier);
        put((importer[root.field] ??= Object.create(null)) as ObjectValue, root.name, { specifier: root.specifier, version: root.version });
    }
    return { manifest, importer };
}
function snapshotMap(raw: unknown): ObjectValue {
    const snapshots: ObjectValue = Object.create(null);
    for (const rawSnapshot of list(raw)) {
        const snapshot = object(rawSnapshot, ['key', 'optional', 'references']);
        requirePlan(typeof snapshot.key === 'string');
        const entry: ObjectValue = Object.create(null);
        if (snapshot.optional !== undefined) entry.optional = snapshot.optional;
        for (const rawEdge of list(snapshot.references)) {
            const edge = object(rawEdge, ['field', 'name', 'version']);
            requirePlan((edge.field === 'dependencies' || edge.field === 'optionalDependencies') && typeof edge.name === 'string');
            put((entry[edge.field] ??= Object.create(null)) as ObjectValue, edge.name, edge.version);
        }
        put(snapshots, snapshot.key, entry);
    }
    return snapshots;
}
export function parsePublicPnpmSeedReplayPlan(bytes: Buffer): PublicPnpmSeedPlan | null {
    try {
        requirePlan(bytes.length > 0 && bytes.length <= 1024 * 1024);
        const raw = object(JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)), ['format', 'repositoryId', 'installationId', 'baseCommit',
            'lockDigest', 'imageDigest', 'credentialBoundary', 'manager', 'managerVersion', 'packages', 'graph']);
        const identity = scope(raw), graph = object(raw.graph, ['settings', 'roots', 'snapshots']);
        const { manifest, importer } = rootMaps(graph.roots, identity.managerVersion);
        const lock = { lockfileVersion: '9.0', settings: graph.settings, importers: { '.': importer }, packages: packageMap(raw.packages), snapshots: snapshotMap(graph.snapshots) };
        // Re-use the exact source validators, including canonical public paths,
        // bounded schema and complete reachable graph. Original lockDigest is
        // opaque here, preserved only as an attested scope field.
        const validated = planInputs(Buffer.from(JSON.stringify(manifest)), Buffer.from(JSON.stringify(lock)), identity.managerVersion);
        const canonical = Object.freeze({ ...identity, packages: validated.packages, graph: validated.graph });
        // Canonical bytes comparison also rejects duplicate JSON keys, omitted
        // required fields, alternate ordering, coercions and unknown settings.
        requirePlan(Buffer.from(JSON.stringify(canonical)).equals(bytes));
        return canonical;
    } catch { return null; }
}
