import type {
    AgentRunHandle, AgentRunResult, AgentRunSpec, AgentRuntime, WorkspaceTransportMode,
} from '../agents/runtime/types.js';
import { getExecutionAbortError, getExecutionOwnershipContext } from '../claude/docker/dockerExecutionOwnership.js';
import logger from '../utils/logger.js';

export { WORKSPACE_TRANSPORT_ENV, configuredWorkspaceTransportRefusal, resolveWorkspaceTransportMode, runtimeWorkspaceTransports } from './workspaceTransportMode.js';

/** What a finished run's workspace result did to the worker worktree. */
export interface WorkspaceRunOutcome {
    applied: boolean;
    /** How the result reached the worker: the temporary ref, or the bundle fallback. */
    via?: 'ref' | 'bundle';
    /** The run's result snapshot commit. */
    commit?: string;
    /** Why nothing was applied. */
    reason?: string;
}

export interface WorkspaceCompletionOptions {
    /**
     * Cancellation of the run. Once it is aborted the worker worktree is not
     * changed: completion rejects with the abort error, and a result already
     * retrieved stays where cleanup keeps it for recovery.
     */
    signal?: AbortSignal;
}

/** A spec prepared for one run, plus the steps that bring its result back. */
export interface PreparedWorkspace {
    readonly spec: AgentRunSpec;
    /**
     * Values the runtime's launch environment must carry for variables the
     * spec references by name only (secrets never written into the spec).
     */
    readonly launchEnvironment: Readonly<Record<string, string>>;
    /** Bring the finished run's result into the worker worktree, unless the run is cancelled first. */
    complete(handle: AgentRunHandle, result: AgentRunResult, options?: WorkspaceCompletionOptions): Promise<WorkspaceRunOutcome>;
    /** Always called last, whatever happened: temporary refs, credentials and the kept run are discarded. */
    cleanup(handle?: AgentRunHandle): Promise<void>;
}

/**
 * How a task workspace reaches an agent run and how its result returns.
 * The worker keeps ownership of the worktree, commits and PRs in every mode.
 */
export interface WorkspaceTransport {
    readonly mode: WorkspaceTransportMode;
    prepare(spec: AgentRunSpec, taskId?: string): Promise<PreparedWorkspace>;
}

export class WorkspaceTransportError extends Error {
    constructor(message: string, options?: { cause?: unknown }) {
        super(message, options);
        this.name = 'WorkspaceTransportError';
    }
}

/** Today's transport: the worktree is bind-mounted, so the run edits it in place. */
export class BindWorkspaceTransport implements WorkspaceTransport {
    readonly mode = 'bind' as const;

    async prepare(spec: AgentRunSpec): Promise<PreparedWorkspace> {
        return {
            spec,
            launchEnvironment: {},
            complete: async () => ({ applied: true }),
            cleanup: async () => undefined,
        };
    }
}

class ScratchWorkspaceTransport implements WorkspaceTransport {
    readonly mode = 'none' as const;

    async prepare(spec: AgentRunSpec): Promise<PreparedWorkspace> {
        if (spec.workspace.kind !== 'scratch') {
            throw new WorkspaceTransportError('The none workspace transport requires a scratch workspace');
        }
        return {
            spec: {
                ...spec,
                workspace: { ...spec.workspace, mode: 'none', clone: undefined },
                repoSetup: undefined,
                mounts: spec.mounts.filter(mount => mount.purpose !== 'workspace' && mount.purpose !== 'git'),
            },
            launchEnvironment: {},
            complete: async () => ({ applied: false, reason: 'scratch workspace' }),
            cleanup: async handle => { await handle?.release?.(); },
        };
    }
}

export async function createWorkspaceTransport(mode: WorkspaceTransportMode): Promise<WorkspaceTransport> {
    if (mode === 'bind') return new BindWorkspaceTransport();
    if (mode === 'none') return new ScratchWorkspaceTransport();
    // The clone transport brings git and GitHub auth; bind-mode launches never load them.
    const { CloneWorkspaceTransport } = await import('./workspaceCloneTransport.js');
    return new CloneWorkspaceTransport();
}

type LaunchOptions = { taskId?: string; extraEnvVars?: Record<string, string>; signal?: AbortSignal };

/** The run's cancellation: the caller's signal and the protected execution's ownership, as the Docker runtime honours them. */
function runCancellation(options: LaunchOptions): AbortSignal | undefined {
    const signals = [options.signal, getExecutionOwnershipContext()?.signal].filter((signal): signal is AbortSignal => !!signal);
    return signals.length > 1 ? AbortSignal.any(signals) : signals[0];
}

/**
 * Run `spec` on `runtime` through `transport`: prepare the workspace, start
 * the run, bring its result into the worker worktree, then clean up. A run
 * that rejects (aborted, stopped, ownership lost) applies nothing; neither
 * does one cancelled after it exited, while its result is being returned
 * (the abort error is what the caller sees). A run that exited non-zero
 * still returns what it left (the worker preserves partial work); if that
 * return fails, the run's own failure is what the caller sees.
 */
export async function runWithWorkspaceTransport<Options extends LaunchOptions, Result extends AgentRunResult>(
    runtime: AgentRuntime<Options, Result>,
    spec: AgentRunSpec,
    options: Options,
    { transport, assertSupported = () => undefined, onStart, beforeStart }: {
        transport: WorkspaceTransport; assertSupported?: (spec: AgentRunSpec) => void;
        beforeStart?: () => void;
        /** Receives the run's handle as soon as it is started (e.g. to watch for stop requests). */
        onStart?: (handle: AgentRunHandle<Result>) => void;
    },
): Promise<Result> {
    const signal = runCancellation(options);
    const prepared = await transport.prepare(spec, options.taskId);
    let handle: AgentRunHandle<Result> | undefined;
    try {
        assertSupported(prepared.spec);
        const launchEnvironment = Object.keys(prepared.launchEnvironment).length > 0
            ? { extraEnvVars: { ...options.extraEnvVars, ...prepared.launchEnvironment } }
            : {};
        beforeStart?.();
        handle = runtime.start(prepared.spec, { ...options, ...launchEnvironment });
        onStart?.(handle);
        const result = await handle.wait();
        try {
            const outcome = await prepared.complete(handle, result, { signal });
            logger.info({ run: spec.name, transport: transport.mode, ...outcome }, 'Workspace transport returned the run result');
        } catch (error) {
            // A cancelled run reports its cancellation, whatever its exit status.
            const aborted = getExecutionAbortError(signal);
            if (aborted) {
                logger.warn({ run: spec.name, transport: transport.mode, error: (error as Error).message },
                    'Run cancelled while its workspace result was being returned');
                throw aborted;
            }
            if (result.exitCode === 0 && !result.timedOut) throw error;
            logger.warn({ run: spec.name, transport: transport.mode, exitCode: result.exitCode, error: (error as Error).message },
                'Could not return the workspace of a failed run');
        }
        return result;
    } finally {
        await prepared.cleanup(handle).catch(error => {
            logger.warn({ run: spec.name, transport: transport.mode, error: (error as Error).message }, 'Workspace transport cleanup failed');
        });
    }
}
