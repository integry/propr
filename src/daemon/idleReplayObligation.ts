import type { IdleWakeHint } from '@propr/shared';
import {
    connectReplaySince,
    isPendingIdleWake,
    logger,
    needsConnectReplay,
    readIdleWakeHint,
    resolveIdleWakeHintPath,
    writeIdleWakeHint,
    type RoutingWebSocketIntakeService,
} from '@propr/core';

/**
 * The Connect replay obligation (issue #3770). Once an idle drain disconnects
 * Connect intake, the relay caches deliveries for the instance; they are
 * replayed automatically on reconnect. The obligation lives in the wake
 * hint file (`connectReplay: 'pending'` plus its cursor) until Connect sends
 * wake_status. It is written before intake disconnects so a crash mid-drain
 * keeps it.
 */

/**
 * The wake hint file is read and rewritten by the drain and by wake recovery,
 * both in this process: one at a time, so neither replaces what the other
 * just wrote from a stale read.
 */
let hintFileTurn: Promise<unknown> = Promise.resolve();
export function withHintFile<T>(work: () => Promise<T>): Promise<T> {
    const run = hintFileTurn.then(work, work);
    hintFileTurn = run.catch(() => undefined);
    return run;
}

/** How the hint file is read and written (injectable for tests). */
export interface HintIo {
    readHint?: () => Promise<IdleWakeHint | null>;
    writeHint?: (hint: IdleWakeHint) => Promise<void>;
}

export function hintFileIo(file: string): Required<HintIo> {
    return { readHint: () => readIdleWakeHint(file), writeHint: hint => writeIdleWakeHint(hint, file) };
}

/**
 * Rewrite the hint file from what it holds now: `update(current)`, or leave
 * it when that returns null. Recovery runs alongside the idle controller, so
 * a later stop may have replaced the hint recovery started from.
 */
export async function updateHint(io: HintIo, update: (current: IdleWakeHint) => IdleWakeHint | null): Promise<void> {
    await withHintFile(async () => {
        const current = await (io.readHint ?? readIdleWakeHint)();
        const next = current ? update(current) : null;
        if (next) await (io.writeHint ?? writeIdleWakeHint)(next);
    });
}

/**
 * The relay accepted the replay `since` that `accepted` owed: release that
 * obligation only. A record is the same obligation only when it is the same
 * stop and the same disconnection: a drain that disconnects intake while an
 * earlier replay is still owed records its own disconnection on top of it
 * (see {@link recordDrainReplayObligation}), and the earlier acceptance does
 * not cover the deliveries cached since then.
 */
export function recordAcceptedReplay(io: HintIo, accepted: IdleWakeHint, since: string): Promise<void> {
    return updateHint(io, current => (current.shutdownAt === accepted.shutdownAt && current.intakeStoppedAt === accepted.intakeStoppedAt
        ? { ...current, connectReplay: 'accepted', replaySince: undefined }
        // A later stop or drain replaced the hint meanwhile: its own replay (since its intake stopped) is still owed.
        : (current.replaySince === since ? { ...current, replaySince: undefined } : null)),
    );
}

/** Reason of the record a drain writes before it disconnects intake: not a stop (yet). */
export const IDLE_DRAIN_IN_PROGRESS_REASON = 'idle drain in progress';
const IDLE_DRAIN_ABORTED_REASON = 'idle shutdown aborted';

/**
 * A drain disconnects (or disconnected) Connect intake at `intakeStoppedAt`:
 * record that the deliveries cached since then are owed, durably, before the
 * disconnect. The record is its own obligation (`intakeStoppedAt`), carrying
 * a replay already owed as its earlier cursor (`replaySince`); an unconsumed
 * wake keeps its wake fields. Anything else is replaced by a record with
 * `wokeAt` set: it is not an idle stop, so the next start is not counted as a
 * wake. With `aborted`, the record this drain wrote is relabelled aborted.
 * Returns the hint now holding the obligation.
 */
export function recordDrainReplayObligation(intakeStoppedAt: number, io: HintIo = {}, options: { aborted?: boolean } = {}): Promise<IdleWakeHint> {
    return withHintFile(async () => {
        const current = await (io.readHint ?? readIdleWakeHint)().catch(() => null);
        const stoppedIso = new Date(intakeStoppedAt).toISOString();
        const reason = options.aborted ? IDLE_DRAIN_ABORTED_REASON : IDLE_DRAIN_IN_PROGRESS_REASON;
        let next: IdleWakeHint;
        if (current?.connectReplay === 'pending' && current.intakeStoppedAt === stoppedIso) {
            // Already recorded for this disconnection (before it).
            if (current.reason !== IDLE_DRAIN_IN_PROGRESS_REASON || reason === current.reason) return current;
            next = { ...current, reason };
        } else {
            const earlier = needsConnectReplay(current) ? connectReplaySince(current) : null;
            const owed = { connectReplay: 'pending' as const, intakeStoppedAt: stoppedIso, ...(earlier !== null ? { replaySince: earlier } : {}) };
            next = isPendingIdleWake(current)
                ? { ...current, replaySince: undefined, ...owed }
                : {
                    version: 1,
                    shutdownAt: stoppedIso,
                    reason,
                    idleForMs: 0,
                    nextDueAt: null,
                    nextDue: [],
                    wokeAt: new Date().toISOString(),
                    ...owed,
                };
        }
        await (io.writeHint ?? writeIdleWakeHint)(next);
        return next;
    });
}

/** An aborted drain disconnected intake at `intakeStoppedAt`: see {@link recordDrainReplayObligation}. */
export function recordAbortedDrainReplay(intakeStoppedAt: number, io: HintIo = {}): Promise<IdleWakeHint> {
    return recordDrainReplayObligation(intakeStoppedAt, io, { aborted: true });
}

/**
 * Observe the reconnecting relay's wake status before releasing the replay
 * obligation. A stop before the status arrives leaves the obligation pending
 * in the file for the next start.
 */
export async function confirmOwedReplay(
    routing: Pick<RoutingWebSocketIntakeService, 'waitForWakeStatus'>,
    owed: IdleWakeHint,
    io: HintIo = {},
): Promise<boolean> {
    const since = connectReplaySince(owed);
    if (!(await routing.waitForWakeStatus())) {
        logger.warn({ since }, 'Connect closed before confirming automatic replay after the aborted idle drain; it stays pending');
        return false;
    }
    await recordAcceptedReplay(io, owed, since).catch((error: Error) => {
        logger.warn({ error: error.message, file: resolveIdleWakeHintPath() }, 'Could not record replay confirmation in the idle wake hint');
    });
    return true;
}
