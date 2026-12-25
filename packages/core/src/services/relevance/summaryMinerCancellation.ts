import * as lifecycle from './indexingCancellation.js';

/** Stop the current indexing phase at an asynchronous work boundary. */
export async function throwIfIndexingCancelled(repository: string, branch = 'HEAD'): Promise<void> {
  if (await lifecycle.isIndexingCancelled(repository, branch)) throw new lifecycle.IndexingCancelledError(repository);
}

/** Cancellation is control flow, not a failed request to retry or fall back. */
export async function rethrowIndexingCancellation(error: unknown, checkCancelled?: () => Promise<void>): Promise<void> {
  if (error instanceof lifecycle.IndexingCancelledError) throw error;
  await checkCancelled?.();
}

/** A stop arriving during an awaited model call must win over its response. */
export async function withIndexingCancellation<T>(checkCancelled: (() => Promise<void>) | undefined, call: () => Promise<T>): Promise<T> {
  await checkCancelled?.();
  try { return await call(); } finally { await checkCancelled?.(); }
}
