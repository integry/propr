import { randomUUID } from 'node:crypto';
import { RUNNER_PROTOCOL_VERSION } from '@propr/shared';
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

/** The runner is connected but offers no probe channel (it predates them): a probe would need its protocol connection. */
export class RunnerProbeUnsupportedError extends Error {
    readonly code = 'RUNNER_PROBE_UNSUPPORTED';
    constructor(readonly runnerId: string) {
        super(`Runner ${runnerId} does not offer a probe channel. Upgrade and restart the runner with a ProPR CLI matching the instance (runner protocol version ${RUNNER_PROTOCOL_VERSION}).`);
        this.name = 'RunnerProbeUnsupportedError';
    }
}

/** An enrolled runner that predates the dedicated login transport must be updated, never opened on the worker channel. */
export class RunnerLoginChannelUnsupportedError extends Error {
    readonly name = 'RunnerLoginChannelUnsupportedError';
    constructor(runnerId: string) {
        super(`Runner ${runnerId} does not offer isolated interactive login. Update and restart its ProPR CLI, or use "Paste a key or token" instead.`);
    }
}

/** Deadlines kept per runner (the watch over live sessions). */
export interface RunnerFenceSchedule {
    schedule(runnerId: string, dueAt: number): Promise<void>;
    cancel(runnerId: string): Promise<void>;
    /** Runner ids whose deadline is due at `now`. */
    due(now: number): Promise<string[]>;
    /** Removes the entry when it is still the one due at or before `now`. */
    complete(runnerId: string, now: number): Promise<void>;
}

/**
 * A sweep's claim on a fence it carries out. `claimedAt` is when the claim was
 * granted, on the clock of the Redis holding the fence (Redis TIME), which
 * the admission ledger also stamps its holders with.
 */
export interface RunnerFenceClaim {
    token: string;
    claimedAt: number;
}

/**
 * Which holders a disconnect fence may fence: only those admitted at or before
 * `admittedUntil` (the claim's time). A reconnect can cancel the fence only
 * after the claim lapsed, which is later than that, so a sweeper that stalled
 * past its claim never fences work admitted once the runner reconnected.
 */
export interface RunnerFenceScope {
    admittedUntil: number;
}

/** What cancelling a pending fence found: none is pending any more, or a sweep is carrying it out. */
export type RunnerFenceCancel = 'cancelled' | 'fencing';

/**
 * Pending fences of runners whose session ended, so another process can carry
 * them out after a restart. A sweep claims a fence before carrying it out,
 * and only while it is due, unclaimed and no session of the runner is
 * recorded; a reconnecting runner's announcement cancels the fence only while
 * it is unclaimed. Claim and cancel exclude each other, so a fence is either
 * cancelled by the reconnect or carried out before the new session is used.
 */
export interface RunnerFenceQueue {
    schedule(runnerId: string, dueAt: number): Promise<void>;
    /** Removes a pending, unclaimed fence; `fencing` (nothing removed) while a sweep holds its claim. */
    cancel(runnerId: string): Promise<RunnerFenceCancel>;
    /** Runner ids whose fence is due at `now`. */
    due(now: number): Promise<string[]>;
    /**
     * Claims the fence for carrying it out: only when it is due at `now`, not
     * claimed, and no session of the runner is recorded. The claim lapses after
     * `holdMs`. Returns the claim, or null.
     */
    claim(runnerId: string, now: number, holdMs: number): Promise<RunnerFenceClaim | null>;
    /** Removes the fence carried out under `token`, with its claim. */
    finish(runnerId: string, token: string): Promise<void>;
    /** Gives up the claim `token` (the fence stays pending, to be retried). */
    release(runnerId: string, token: string): Promise<void>;
}

/** How long a sweep's claim on a fence it carries out lasts; a reconnect waits at most this long for it. */
export const RUNNER_FENCE_CLAIM_HOLD_MS = 60_000;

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

/** A fence queue in this process's memory; `directory` is consulted for a recorded session when claiming. */
export function createMemoryRunnerFenceQueue(directory?: Pick<RunnerSessionDirectory, 'lookup'>): RunnerFenceQueue & {
    entries: Map<string, number>; claims: Map<string, { token: string; expiresAt: number }>;
} {
    const entries = new Map<string, number>();
    const claims = new Map<string, { token: string; expiresAt: number }>();
    const claimed = (runnerId: string) => {
        const claim = claims.get(runnerId);
        if (claim && claim.expiresAt <= Date.now()) claims.delete(runnerId);
        return claims.get(runnerId);
    };
    return {
        entries,
        claims,
        async schedule(runnerId, dueAt) { entries.set(runnerId, dueAt); },
        async cancel(runnerId) {
            if (claimed(runnerId)) return 'fencing';
            entries.delete(runnerId);
            return 'cancelled';
        },
        async due(now) { return [...entries].filter(([, dueAt]) => dueAt <= now).map(([runnerId]) => runnerId); },
        async claim(runnerId, now, holdMs) {
            const recorded = directory ? await directory.lookup(runnerId) : null;
            // Checked together after the lookup, with no await between them and the claim.
            if (recorded || (entries.get(runnerId) ?? Infinity) > now || claimed(runnerId)) return null;
            const token = randomUUID();
            const claimedAt = Date.now();
            claims.set(runnerId, { token, expiresAt: claimedAt + holdMs });
            return { token, claimedAt };
        },
        async finish(runnerId, token) {
            if (claimed(runnerId)?.token !== token) return;
            claims.delete(runnerId);
            entries.delete(runnerId);
        },
        async release(runnerId, token) {
            if (claimed(runnerId)?.token === token) claims.delete(runnerId);
        },
    };
}

/**
 * Cancels the pending fence of a runner whose new session is being announced,
 * waiting out a fence a sweep is carrying out (and retrying when the schedule
 * cannot be reached), so the new session is never used while its runner's
 * holders are being fenced. Gives up when `ended` turns true.
 *
 * `secure` runs before every cancel attempt and must succeed for the attempt
 * to be made: it durably records what replaces the fence as the recovery
 * obligation (the session watch), so a process that dies after the cancel
 * never leaves the runner with neither.
 */
export async function cancelPendingFence(
    fences: RunnerFenceQueue, runnerId: string, ended: () => boolean, secure: () => Promise<void> = async () => undefined,
): Promise<void> {
    let delayMs = 50;
    while (!ended()) {
        try {
            await secure();
            if (await fences.cancel(runnerId) === 'cancelled') return;
            logger.info({ runnerId }, '[runners] A reconnected runner\'s fence is being carried out; waiting for it before using the session');
        } catch (error) {
            logger.warn({ runnerId, err: String(error) }, '[runners] Could not record the session watch or cancel the pending fence of a reconnected runner; retrying');
        }
        await new Promise(resolve => setTimeout(resolve, delayMs));
        delayMs = Math.min(delayMs * 2, 2_000);
    }
}

/** What the session hub's sweeps read and act on. */
export interface RunnerSweepContext {
    directory: RunnerSessionDirectory;
    fences: RunnerFenceQueue;
    watches: RunnerFenceSchedule;
    now: () => number;
    leaseWindowMs: number;
    /** Whether this process holds a session of the runner. */
    hasSession: (runnerId: string) => boolean;
    onDisconnected?: (runnerId: string) => Promise<void>;
    fenceHolders?: (runnerId: string, scope: RunnerFenceScope) => Promise<number>;
}

/** Whether a session of the runner is held here or recorded by another process. */
async function sessionHeld(context: RunnerSweepContext, runnerId: string): Promise<boolean> {
    return context.hasSession(runnerId) || Boolean(await context.directory.lookup(runnerId));
}

/**
 * Cancels the fence of a runner a session is held for, writing the session
 * watch first: the watch then stands in for the fence as the recovery
 * obligation, should the session's holder die before it records the watch
 * itself.
 */
async function cancelForHeldSession(context: RunnerSweepContext, runnerId: string): Promise<void> {
    await context.watches.schedule(runnerId, context.now() + RUNNER_SESSION_RECORD_TTL_MS);
    await context.fences.cancel(runnerId);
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
            if (context.hasSession(runnerId)) {
                await cancelForHeldSession(context, runnerId);
                continue;
            }
            // The claim checks, with the fence still pending, that no session is recorded; a reconnect cannot cancel it meanwhile.
            const claim = await context.fences.claim(runnerId, context.now(), RUNNER_FENCE_CLAIM_HOLD_MS);
            if (!claim) {
                if (await sessionHeld(context, runnerId)) await cancelForHeldSession(context, runnerId);
                continue;
            }
            const { token } = claim;
            let count: number;
            try {
                // Only the holders admitted by the claim's time: should this sweep stall past its claim and the runner
                // reconnect meanwhile, the work admitted on the new session is never fenced by it.
                count = await (context.fenceHolders?.(runnerId, { admittedUntil: claim.claimedAt }) ?? Promise.resolve(0));
            } catch (error) {
                await context.fences.release(runnerId, token).catch(() => undefined);
                throw error;
            }
            await context.fences.finish(runnerId, token);
            fenced.push(runnerId);
            logger.warn({ runnerId, fencedHolders: count }, '[runners] Runner stayed disconnected past the lease window; its holders are fenced');
        } catch (error) {
            logger.warn({ runnerId, err: String(error) }, '[runners] Could not fence a disconnected runner; retrying');
        }
    }
    return fenced;
}
