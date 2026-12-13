import type { DispatchOwnership } from '@propr/core';

type TerminalResult = { state: 'completed' | 'failed' | 'refused' | 'withdrawal_interrupted'; reason: string };
type Finish = (owner: DispatchOwnership, state: TerminalResult['state'], reason: string) => Promise<boolean>;
type WriteTerminal = (state: TerminalResult['state'], reason: string) => Promise<boolean>;

/** Positive evidence from this executor only, never inferred from absence.
 * Replaying its final SQLite write is safe after the admitted callback has
 * exited with no remaining external operations. A different executor,
 * worker thread, module instance, or restarted process cannot see receipts.
 */
export function createIssueDispatchTerminalReceipts(capacity = 256) {
    const receipts = new Map<string, { owner: DispatchOwnership; result: TerminalResult }>();

    async function run<T>(owner: DispatchOwnership, finish: Finish, execute: (write: WriteTerminal) => Promise<T>): Promise<T> {
        let failedWrite: TerminalResult | undefined;
        try {
            return await execute(async (state, reason) => {
                // A stale CAS result itself needs no replay. Only a thrown
                // SQLite write (including a possibly lost ACK) needs one.
                failedWrite = undefined;
                try { return await finish(owner, state, reason); }
                catch (error) { failedWrite = { state, reason }; throw error; }
            });
        } finally {
            if (failedWrite) {
                receipts.set(owner.token, { owner: { ...owner, identity: { ...owner.identity } }, result: failedWrite });
                // Losing a receipt cannot unlock anything: normal restart
                // proof or operator attestation remains necessary.
                if (receipts.size > capacity) {
                    const oldest = receipts.keys().next().value;
                    if (oldest !== undefined) receipts.delete(oldest);
                }
            }
        }
    }

    async function replay(owner: DispatchOwnership, finish: Finish): Promise<'missing' | 'settled' | 'stale'> {
        const receipt = receipts.get(owner.token);
        if (!receipt || receipt.owner.jobId !== owner.jobId || receipt.owner.identity.dispatch_id !== owner.identity.dispatch_id
            || receipt.owner.identity.generation !== owner.identity.generation || receipt.owner.identity.issue !== owner.identity.issue) return 'missing';
        const updated = await finish(owner, receipt.result.state, receipt.result.reason);
        receipts.delete(owner.token);
        return updated ? 'settled' : 'stale';
    }
    // Once the worker has drained, retry any terminal decisions whose
    // callbacks exited after the last sweep. This is not a blanket receipt
    // for that PID: unknown runtimes or callbacks still running have no entry.
    async function drain(finish: Finish, failed: (owner: DispatchOwnership, error: unknown) => void): Promise<void> {
        for (const { owner } of [...receipts.values()]) {
            try { await replay(owner, finish); }
            catch (error) { failed(owner, error); }
        }
    }
    return { run, replay, drain };
}
