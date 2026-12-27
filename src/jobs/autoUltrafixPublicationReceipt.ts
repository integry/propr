import type { AutoUltrafixOpenReceipt } from '@propr/core';

/** Only called with the authenticated creation response or a private durable
 * publication checkpoint matched to the same PR, marker and original commit.
 * No receipt is constructed from a branch search or generic "created" flag. */
export async function autoUltrafixPublicationReceipt(pull: unknown, expected: {
    repository: string; head: string | undefined; headRef: string; baseRef: string; publicationId: string | undefined;
}): Promise<AutoUltrafixOpenReceipt | undefined> {
    if (!expected.head || !expected.publicationId || !pull || typeof pull !== 'object' || !('id' in pull)) return;
    const { autoUltrafixOpenIdentity } = await import('@propr/core');
    const identity = autoUltrafixOpenIdentity(pull as Parameters<typeof autoUltrafixOpenIdentity>[0]);
    if (!identity || identity.repository.toLowerCase() !== expected.repository.toLowerCase() || identity.head !== expected.head
        || identity.headRef !== expected.headRef || identity.baseRef !== expected.baseRef) return;
    return { ...identity, source: 'publication', publicationId: expected.publicationId };
}
