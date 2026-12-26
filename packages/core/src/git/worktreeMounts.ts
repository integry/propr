import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import logger from '../utils/logger.js';
import type { AgentRunLiveness } from '../agents/runtime/types.js';
import { resolveRepositoryWorktreeRoot } from './repositoryPaths.js';
import { classifyDockerWorktreeMounts, type WorktreeMount } from './worktreeMountClassification.js';
export type { WorktreeMount } from './worktreeMountClassification.js';

const execFileAsync = promisify(execFile);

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

const CONTAINER_ID = /^[a-f0-9]{64}$/;
const DISAPPEARED_CONTAINER = /^(?:Error(?: response from daemon)?:\s*)?No such (?:object|container):\s*([a-f0-9]{64})$/;

function dockerLines(output: string): string[] {
    return output.split(/\r?\n/).filter(line => line.length > 0);
}

/** Remove each exact immutable ID once; a foreign or duplicated observation is not liveness evidence. */
function accountForContainer(remaining: Set<string>, id: string | undefined): void {
    if (!id || !CONTAINER_ID.test(id) || !remaining.delete(id)) throw new Error('docker inspect returned an unexpected or duplicate container ID');
}

/** Host paths mounted into running containers. Throws when Docker can't be read. */
export async function runningContainerMountSources(executeDockerCommand: DockerQuery = queryDocker): Promise<WorktreeMount[]> {
    const listed = await executeDockerCommand('docker', ['ps', '-q', '--no-trunc'], { timeout: 15_000 });
    if (listed.exitCode !== 0 || listed.stderr.trim()) throw new Error(`docker ps failed: ${listed.stderr.trim()}`);
    const ids = dockerLines(listed.stdout);
    const remaining = new Set(ids);
    if (remaining.size !== ids.length || ids.some(id => !CONTAINER_ID.test(id))) throw new Error('docker ps returned invalid or duplicate container IDs');
    if (ids.length === 0) return [];
    const inspected = await executeDockerCommand('docker', [
        'inspect', '--format', '{{.Id}}\t{{json .Config.Cmd}}\t{{json .Config.Labels}}\t{{json .Mounts}}', ...ids,
    ], { timeout: 30_000 });

    // A container can exit between ps and inspect. Accept only the explicit
    // CLI no-such-container error naming one exact listed immutable ID.
    const errors = dockerLines(inspected.stderr).map(line => line.trim());
    if (inspected.exitCode === 1 && errors.length > 0) {
        for (const line of errors) {
            const missing = DISAPPEARED_CONTAINER.exec(line)?.[1];
            if (!missing) throw new Error(`docker inspect failed: ${inspected.stderr.trim()}`);
            accountForContainer(remaining, missing);
        }
    } else if (inspected.exitCode !== 0 || errors.length > 0) {
        throw new Error(`docker inspect failed: ${inspected.stderr.trim()}`);
    }
    const mounts = dockerLines(inspected.stdout).flatMap(line => {
        const fields = line.split('\t');
        if (fields.length !== 4) throw new Error('Invalid Docker inspection row');
        const [id, commandJson, labelsJson, mountsJson] = fields;
        accountForContainer(remaining, id);
        const command: unknown = JSON.parse(commandJson);
        const labels = JSON.parse(labelsJson) as Record<string, string> | null;
        const mounts = JSON.parse(mountsJson) as Array<{ Source: string }>;
        // Service identity is a deployment label, independent of wrappers,
        // entrypoints and additional command arguments. Unlabelled tasks fail closed.
        const services = ['daemon', 'worker', 'indexing-worker', 'api'];
        const service = services.includes(labels?.['propr.service'] ?? '')
            || services.includes(labels?.['com.docker.compose.service'] ?? '');
        return classifyDockerWorktreeMounts(command, labels, mounts, service);
    });
    if (remaining.size > 0) throw new Error('docker inspect returned incomplete mount information');
    return mounts;
}


/** What decides whether worktree liveness needs Docker; injectable for tests. */
export interface WorktreeDockerAuthorityDeps {
    /** Whether any enabled agent (or the instance default) runs on the Docker runtime. */
    dockerRuntimeSelected?: () => Promise<boolean>;
    /** Whether an unreleased follow-up handoff was launched on Docker. */
    dockerHandoffPending?: () => Promise<boolean>;
    /**
     * The launch runtime of every task that may still be running: the runtime
     * its latest agent run recorded, or null when no run was recorded yet.
     */
    liveTaskRuntimes?: () => Promise<Array<string | null>>;
}

/** A task that may still be running, with the runtime its latest agent run recorded (null: none yet). */
export interface WorktreeTaskRun {
    taskId: string;
    repository: string | null;
    runtime: string | null;
}

/** What decides which worktrees remote (Fly Machines, Sprites) runs keep alive; injectable for tests. */
export interface WorktreeRemoteLivenessDeps {
    /** Every task that may still be running, with its recorded launch runtime. */
    liveTaskRuns?: () => Promise<WorktreeTaskRun[]>;
    /** The task liveness reported by the remote runtime its run was launched on. */
    inspectRemoteTaskLiveness?: (runtime: string, taskId: string) => Promise<AgentRunLiveness>;
    /** Worktree root that worktree paths resolve under. */
    worktreesBasePath?: string;
}

/** Task states after which no agent run of the task can be live. */
const TERMINAL_TASK_STATES = ['completed', 'failed', 'cancelled'];
const REMOTE_AGENT_RUNTIMES = ['sprites', 'fly-machines'];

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
 * The runtime recorded by a task's `agent.runtime` timeline event. Remote
 * (beta) runtimes record `executionRuntime`; Docker and unknown or custom
 * runtimes record none, so an event without one counts as Docker.
 */
function recordedLaunchRuntime(metadata: unknown): string | null {
    let parsed: unknown = metadata;
    if (typeof metadata === 'string') {
        try { parsed = JSON.parse(metadata); } catch { return null; }
    }
    const event = parsed as { event?: unknown; agentRuntime?: { executionRuntime?: unknown } } | null;
    if (event?.event !== 'agent.runtime' || !event.agentRuntime || typeof event.agentRuntime !== 'object') return null;
    const runtime = event.agentRuntime.executionRuntime;
    return typeof runtime === 'string' && runtime.trim() ? runtime.trim().toLowerCase() : 'docker';
}

async function nonterminalTaskRuns(): Promise<WorktreeTaskRun[]> {
    const { db } = await import('../db/connection.js');
    const live = await db('tasks as task')
        .leftJoin('task_history as latest', function () {
            this.on('latest.task_id', '=', 'task.task_id').andOn('latest.history_id', '=', db.raw(
                '(select max(history_id) from task_history where task_id = task.task_id)',
            ));
        })
        .where(query => query.whereNull('latest.state').orWhereNotIn('latest.state', TERMINAL_TASK_STATES))
        .select('task.task_id', 'task.repository') as Array<{ task_id: string; repository: string | null }>;
    if (live.length === 0) return [];
    const ids = live.map(task => task.task_id);
    const runtimes = new Map<string, { historyId: number; runtime: string | null }>();
    // Chunked to stay below SQLite's bound-parameter limit.
    for (let offset = 0; offset < ids.length; offset += 500) {
        const events = await db('task_history').whereIn('task_id', ids.slice(offset, offset + 500))
            .where('metadata', 'like', '%agent.runtime%')
            .select('task_id', 'history_id', 'metadata') as Array<{ task_id: string; history_id: number; metadata: unknown }>;
        for (const event of events) {
            const runtime = recordedLaunchRuntime(event.metadata);
            const previous = runtimes.get(event.task_id);
            if (runtime && (!previous || event.history_id > previous.historyId)) {
                runtimes.set(event.task_id, { historyId: event.history_id, runtime });
            }
        }
    }
    return live.map(task => ({ taskId: task.task_id, repository: task.repository, runtime: runtimes.get(task.task_id)?.runtime ?? null }));
}

async function nonterminalTaskRuntimes(): Promise<Array<string | null>> {
    return (await nonterminalTaskRuns()).map(run => run.runtime);
}

/**
 * Whether worktree liveness must consult Docker container mounts. Only runs
 * on the local Docker runtime bind-mount worktrees; Fly Machines and Sprites
 * agents work on a copy, so their worktrees are pinned only by ProPR's own
 * records of active work. Docker is needed only while a run that may be live
 * was launched on it: an unreleased follow-up launched on Docker, or an
 * unfinished task whose latest run recorded Docker (or an unknown or custom
 * runtime). An unfinished task with no recorded run fails closed to the
 * configured selection: Docker when any enabled agent (or the default) selects
 * it. An enabled Docker agent with no live work never requires Docker. Throws
 * when the records cannot be read, so callers fail closed.
 */
export async function worktreeDockerAuthorityRequired(deps: WorktreeDockerAuthorityDeps = {}): Promise<boolean> {
    try {
        if (await (deps.dockerHandoffPending ?? pendingDockerHandoff)()) return true;
        const runtimes = await (deps.liveTaskRuntimes ?? nonterminalTaskRuntimes)();
        if (runtimes.some(runtime => runtime !== null && !REMOTE_AGENT_RUNTIMES.includes(runtime))) return true;
        if (!runtimes.includes(null)) return false;
        return await (deps.dockerRuntimeSelected ?? configuredDockerRuntime)();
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

async function registeredRemoteTaskLiveness(kind: string, taskId: string): Promise<AgentRunLiveness> {
    // Lazy import: worktree helpers load without the agent runtime registry.
    const { getAgentRuntime } = await import('../agents/runtime/registry.js');
    const runtime = getAgentRuntime({ runtime: kind });
    // Never re-derive the runtime: absence from a different one is no evidence the run stopped.
    if (runtime.kind !== kind || !runtime.inspectTaskLiveness) return 'unavailable';
    return runtime.inspectTaskLiveness(taskId);
}

/**
 * Repository worktree roots pinned by remote (Fly Machines, Sprites) runs, from
 * each run's launch runtime liveness (`inspectTaskLiveness`). Remote agents
 * work on a copy, so only the task's own local work can touch its checkout;
 * no exact checkout path is recorded, so a run pins its repository root, as
 * durable task protection does. A run reported live pins it; liveness that
 * cannot be established (an unreachable or unresolvable runtime) also pins
 * it, failing closed for that task only. A stopped or absent run releases
 * nothing by itself: ProPR's durable task records still protect unfinished
 * tasks. Throws when the task records cannot be read, or when a run that may
 * be live names no valid repository to scope it to.
 */
export async function remoteTaskLivenessSources(deps: WorktreeRemoteLivenessDeps = {}): Promise<WorktreeMount[]> {
    const runs = await (deps.liveTaskRuns ?? nonterminalTaskRuns)();
    const root = deps.worktreesBasePath ?? (process.env.GIT_WORKTREES_BASE_PATH || '/tmp/git-processor/worktrees');
    const inspect = deps.inspectRemoteTaskLiveness ?? registeredRemoteTaskLiveness;
    const pinned = await Promise.all(runs.filter(run => run.runtime !== null && REMOTE_AGENT_RUNTIMES.includes(run.runtime)).map(async run => {
        let liveness: AgentRunLiveness;
        try {
            liveness = await inspect(run.runtime!, run.taskId);
        } catch (error) {
            logger.debug({ taskId: run.taskId, runtime: run.runtime, error: (error as Error).message }, 'Remote task liveness unavailable; its repository worktrees stay protected');
            liveness = 'unavailable';
        }
        if (liveness === 'stopped' || liveness === 'not_found') return [];
        const [owner, repo, ...rest] = (run.repository ?? '').split('/');
        try {
            if (rest.length) throw new Error('Expected owner/repo');
            return [resolveRepositoryWorktreeRoot(root, owner, repo)];
        } catch {
            throw new Error(`Remote task ${run.taskId} is ${liveness} with an invalid repository: ${run.repository}`);
        }
    }));
    return pinned.flat();
}

/**
 * Worktree liveness from the runtime each potentially live run was launched
 * on: Docker container mounts when a Docker-runtime run may hold a worktree,
 * plus the repository roots of remote runs their runtime reports live (or
 * cannot report on). Callers combine it with ProPR's durable task records.
 * Throws when either authority cannot be established.
 */
export async function worktreeLivenessSources(
    deps: WorktreeDockerAuthorityDeps & WorktreeRemoteLivenessDeps & { inspectDocker?: () => Promise<WorktreeMount[]> } = {},
): Promise<WorktreeMount[]> {
    // One read of the task records feeds both authorities.
    const runs = await (deps.liveTaskRuns ?? nonterminalTaskRuns)();
    const [docker, remote] = await Promise.all([
        worktreeMountSources({ liveTaskRuntimes: async () => runs.map(run => run.runtime), ...deps }),
        remoteTaskLivenessSources({ ...deps, liveTaskRuns: async () => runs }),
    ]);
    return [...docker, ...remote];
}

let startupProbe: Promise<void> | undefined;
/** A process-level diagnostic; each removal still refreshes liveness authority. Silent when no run needs Docker. */
export function probeWorktreeReclamationDocker(deps: WorktreeDockerAuthorityDeps = {}): Promise<void> {
    return startupProbe ??= (async () => {
        try {
            if (!await worktreeDockerAuthorityRequired(deps)) {
                logger.info('No live run uses the Docker runtime; worktree liveness uses ProPR task records, not Docker mounts');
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
