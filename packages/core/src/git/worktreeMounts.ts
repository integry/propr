import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import logger from '../utils/logger.js';

const execFileAsync = promisify(execFile);

export type WorktreeMount = string | { source: string; service: boolean };
type DockerQuery = (command: string, args: string[], options: { timeout: number }) => Promise<{ exitCode: number | null; stdout: string; stderr: string }>;

// Keep mount inspection independent of agent execution, queues and their timers.
const queryDocker: DockerQuery = async (command, args, options) => {
    try {
        const result = await execFileAsync(command, args, { ...options, maxBuffer: 16 * 1024 * 1024 });
        return { ...result, exitCode: 0 };
    } catch (error) {
        const failure = error as Error & { code?: number; stdout?: string; stderr?: string };
        if (typeof failure.code !== 'number') throw error;
        return { exitCode: failure.code, stdout: failure.stdout ?? '', stderr: failure.stderr ?? failure.message };
    }
};

/** Host paths mounted into running containers. Throws when Docker can't be read. */
export async function runningContainerMountSources(executeDockerCommand: DockerQuery = queryDocker): Promise<WorktreeMount[]> {
    const listed = await executeDockerCommand('docker', ['ps', '-q', '--no-trunc'], { timeout: 15_000 });
    if (listed.exitCode !== 0) throw new Error(`docker ps failed: ${listed.stderr.trim()}`);
    const ids = listed.stdout.split('\n').map(id => id.trim()).filter(Boolean);
    if (ids.length === 0) return [];
    const inspected = await executeDockerCommand('docker', [
        'inspect', '--format', '{{json .Config.Cmd}}\t{{json .Config.Labels}}\t{{json .Mounts}}', ...ids,
    ], { timeout: 30_000 });
    // A container can exit between ps and inspect; any other failure is unknown liveness.
    if (inspected.exitCode !== 0 && !/No such (object|container)/i.test(inspected.stderr)) {
        throw new Error(`docker inspect failed: ${inspected.stderr.trim()}`);
    }
    return inspected.stdout.split('\n').filter(line => line.trim()).flatMap(line => {
        const [commandJson, labelsJson, mountsJson] = line.split('\t');
        const command: unknown = JSON.parse(commandJson);
        const labels = JSON.parse(labelsJson) as Record<string, string> | null;
        const mounts = JSON.parse(mountsJson) as Array<{ Source: string }>;
        // Service identity is a deployment label, independent of wrappers,
        // entrypoints and additional command arguments. Unlabelled tasks fail closed.
        const services = ['daemon', 'worker', 'indexing-worker', 'api'];
        const service = services.includes(labels?.['propr.service'] ?? '')
            || services.includes(labels?.['com.docker.compose.service'] ?? '');
        void command; // Parse/validate the complete Docker response even with label identity.
        return mounts.map(mount => {
            if (typeof mount.Source !== 'string') throw new Error('Invalid Docker mount source');
            return { source: mount.Source, service };
        });
    });
}


/** What decides whether worktree liveness needs Docker; injectable for tests. */
export interface WorktreeDockerAuthorityDeps {
    /** Whether any enabled agent (or the instance default) runs on the Docker runtime. */
    dockerRuntimeSelected?: () => Promise<boolean>;
    /** Whether an unreleased follow-up handoff was launched on Docker. */
    dockerHandoffPending?: () => Promise<boolean>;
}

async function configuredDockerRuntime(): Promise<boolean> {
    // Lazy imports: worktree helpers load without the config store or agent registry.
    const [{ getConfigStrict }, { agentRuntimeUsage }] = await Promise.all([
        import('../config/configStore.js'),
        import('../agents/runtime/agentRuntimePackageProfile.js'),
    ]);
    // Strict: a failed read must not look like "no agents" and silently skip Docker.
    const agents = await getConfigStrict<Parameters<typeof agentRuntimeUsage>[0]>('agents', []);
    return (await agentRuntimeUsage(Array.isArray(agents) ? agents : [])).docker;
}

async function pendingDockerHandoff(): Promise<boolean> {
    const { db } = await import('../db/connection.js');
    // Handoffs recorded before launch runtimes were persisted prove a Docker
    // launch only through a bound container (only Docker reports one).
    return !!await db('pr_followup_handoffs').whereNot('status', 'released')
        .where(query => query.where('agent_runtime', 'docker')
            .orWhere(legacy => legacy.whereNull('agent_runtime').whereNotNull('container_id')))
        .first('worktree_path');
}

/**
 * Whether worktree liveness must consult Docker container mounts. Only runs
 * on the local Docker runtime bind-mount worktrees; Fly Machines and Sprites
 * agents work on a copy, so their worktrees are pinned only by ProPR's own
 * records of active work. Docker is needed while any agent selects it (an
 * unknown or custom runtime counts as Docker) or an unreleased follow-up was
 * launched on it. Throws when the selection cannot be read, so callers fail closed.
 */
export async function worktreeDockerAuthorityRequired(deps: WorktreeDockerAuthorityDeps = {}): Promise<boolean> {
    try {
        if (await (deps.dockerRuntimeSelected ?? configuredDockerRuntime)()) return true;
        return await (deps.dockerHandoffPending ?? pendingDockerHandoff)();
    } catch (error) {
        throw new Error(`Could not determine which agent runtimes may use worktrees: ${(error as Error).message}`);
    }
}

/**
 * Host paths that running agents may be using: Docker container mounts when a
 * Docker-runtime run may hold a worktree, otherwise none (remote runtimes
 * never mount local worktrees). Throws when that cannot be established.
 */
export async function worktreeMountSources(
    deps: WorktreeDockerAuthorityDeps & { inspectDocker?: () => Promise<WorktreeMount[]> } = {},
): Promise<WorktreeMount[]> {
    if (!await worktreeDockerAuthorityRequired(deps)) return [];
    return (deps.inspectDocker ?? (() => runningContainerMountSources()))();
}

let startupProbe: Promise<void> | undefined;
/** A process-level diagnostic; each removal still refreshes liveness authority. Silent when no run needs Docker. */
export function probeWorktreeReclamationDocker(deps: WorktreeDockerAuthorityDeps = {}): Promise<void> {
    return startupProbe ??= (async () => {
        try {
            if (!await worktreeDockerAuthorityRequired(deps)) {
                logger.info('No agent runs on the Docker runtime; worktree liveness uses ProPR task records, not Docker mounts');
                return;
            }
        } catch {
            // Undetermined runtime selection: probe Docker, which may be needed.
        }
        await runningContainerMountSources().then(() => undefined).catch(error => {
            logger.warn({ error: (error as Error).message }, 'Worktree reclamation disabled: Docker unavailable; provide the Docker CLI on PATH and access to its socket');
        });
    })();
}

/** Tests only: forget the memoized startup probe. */
export function resetWorktreeReclamationProbeForTests(): void {
    startupProbe = undefined;
}
