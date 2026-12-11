import { db, installIssueDispatchPublication, logger } from '@propr/core';
import { recoverDurableIssueDispatches } from './durableIssueDispatchWorker.js';
import { sanitizeErrorMessage } from './errorSanitizer.js';

/** Recover dispatch ownership independently of the legacy task reconciliation
 * and its unrelated provider/epic steps. A slow sweep never overlaps itself;
 * generation- and claim-fenced writes protect distributed workers. */
function startDurableIssueDispatchRecovery(
    recover: () => Promise<unknown> = recoverDurableIssueDispatches,
    intervalMs = 60_000,
): () => void {
    let running = false;
    const run = async () => {
        if (running) return;
        running = true;
        try {
            await recover();
        } catch (error) {
            logger.warn({ error: sanitizeErrorMessage(error instanceof Error ? error.message : String(error)) },
                'Issue dispatch recovery will retry on its next pass');
        } finally {
            running = false;
        }
    };
    const timer = setInterval(() => { void run(); }, intervalMs);
    timer.unref();
    void run();
    return () => clearInterval(timer);
}

/** Keep the fast Redis delivery sweep separate from the ownership sweep;
 * neither waits for the other or for the legacy task reconciler. */
export function startDurableIssueDispatchMaintenance(): () => void {
    const stopPublication = installIssueDispatchPublication({ sweepDatabase: db });
    const stopRecovery = startDurableIssueDispatchRecovery();
    return () => { stopPublication(); stopRecovery(); };
}
