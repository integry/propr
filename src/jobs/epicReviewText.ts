/**
 * Small helpers shared by the epic review prompt sections (plan objective,
 * seams and carried findings).
 */

import { cappedText } from '@propr/shared';

/** The text with whitespace collapsed to single spaces, cut to `max` characters plus `…` when longer. */
export function collapseAndTruncate(text: string, max: number): string {
    const collapsed = text.replace(/\s+/g, ' ').trim();
    return collapsed.length <= max ? collapsed : `${cappedText(collapsed, max).trimEnd()}…`;
}

/** `fn` over every item, with at most `limit` calls in flight; results keep the items' order. */
export async function mapWithConcurrency<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
    const results: R[] = new Array(items.length);
    let next = 0;
    const worker = async (): Promise<void> => {
        while (next < items.length) {
            const index = next++;
            results[index] = await fn(items[index]);
        }
    };
    await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, worker));
    return results;
}
