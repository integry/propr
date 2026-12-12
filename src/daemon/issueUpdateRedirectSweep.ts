import type { Redis } from 'ioredis';
import { logger, readAgentIntakeSkipBlocker, settleIssueUpdateRedirects } from '@propr/core';

export const ISSUE_UPDATE_REDIRECT_INTERVAL_MS = 2 * 60_000;

/**
 * Retries issue-update redirections to an opened PR whose notice could not be
 * posted. The accepting worker has finished by then, so only this sweep still
 * owes the redirection; each obligation is released after it settles.
 */
export function scheduleIssueUpdateRedirectSweep(
    redisClient: Redis,
    intervalMs: number = ISSUE_UPDATE_REDIRECT_INTERVAL_MS,
    settle: typeof settleIssueUpdateRedirects = settleIssueUpdateRedirects,
): () => Promise<void> {
    let running: Promise<void> | null = null;
    const sweep = (): void => {
        if (running) return;
        running = (async () => {
            try {
                const settled = await settle(redisClient, {
                    canRoute: async () => !await readAgentIntakeSkipBlocker(redisClient),
                    onError: (field, error) => logger.warn({ field, error: error.message }, 'Could not redirect an issue update; retrying next pass'),
                });
                if (settled) logger.info({ settled }, 'Redirected retained issue updates to their pull requests');
            } catch (error) {
                logger.warn({ error: (error as Error).message }, 'Issue update redirect sweep failed');
            }
        })().finally(() => { running = null; });
    };
    const interval = setInterval(sweep, intervalMs);
    interval.unref?.();
    return async () => {
        clearInterval(interval);
        await running;
    };
}
