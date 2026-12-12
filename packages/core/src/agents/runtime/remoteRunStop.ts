import logger from '../../utils/logger.js';
import {
    clearWorkerAbortSignalWithClient,
    closeAbortRedis,
    createAbortRedis,
    plannerAbortSignalKeyForTask,
    readTaskStopRequest,
    type AbortRedisFactory,
} from '../../claude/docker/dockerAbortController.js';
import { ExecutionAbortedError } from '../../claude/docker/dockerExecutionOwnership.js';
import type { AgentRunHandle } from './types.js';

/**
 * A goal step stopped at its boundary before its agent started: nothing ran,
 * so the step delivered no input and changed no session state.
 */
export class AgentRunInterruptedBeforeStartError extends ExecutionAbortedError {
    constructor(name: string, options?: { cause?: unknown }) {
        super(`Agent run ${name} was stopped at a goal boundary before its agent started`);
        this.name = 'AgentRunInterruptedBeforeStartError';
        if (options?.cause !== undefined) this.cause = options.cause;
    }
}

let defaultRedisFactory: AbortRedisFactory = createAbortRedis;

/** Test hook: where remote run stop watchers read stop requests (`undefined`: the instance's Redis). */
export function setRemoteRunStopRedisFactory(factory: AbortRedisFactory | undefined): void {
    defaultRedisFactory = factory ?? createAbortRedis;
}

/**
 * Watches a task's stop requests for a run on a runtime without a local
 * process to kill (Sprites, Fly Machines): the remote counterpart of the
 * Docker abort checker, on the same `worker:abort` marker and task state.
 *
 * - A goal-boundary stop (pause, input, model change) interrupts the run
 *   through its handle, so the step's workspace and session state come back
 *   and the goal can resume the same session. The task is not cancelled.
 * - Any other stop (cancellation, a withdrawn comment, a planner abort) calls
 *   `abort` with an {@link ExecutionAbortedError}; the caller aborts the
 *   signal it gave the run, which the run treats as cancellation.
 *
 * Watching starts with the run, before its sandbox exists: a request already
 * pending (one that arrived before the run, or while its Sprite or Machine is
 * being created) is acted on at the first poll. The worker marker is consumed
 * once acted on, as the Docker checker does, so the goal's next step does not
 * stop at once. Returns the function that ends the watch.
 */
export function watchRemoteRunStops(
    taskId: string,
    handle: Required<Pick<AgentRunHandle, 'interrupt'>>,
    abort: (reason: ExecutionAbortedError) => void,
    options: { redisFactory?: AbortRedisFactory; pollIntervalMs?: number } = {},
): () => Promise<void> {
    const plannerAbortKey = plannerAbortSignalKeyForTask(taskId);
    const redis = (options.redisFactory ?? defaultRedisFactory)();
    let active = true;
    let acted = false;
    let poll: Promise<void> | undefined;
    const check = async () => {
        const request = await readTaskStopRequest(redis, taskId, plannerAbortKey);
        if (!active || acted || !request) return;
        acted = true;
        logger.info({ taskId, request }, request === 'boundary'
            ? 'Goal boundary stop detected, interrupting the remote run'
            : 'Abort signal detected, stopping the remote run');
        if (request === 'boundary') handle.interrupt();
        else abort(new ExecutionAbortedError());
        await clearWorkerAbortSignalWithClient(taskId, redis);
    };
    const tick = () => {
        if (poll || !active || acted) return;
        poll = check()
            .catch(error => logger.warn({ taskId, error: (error as Error).message }, 'Remote run stop state unavailable; cancellation cannot be verified'))
            .finally(() => { poll = undefined; });
    };
    const interval = setInterval(tick, options.pollIntervalMs ?? 2000);
    interval.unref?.();
    tick();
    let closing: Promise<void> | undefined;
    return () => closing ??= (async () => {
        active = false;
        clearInterval(interval);
        await poll;
        await closeAbortRedis(redis);
    })();
}

/**
 * Runs a remote agent run and, when `unstarted` reports it was interrupted
 * before its agent could start, rejects with
 * {@link AgentRunInterruptedBeforeStartError} instead of its own outcome.
 */
export async function rejectInterruptedBeforeStart<T>(name: string, run: () => Promise<T>, unstarted: () => boolean): Promise<T> {
    let outcome: T;
    try { outcome = await run(); }
    catch (error) { throw unstarted() && !(error instanceof AgentRunInterruptedBeforeStartError) ? new AgentRunInterruptedBeforeStartError(name, { cause: error }) : error; }
    if (unstarted()) throw new AgentRunInterruptedBeforeStartError(name);
    return outcome;
}
