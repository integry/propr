import path from 'node:path';
import { realpathSync } from 'node:fs';
import { AGENT_WORKSPACE_PATH } from '@propr/shared';
import { resolveRepositoryWorktreePath } from './repositoryPaths.js';

const GIT_STORAGE_TARGET = '/tmp/git-processor';

interface AgentMountPathProof { local: string; canonical: string; sharedRoot: boolean }

export type WorktreeMount = string | {
    source: string;
    service: boolean;
    /** Conservative local view when Docker describes a different host path for the same destination. */
    mappedSource?: string;
    /** Present only on the exact shared read-only Git bind of a recognized run. */
    agentWorkspace?: [owner: string, repository: string, directory: string];
    /** Local path resolutions used in that proof, checked again at removal. */
    agentMountPaths?: AgentMountPathProof[];
};

interface DockerMount {
    Source: string;
    Destination?: unknown;
    Type?: unknown;
    RW?: unknown;
    Mode?: unknown;
    Propagation?: unknown;
}

function absoluteSource(source: string): string | null {
    if (!path.posix.isAbsolute(source) || source.includes('\0') || /[\\\r\n]/.test(source) || source.split('/').some(part => part === '..' || part === '.')) return null;
    return path.posix.resolve(source);
}

function relativeUnder(parent: string, child: string): string | null {
    const relative = path.posix.relative(parent, child);
    return relative === '..' || relative.startsWith('../') || path.posix.isAbsolute(relative) ? null : relative;
}

function labelValue(value: unknown): value is string {
    return typeof value === 'string' && value.length > 0 && value.length <= 512 && !/\s/.test(value) && !value.includes('\0');
}

/** Task attempt and admission labels are added at the physical Docker launch boundary. */
function identifiedAgent(labels: Record<string, unknown> | null, command: unknown): boolean {
    if (!labels || labels['propr.service'] !== undefined || labels['com.docker.compose.service'] !== undefined
        || !labelValue(labels['propr.task.id']) || !Array.isArray(command) || !command.length || !command.every(arg => typeof arg === 'string')) return false;
    const generation = labels['propr.task.attempt-generation'];
    if (typeof generation === 'string' && /^[a-f0-9]{64}$/.test(generation)) return true;
    const token = labels['propr.agent-admission.token'];
    const instance = labels['propr.agent-admission.instance'];
    return typeof token === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(token)
        && typeof instance === 'string' && /^[a-f0-9]{64}$/.test(instance)
        && labelValue(labels['propr.agent-admission.runner']);
}

function normalBind(mount: DockerMount, readOnly: boolean): boolean {
    return mount.Type === 'bind' && mount.RW === !readOnly && mount.Mode === (readOnly ? 'ro' : 'rw')
        && mount.Propagation === 'rprivate' && absoluteSource(mount.Source) !== null;
}

function ownWorkspace(root: DockerMount, mounts: DockerMount[]): [string, string, string] | undefined {
    if (!normalBind(root, true)) return undefined;
    const source = absoluteSource(root.Source)!;
    // The launcher mounts the fixed git-processor root, not an arbitrary
    // broader host directory. Host translations may retain its basename.
    if (path.posix.basename(source) !== 'git-processor') return undefined;
    const workspaceMounts = mounts.filter(mount => mount.Destination === AGENT_WORKSPACE_PATH);
    if (workspaceMounts.length !== 1) return undefined;
    const [workspace] = workspaceMounts;
    if (!normalBind(workspace, false) && !normalBind(workspace, true)) return undefined;
    const rootPath = path.posix.join(source, 'worktrees');
    const relative = relativeUnder(rootPath, absoluteSource(workspace.Source)!);
    const parts = relative?.split('/') ?? [];
    if (parts.length !== 3) return undefined;
    const [owner, repository, directory] = parts;
    try {
        resolveRepositoryWorktreePath(rootPath, owner, repository, directory);
        return [owner, repository, directory];
    } catch { return undefined; }
}

/** Map host-path aliases conservatively, including other ancestor or child binds.
 * An uncertain or duplicate mapping pins the whole local Git storage instead
 * of letting a differently spelled Docker source hide a live mount. */
function projectedSource(mount: DockerMount, roots: DockerMount[], localRoot: string): string | undefined {
    if (mount.Destination === GIT_STORAGE_TARGET) return localRoot;
    const source = absoluteSource(mount.Source);
    if (!source) return undefined;
    const projections = new Set<string>();
    for (const root of roots) {
        const hostRoot = absoluteSource(root.Source);
        if (!hostRoot) continue;
        const relative = relativeUnder(hostRoot, source);
        if (relative !== null) projections.add(path.join(localRoot, relative));
        else if (relativeUnder(source, hostRoot) !== null) projections.add(localRoot);
    }
    return projections.size > 1 ? localRoot : [...projections][0];
}

/**
 * The shared root used to protect even another bind whose source was an
 * alias of a checkout. Account for each additional host source. When the
 * Docker host root needed projection, an unrelated path coincidentally
 * existing in the worker is not evidence that the host bind is accounted for.
 */
function mountPathProofs(mounts: DockerMount[], shared: DockerMount, localRoot: string): AgentMountPathProof[] | undefined {
    const proofs: AgentMountPathProof[] = [];
    const sameNamespace = absoluteSource(shared.Source) === path.posix.resolve(localRoot);
    for (const mount of mounts) {
        if (mount.Type === 'tmpfs' && mount.Source === '') continue;
        if ((mount.Type !== 'bind' && mount.Type !== 'volume') || !absoluteSource(mount.Source)) return undefined;
        const projected = projectedSource(mount, [shared], localRoot);
        if (!projected && !sameNamespace) return undefined;
        const local = projected ?? mount.Source;
        try {
            proofs.push({ local, canonical: realpathSync(local), sharedRoot: mount === shared });
        } catch { return undefined; }
    }
    return proofs;
}

/** The default worker and the normal custom layout share the Git storage's
 * worktrees child. Unknown layouts get no special exemption. */
function localStorageRoot(): string {
    const worktrees = path.resolve(process.env.GIT_WORKTREES_BASE_PATH || path.join(GIT_STORAGE_TARGET, 'worktrees'));
    const parent = path.dirname(worktrees);
    return path.basename(worktrees) === 'worktrees' && path.basename(parent) === 'git-processor' ? parent : GIT_STORAGE_TARGET;
}

/** Parse complete mount sets; never infer an exemption from a lone label or mount. */
export function classifyDockerWorktreeMounts(command: unknown, labels: Record<string, unknown> | null, mounts: DockerMount[], service: boolean): WorktreeMount[] {
    const roots = mounts.filter(mount => mount.Destination === GIT_STORAGE_TARGET);
    const localRoot = localStorageRoot();
    const shared = !service && roots.length === 1 && identifiedAgent(labels, command) ? roots[0] : undefined;
    const workspace = shared ? ownWorkspace(shared, mounts) : undefined;
    const proofs = shared && workspace ? mountPathProofs(mounts, shared, localRoot) : undefined;
    return mounts.map(mount => {
        if (typeof mount.Source !== 'string') throw new Error('Invalid Docker mount source');
        // Keep the original host source even when there is a projection.
        const mappedSource = service ? undefined : projectedSource(mount, roots, localRoot);
        return { source: mount.Source, service,
            ...(mappedSource && mappedSource !== mount.Source ? { mappedSource } : {}),
            ...(mount === shared && workspace && proofs ? { agentWorkspace: workspace, agentMountPaths: proofs } : {}),
        };
    });
}
