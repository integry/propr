interface AdmissionRecoverySweep {
    expired: readonly string[];
    recovering(): void;
    removeOn(runner: string, handle: string): Promise<boolean>;
    release(owner: string): Promise<unknown>;
    recoveryDisposition(owner: string): Promise<unknown>;
}

/** Applies a bounded set of ledger recovery replies; returns whether isolated work was deferred. */
export async function recoverAgentExecutions({
    expired, recovering, removeOn, release, recoveryDisposition,
}: AdmissionRecoverySweep): Promise<boolean> {
    const isolatedPending = expired[0] === 'isolated';
    const start = isolatedPending ? 1 : 0;
    if (expired.length > start) recovering();
    for (let i = start; i < expired.length; i += 3) {
        let removed: boolean;
        try { removed = await removeOn(expired[i + 2], expired[i + 1]); }
        catch (error) {
            // A failed probe never releases capacity. Only isolation in the
            // current ledger generation permits other runners to proceed.
            const disposition = await recoveryDisposition(expired[i]);
            if (disposition !== 1 && disposition !== 2) throw error;
            continue;
        }
        if (removed) await release(expired[i]);
    }
    return isolatedPending;
}
