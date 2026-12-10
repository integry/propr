import logger from '../utils/logger.js';
import { RUNNER_SESSION_RECORD_TTL_MS, type RunnerSessionDirectory } from './runnerSessionDirectory.js';

/** No session of this runner is held by this API process. */
export class RunnerNotConnectedError extends Error {
    readonly code = 'RUNNER_NOT_CONNECTED';
    constructor(readonly runnerId: string, detail = 'is not connected') {
        super(`Runner ${runnerId} ${detail}`);
        this.name = 'RunnerNotConnectedError';
    }
}

/** Pending fences of runners whose session ended, so another process can carry them out after a restart. */
export interface RunnerFenceSchedule {
    schedule(runnerId: string, dueAt: number): Promise<void>;
    cancel(runnerId: string): Promise<void>;
    /** Runner ids whose fence is due at `now`. */
    due(now: number): Promise<string[]>;
    /** Removes the entry when it is still the one due at or before `now`. */
    complete(runnerId: string, now: number): Promise<void>;
}

export function createMemoryRunnerFenceSchedule(): RunnerFenceSchedule & { entries: Map<string, number> } {
    const entries = new Map<string, number>();
    return {
        entries,
        async schedule(runnerId, dueAt) { entries.set(runnerId, dueAt); },
        async cancel(runnerId) { entries.delete(runnerId); },
        async due(now) { return [...entries].filter(([, dueAt]) => dueAt <= now).map(([runnerId]) => runnerId); },
        async complete(runnerId, now) { if ((entries.get(runnerId) ?? Infinity) <= now) entries.delete(runnerId); },
    };
}

/** What the session hub's sweeps read and act on. */
export interface RunnerSweepContext {
    directory: RunnerSessionDirectory;
    fences: RunnerFenceSchedule;
    watches: RunnerFenceSchedule;
    now: () => number;
    leaseWindowMs: number;
    /** Whether this process holds a session of the runner. */
    hasSession: (runnerId: string) => boolean;
    onDisconnected?: (runnerId: string) => Promise<void>;
    fenceHolders?: (runnerId: string) => Promise<number>;
}

/** Whether a session of the runner is held here or recorded by another process. */
async function sessionHeld(context: RunnerSweepContext, runnerId: string): Promise<boolean> {
    return context.hasSession(runnerId) || Boolean(await context.directory.lookup(runnerId));
}

/**
 * Marks disconnected the runners whose session holder stopped refreshing
 * them without ending them (its process was killed or crashed), and
 * schedules their fence after the lease window.
 */
export async function sweepLostRunnerSessions(context: RunnerSweepContext): Promise<string[]> {
    const lost: string[] = [];
    let due: string[];
    try {
        due = await context.watches.due(context.now());
    } catch (error) {
        logger.debug({ err: String(error) }, '[runners] Could not read due runner session watches');
        return lost;
    }
    for (const runnerId of due) {
        try {
            if (await sessionHeld(context, runnerId)) {
                // A holder still records the session: keep watching it.
                await context.watches.schedule(runnerId, context.now() + RUNNER_SESSION_RECORD_TTL_MS);
                continue;
            }
            logger.warn({ runnerId }, '[runners] The API process holding a runner session stopped without ending it; marking the runner disconnected');
            await context.onDisconnected?.(runnerId);
            // The fence is owed before the watch goes, so a failure in between only repeats this.
            await context.fences.schedule(runnerId, context.now() + context.leaseWindowMs);
            await context.watches.complete(runnerId, context.now());
            lost.push(runnerId);
        } catch (error) {
            logger.warn({ runnerId, err: String(error) }, '[runners] Could not recover a lost runner session; retrying');
        }
    }
    return lost;
}

/** Fences the holders of runners that stayed disconnected past the lease window. */
export async function sweepDueRunnerFences(context: RunnerSweepContext): Promise<string[]> {
    const fenced: string[] = [];
    let due: string[];
    try {
        due = await context.fences.due(context.now());
    } catch (error) {
        logger.debug({ err: String(error) }, '[runners] Could not read due runner fences');
        return fenced;
    }
    for (const runnerId of due) {
        try {
            if (await sessionHeld(context, runnerId)) {
                await context.fences.cancel(runnerId);
                continue;
            }
            const count = await (context.fenceHolders?.(runnerId) ?? Promise.resolve(0));
            await context.fences.complete(runnerId, context.now());
            fenced.push(runnerId);
            logger.warn({ runnerId, fencedHolders: count }, '[runners] Runner stayed disconnected past the lease window; its holders are fenced');
        } catch (error) {
            logger.warn({ runnerId, err: String(error) }, '[runners] Could not fence a disconnected runner; retrying');
        }
    }
    return fenced;
}
