import { isDefaultRetryableError, isQuotaExhaustionError, type RetryOptions } from '../../utils/retryHandler.js';
import { IndexingCancelledError } from './indexingCancellation.js';

const SUMMARIZATION_RETRY_BASE_DELAY_MS = process.env.NODE_ENV === 'test' ? 0 : 2000;
const INVALID_RESPONSE = 'SUMMARIZATION_INVALID_RESPONSE';

function shouldRetrySummarization(error: unknown): boolean {
  // Repository names can resemble transient-error messages; a user stop is
  // never a retryable failure, regardless of that name or the model output.
  if (error instanceof IndexingCancelledError) return false;
  if (isDefaultRetryableError(error)) return true;
  return !isQuotaExhaustionError(error) && (error as { code?: string } | null)?.code === INVALID_RESPONSE;
}

export const SUMMARIZATION_RETRY: RetryOptions = {
  maxAttempts: 3,
  baseDelay: SUMMARIZATION_RETRY_BASE_DELAY_MS,
  maxDelay: 15000,
  exponentialBase: 2,
  retryableErrors: [INVALID_RESPONSE],
  shouldRetry: shouldRetrySummarization,
};

// Give the fallback model just one attempt, not a series of its own retries.
export const SUMMARIZATION_FALLBACK_RETRY: RetryOptions = { ...SUMMARIZATION_RETRY, maxAttempts: 1 };
