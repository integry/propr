import logger from '../utils/logger.js';

/** One admitted physical execution on a runner: a holder in the ledger until `finish()`. */
export interface AgentExecutionHold {
    readonly token: string;
    readonly runner: string;
    /** Aborted when the holder is lost (lease loss, Redis loss) or cancelled; the execution must stop. */
    readonly signal: AbortSignal;
    /** The execution handle once attached. */
    readonly handle: string | undefined;
    /**
     * Admitted as a nested execution charged under its parent's slot on the same runner: the runner
     * limit was not applied to it, so provider resources it creates (a Fly Machine) must take their
     * own capacity rather than count as covered by this holder.
     */
    readonly runnerShared: boolean;
    /** Records the execution handle; must resolve before the execution can start. Rejects when the holder was lost. */
    attach(handle: string): Promise<void>;
    /**
     * Confirms, in one atomic ledger step, that this owner still holds a live holder (not
     * recovered, not expired) and renews its lease. Call it immediately before a reserved
     * resource begins executing: a recovery that saw no execution and released the holder
     * makes it reject, so a late start never runs uncharged. Rejects when the holder was lost.
     */
    confirmHeld(): Promise<void>;
    /**
     * Fences and releases the holder; idempotent. Only a caller that received
     * positive confirmation of removal may pass true for a caller-owned run. The optional
     * observer runs only on positive ledger evidence that this holder was released.
     */
    finish(removalConfirmed?: boolean, onReleased?: () => void): Promise<void>;
    /**
     * Stops renewing without releasing anything, for an owner that cannot confirm its execution
     * gone: the lease expires and recovery removes the execution through its runner before the
     * capacity is reused. Idempotent; a no-op after `finish()`.
     */
    abandon(): void;
}

/** Diagnostics must never interfere with admission release or recovery. */
export function observeHolderRelease(runner: string, onReleased?: () => void): void {
    try { onReleased?.(); } catch { logger.warn({ runner }, 'Admission release observer failed'); }
}

/** A placed holder handed to one launch: the first `take()` returns it, later ones nothing. */
export interface PlacedAgentAdmission { take(): AgentExecutionHold | undefined }
export function placedAgentAdmission(hold: AgentExecutionHold): PlacedAgentAdmission {
    let taken = false;
    return { take: () => { if (taken) return undefined; taken = true; return hold; } };
}
