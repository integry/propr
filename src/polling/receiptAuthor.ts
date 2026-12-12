import type { logger } from '@propr/core';

type CorrelatedLogger = ReturnType<typeof logger.withCorrelation>;

/**
 * Resolves the authenticated installation identity that authors completion
 * receipts. Returns null when it cannot be verified: previously completed
 * requests must never be reinterpreted as new because identity discovery
 * failed, and nothing is marked consumed, so the next poll retries.
 */
export async function verifyReceiptAuthor(
    resolveReceiptAuthor: () => Promise<string>,
    correlatedLogger: CorrelatedLogger,
    repository: string,
    pullRequestNumber: number
): Promise<string | null> {
    try {
        const botUsername = await resolveReceiptAuthor();
        if (!botUsername) throw new Error('Empty authenticated GitHub App identity');
        return botUsername;
    } catch (error) {
        correlatedLogger.warn({ repository, pullRequestNumber, error: (error as Error).message },
            'Deferring PR comment intake until the authenticated receipt author can be verified');
        return null;
    }
}
