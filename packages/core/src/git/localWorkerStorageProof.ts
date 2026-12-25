import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { boundedLocalCheckoutRegistration } from './localCheckoutRegistration.js';
import type { WorkerKernelEvidence } from './localWorkerKernelEvidence.js';
import type { StagedCheckoutMount } from '../agents/runtime/stagedWorktreeLocalStop.js';

const fullId = /^[a-f0-9]{64}$/;
const hex = /^[a-f0-9]{64}$/;
const within = (parent: string, child: string): boolean => parent === '/' || child === parent || child.startsWith(parent + '/');
const canonicalPath = (value: string): boolean => value.startsWith('/') && path.posix.resolve(value) === value && !/[\0\n\r]/.test(value);
const digest = (label: string, value: unknown) => createHash('sha256').update(label + '\0').update(JSON.stringify(value)).digest('hex');

interface MountInfo { id: string; device: string; root: string; target: string; writable: boolean }
interface KernelStorage { workerId: string; mount: MountInfo; identity: string }
interface SocketEvidence { client: string; canonical: string; device: string; inode: string }
export interface LocalWorkerStorageObservation {
    readonly workerContainerId: string;
    readonly kernelMountIdentity: string;
    readonly checkoutIdentity: string;
}
type PinnedDockerQuery = (args: string[]) => Promise<string>;

function decodeMountPath(value: string): string | null {
    if (/\\(?!040|011|012|134)/.test(value)) return null;
    const decoded = value.replace(/\\(040|011|012|134)/g, (_match, code: string) => String.fromCharCode(parseInt(code, 8)));
    return canonicalPath(decoded) ? decoded : null;
}

function parseMountInfo(input: string): MountInfo[] | null {
    const mounts: MountInfo[] = [];
    const ids = new Set<string>();
    for (const line of input.trimEnd().split('\n')) {
        const parts = line.split(' - ');
        if (parts.length !== 2) return null;
        const fields = parts[0].split(' ');
        if (fields.length < 6 || parts[1].split(' ').length < 3) return null;
        const [id, parent, device, rootToken, targetToken, options] = fields;
        if (!/^\d+$/.test(id) || !/^\d+$/.test(parent) || !/^\d+:\d+$/.test(device) || ids.has(id)) return null;
        ids.add(id);
        const root = decodeMountPath(rootToken), target = decodeMountPath(targetToken);
        if (!root || !target) return null;
        const flags = options.split(',');
        if (flags.includes('rw') === flags.includes('ro')) return null;
        mounts.push({ id, device, root, target, writable: flags.includes('rw') });
    }
    return mounts.length ? mounts : null;
}

/** Full ID from explicit Docker cgroup components, never HOSTNAME or a name. */
function dockerCgroupIds(value: string): { ids: Set<string>; rootOnly: boolean } {
    if (!value.endsWith('\n')) throw new Error('Incomplete worker cgroup evidence');
    const ids = new Set<string>();
    let rootOnly = true;
    for (const line of value.slice(0, -1).split('\n')) {
        const parts = line.split(':');
        if (parts.length !== 3 || !/^\d+$/.test(parts[0]) || !canonicalPath(parts[2])) throw new Error('Invalid worker cgroup evidence');
        if (parts[2] !== '/') rootOnly = false;
        const segments = parts[2].split('/');
        for (const [index, segment] of segments.entries()) {
            const scope = /^docker-([a-f0-9]{64})\.scope$/.exec(segment)?.[1];
            if (scope) ids.add(scope);
            if (index && segments[index - 1] === 'docker' && fullId.test(segment)) ids.add(segment);
        }
    }
    return { ids, rootOnly };
}

/** A private cgroup namespace can expose only '/'. Docker's three independent
 * kernel file-bind roots must then positively corroborate one full container ID.
 * Conflicting or partial evidence is never a substitute for identity. */
function dockerFileMountIdentity(mounts: MountInfo[]): { id: string; binds: MountInfo[] } | null {
    const identities = ['hostname', 'hosts', 'resolv.conf'].map(name => {
        const matching = mounts.filter(mount => mount.target === '/etc/' + name);
        if (matching.length !== 1) return null;
        const mount = matching[0];
        const match = /^(.*\/containers)\/([a-f0-9]{64})\/(hostname|hosts|resolv\.conf)$/.exec(mount.root);
        return match && match[3] === name ? { id: match[2], parent: match[1], device: mount.device, mount } : null;
    });
    const first = identities[0];
    if (!first || identities.some(entry => !entry || entry.id !== first.id || entry.parent !== first.parent || entry.device !== first.device)) return null;
    return { id: first.id, binds: identities.map(entry => entry!.mount) };
}

function cgroupCorroborates(cgroup: ReturnType<typeof dockerCgroupIds>, workerId: string): boolean {
    return cgroup.ids.size === 0 ? cgroup.rootOnly : cgroup.ids.size === 1 && cgroup.ids.has(workerId);
}

function kernelStorage(evidence: WorkerKernelEvidence, storageRoot: string, socket: SocketEvidence): KernelStorage | null {
    try {
        const mounts = parseMountInfo(evidence.mountinfo);
        if (!mounts || !/^mnt:\[\d+\]$/.test(evidence.mountNamespace)) return null;
        const cgroup = dockerCgroupIds(evidence.cgroup);
        const files = dockerFileMountIdentity(mounts);
        // Require independent exact kernel file mounts; corroborate cgroup IDs
        // whenever that namespace exposes them.
        if (!files || !cgroupCorroborates(cgroup, files.id)) return null;
        const roots = mounts.filter(mount => within(storageRoot, mount.target));
        if (roots.length !== 1 || roots[0].target !== storageRoot || roots[0].root !== storageRoot || !roots[0].writable) return null;
        const mount = roots[0];
        const socketMounts = mounts.filter(entry => entry.target === socket.client || entry.target === socket.canonical);
        if (socketMounts.length !== 1) return null;
        const [socketMount] = socketMounts;
        // The conventional host /run tmpfs exposes a docker.sock bind's root
        // relative to that filesystem; other layouts must match the exact path.
        const rootMatches = socketMount.root === socket.client || socketMount.root === socket.canonical
            || socket.canonical === '/run/docker.sock' && socketMount.root === '/docker.sock';
        if (!rootMatches || !socketMount.writable || socketMount.device !== socket.device) return null;
        return { workerId: files.id, mount, identity: digest('propr:worker-kernel-storage:v1',
            [files, [...cgroup.ids].sort(), cgroup.rootOnly, evidence.mountNamespace, mount, socketMount, socket]) };
    } catch { return null; }
}

/** Linux dev_t encoding (same device number as /proc/self/mountinfo). */
export function linuxMountDevice(device: bigint): string {
    return `${((device >> 8n) & 0xfffn) | ((device >> 32n) & 0xfffff000n)}:${(device & 0xffn) | ((device >> 12n) & 0xffffff00n)}`;
}

interface WorkerMount {
    Type: 'bind' | 'volume' | 'tmpfs' | 'image';
    Source?: string;
    Destination: string;
    RW: boolean;
    Propagation?: string;
}

function validWorkerMount(raw: unknown): raw is WorkerMount {
    if (!raw || typeof raw !== 'object') return false;
    const mount = raw as Partial<WorkerMount>;
    return ['bind', 'volume', 'tmpfs', 'image'].includes(mount.Type ?? '')
        && typeof mount.Destination === 'string' && canonicalPath(mount.Destination)
        && typeof mount.RW === 'boolean'
        && (mount.Type !== 'bind' && mount.Type !== 'volume' || typeof mount.Source === 'string' && canonicalPath(mount.Source));
}

function workerMountMatches(raw: unknown, storageRoot: string, socket: SocketEvidence): boolean {
    if (!Array.isArray(raw) || !raw.every(validWorkerMount)) return false;
    const mounts: WorkerMount[] = raw;
    const overlaps = (value: string) => within(storageRoot, value) || within(value, storageRoot);
    const touching = mounts.filter(mount => overlaps(mount.Destination)
        || typeof mount.Source === 'string' && canonicalPath(mount.Source) && overlaps(mount.Source));
    const socketMounts = mounts.filter(mount => mount.Destination === socket.client || mount.Destination === socket.canonical);
    if (socketMounts.length !== 1) return false;
    const [socketMount] = socketMounts;
    if (socketMount.Type !== 'bind' || socketMount.Source !== socket.client || socketMount.Destination !== socket.client
        || socketMount.RW !== true || socketMount.Propagation !== 'rprivate') return false;
    if (touching.length !== 1) return false;
    const [mount] = touching;
    return mount.Type === 'bind' && mount.Source === storageRoot && mount.Destination === storageRoot
        && mount.RW === true && mount.Propagation === 'rprivate';
}

async function workerMountInspection(pinned: PinnedDockerQuery, workerId: string, storageRoot: string, socket: SocketEvidence): Promise<boolean> {
    const reply = await pinned(['inspect', '--type', 'container', '--format',
        '{{.Id}}\n{{.State.Running}}\n{{json (index .Config.Labels "com.docker.compose.service")}}\n{{json (index .Config.Labels "propr.service")}}\n{{json .Mounts}}', workerId]);
    const [id, running, compose, service, ...mounts] = reply.split('\n');
    if (id !== workerId || running !== 'true' || !compose || !service) return false;
    const roles = [JSON.parse(compose), JSON.parse(service)].filter(role => role !== null && role !== '');
    return roles.length > 0 && roles.every(role => role === 'worker') && workerMountMatches(JSON.parse(mounts.join('\n')), storageRoot, socket);
}

async function checkoutIdentity(expected: StagedCheckoutMount, storageRoot: string, device: string): Promise<string | null> {
    const root = expected.worktreesRoot;
    const relative = path.posix.relative(root, expected.source).split('/');
    if (relative.length !== 3 || relative.some(part => !/^[A-Za-z0-9._-]+$/.test(part) || part === '.' || part === '..')) return null;
    const [owner, repo] = relative;
    const common = path.posix.join(storageRoot, 'clones', owner, repo, '.git');
    const git = await boundedLocalCheckoutRegistration(expected.source, common);
    if (!git) return null;
    const paths = [storageRoot, root, expected.source, git.commonDir, git.gitDir, path.join(expected.source, '.git'), path.join(git.gitDir, 'gitdir'), path.join(git.gitDir, 'commondir')];
    const records: string[][] = [];
    for (const [index, location] of paths.entries()) {
        const stat = await fs.lstat(location, { bigint: true });
        if (await fs.realpath(location) !== location || linuxMountDevice(stat.dev) !== device
            || (index < 5 ? !stat.isDirectory() : !stat.isFile())) return null;
        records.push([location, stat.dev.toString(), stat.ino.toString()]);
    }
    return digest('propr:linked-checkout-storage:v1', records);
}

async function socketEvidence(client: string): Promise<SocketEvidence | null> {
    if (!canonicalPath(client) || path.basename(client) !== 'docker.sock') return null;
    const canonical = await fs.realpath(client);
    const stat = await fs.stat(canonical, { bigint: true });
    if (!stat.isSocket()) return null;
    return { client, canonical, device: linuxMountDevice(stat.dev), inode: stat.ino.toString() };
}

/** Positive same-daemon, same-source standard Compose bind mapping only.
 * No names, guessed host projections, remote absence or post-stop alone.
 * Docker inspect does not expose the agent's backing host inode; this mapping
 * cannot exclude an independent remount on the daemon host and is not release.
 * The pinned query is supplied by the actual local Docker observation probe. */
export async function observeLocalWorkerStorage(expected: StagedCheckoutMount, socketPath: string, pinned: PinnedDockerQuery): Promise<LocalWorkerStorageObservation | null> {
    try {
        const storageRoot = path.posix.dirname(expected.worktreesRoot);
        if (path.basename(storageRoot) !== 'git-processor' || path.basename(expected.worktreesRoot) !== 'worktrees'
            || !canonicalPath(storageRoot) || !canonicalPath(expected.source) || !within(expected.worktreesRoot, expected.source)
            || await fs.realpath(storageRoot) !== storageRoot) return null;
        const socket = await socketEvidence(socketPath);
        if (!socket) return null;
        const { readWorkerKernelEvidence } = await import('./localWorkerKernelEvidence.js');
        const before = await readWorkerKernelEvidence();
        const kernel = before && kernelStorage(before, storageRoot, socket);
        if (!kernel || !await workerMountInspection(pinned, kernel.workerId, storageRoot, socket)) return null;
        const checkout = await checkoutIdentity(expected, storageRoot, kernel.mount.device);
        if (!checkout) return null;
        const after = await readWorkerKernelEvidence();
        const currentSocket = await socketEvidence(socketPath);
        const rechecked = after && currentSocket && kernelStorage(after, storageRoot, currentSocket);
        if (!rechecked || rechecked.identity !== kernel.identity || !await workerMountInspection(pinned, kernel.workerId, storageRoot, socket)) return null;
        if (await checkoutIdentity(expected, storageRoot, kernel.mount.device) !== checkout) return null;
        return Object.freeze({ workerContainerId: kernel.workerId, kernelMountIdentity: kernel.identity, checkoutIdentity: checkout });
    } catch { return null; }
}

export function sameLocalWorkerStorage(before: LocalWorkerStorageObservation, after: LocalWorkerStorageObservation | null): boolean {
    return Boolean(after && fullId.test(before.workerContainerId) && hex.test(before.kernelMountIdentity) && hex.test(before.checkoutIdentity)
        && before.workerContainerId === after.workerContainerId && before.kernelMountIdentity === after.kernelMountIdentity
        && before.checkoutIdentity === after.checkoutIdentity);
}
