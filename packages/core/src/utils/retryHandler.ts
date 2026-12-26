import { GitHubRateLimitError } from '../auth/githubRateLimit.js';
import logger from './logger.js';
import { SyntheticPoolExhaustedError, syntheticUsageLimitRetry, syntheticPoolHasQuotaRefusal, isSyntheticPoolFailureMessage } from '../services/syntheticRoutingTypes.js';

export interface RetryConfig {
    maxAttempts: number;
    baseDelay: number;
    maxDelay: number;
    exponentialBase: number;
    jitter: boolean;
    retryableErrors: string[];
}

export interface RetryOptions extends Partial<RetryConfig> {
    correlationId?: string;
    shouldRetry?: (error: unknown) => boolean;
}

/**
 * Default retry configuration
 */
const DEFAULT_RETRY_CONFIG: RetryConfig = {
    maxAttempts: 3,
    baseDelay: 1000,
    maxDelay: 30000,
    exponentialBase: 2,
    jitter: true,
    retryableErrors: [
        'ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'ENOTFOUND',
        'NETWORK_ERROR', 'API_RATE_LIMIT', 'TEMPORARY_FAILURE'
    ]
};

interface ErrorLike {
    code?: string;
    status?: number;
    message?: string;
}

const QUOTA_EXHAUSTION_PATTERNS = [
    /usage limit/i,
    /out of quota/i,
    /insufficient quota/i,
    /credit balance/i,
    /credit limit/i,
    /billing.*quota/i,
    /billing hard limit/i,
    /monthly budget/i,
    /budget exceeded/i,
    /organization usage limit/i,
    /spending.*limit/i
];

const QUOTA_EXCEEDED_PATTERN = /quota exceeded/i;

const TRANSIENT_RATE_LIMIT_PATTERNS = [
    /per[- ]?(minute|second|hour)/i,
    /\b(rpm|tpm|qps)\b/i,
    /tokens? per minute/i,
    /requests? per minute/i
];

export function isQuotaExhaustionError(error: Error | unknown): boolean {
    if (error instanceof SyntheticPoolExhaustedError) return !!syntheticUsageLimitRetry(error);
    const errorText = collectErrorText(error);
    return errorText.some(isQuotaExhaustionText);
}

function isQuotaExhaustionText(text: string): boolean {
    if (isSyntheticPoolFailureMessage(text)) return false;
    if (QUOTA_EXHAUSTION_PATTERNS.some(pattern => pattern.test(text))) {
        return true;
    }
    if (!QUOTA_EXCEEDED_PATTERN.test(text)) {
        return false;
    }
    return !TRANSIENT_RATE_LIMIT_PATTERNS.some(pattern => pattern.test(text));
}

function collectErrorText(error: unknown): string[] {
    const values: string[] = [];
    const seen = new Set<unknown>();
    const maxDepth = 10;
    const maxValues = 80;

    function visit(value: unknown, depth = 0): void {
        if (value === null || value === undefined || seen.has(value)) return;
        if (typeof value === 'string') {
            values.push(value);
            return;
        }
        if (typeof value !== 'object' || depth > maxDepth || values.length >= maxValues) return;
        seen.add(value);
        if (value instanceof SyntheticPoolExhaustedError) {
            if (syntheticUsageLimitRetry(value)) values.push('usage limit');
            return; // Individual diagnostic strings never classify the aggregate.
        }
        if ((value as { name?: unknown }).name === 'SyntheticPoolExhaustedError' || isSyntheticPoolFailureMessage((value as ErrorLike).message)) return;

        const record = value as ErrorLike & Record<string, unknown>;
        if (typeof record.message === 'string') values.push(record.message);
        const stringified = safeToString(record);
        if (stringified && stringified !== '[object Object]') values.push(stringified);

        if (Array.isArray(value)) {
            for (const item of value) visit(item, depth + 1);
            return;
        }

        for (const nested of Object.values(record)) {
            visit(nested, depth + 1);
            if (values.length >= maxValues) break;
        }
    }

    visit(error);
    return values;
}

// A custom toString on an arbitrary error payload can throw or be expensive;
// never let traversal of an error blow up the retry classification.
function safeToString(record: Record<string, unknown>): string {
    if (typeof record.toString !== 'function') return '';
    try {
        return record.toString();
    } catch {
        return '';
    }
}

/**
 * Calculates delay for exponential backoff with optional jitter
 * @param attempt - Current attempt number (0-based)
 * @param config - Retry configuration
 * @returns Delay in milliseconds
 */
export function calculateDelay(
    attempt: number,
    config: RetryConfig | Pick<RetryConfig, 'baseDelay' | 'maxDelay' | 'exponentialBase' | 'jitter'>
): number {
    const exponentialDelay = config.baseDelay * Math.pow(config.exponentialBase, attempt);
    let delay = Math.min(exponentialDelay, config.maxDelay);

    if (config.jitter) {
        const jitterAmount = delay * 0.25;
        delay += (Math.random() - 0.5) * 2 * jitterAmount;
    }

    return Math.max(delay, 0);
}

/**
 * Determines if an error is retryable
 * @param error - The error to check
 * @param config - Retry configuration
 * @returns Whether the error is retryable
 */
export function isRetryableError(error: Error | unknown, config: RetryConfig): boolean {
    const err = (error ?? {}) as ErrorLike;

    // Mixed quota/auth failures must not loop through ordinary withRetry
    // merely because one member said retry. Preserve ordinary transient
    // retry classification for pools with no observed quota refusal.
    if (error instanceof GitHubRateLimitError || syntheticPoolHasQuotaRefusal(error) || isQuotaExhaustionError(error)) {
        return false;
    }

    if (err.code && config.retryableErrors.includes(err.code)) {
        return true;
    }

    // Check status codes - but don't short-circuit, also check message patterns below
    if (err.status) {
        const retryableStatuses = [429, 500, 502, 503, 504, 529];
        if (retryableStatuses.includes(err.status)) {
            return true;
        }
    }

    const retryablePatterns = [
        /rate limit/i,
        /timeout/i,
        /network/i,
        /connection/i,
        /temporary/i,
        /try again/i,
        /authentication failed/i,
        /invalid username or token/i,
        /credentials/i,
        /server.*unavailable/i,
        /no server.*available/i,
        /service unavailable/i,
        /bad gateway/i,
        /overloaded/i,
        /could not resolve to a node/i, // GitHub API propagation delay
        /unprocessable.*node/i
    ];

    const errorMessage = err.message ?? '';
    const errorString = error?.toString() ?? '';

    return retryablePatterns.some(pattern =>
        pattern.test(errorMessage) || pattern.test(errorString)
    );
}

/**
 * Whether `withRetry` with its default configuration would retry this error.
 */
export function isDefaultRetryableError(error: Error | unknown): boolean {
    return isRetryableError(error, DEFAULT_RETRY_CONFIG);
}

/**
 * Executes a function with exponential backoff retry logic
 * @param fn - The async function to retry
 * @param options - Retry configuration options
 * @param context - Context for logging (operation name)
 * @returns Result of the function
 */
export async function withRetry<T>(
    fn: () => Promise<T>,
    options: RetryOptions = {},
    context: string = 'operation'
): Promise<T> {
    const config: RetryConfig = {
        ...DEFAULT_RETRY_CONFIG,
        ...options,
        retryableErrors: [
            ...DEFAULT_RETRY_CONFIG.retryableErrors,
            ...(options.retryableErrors ?? [])
        ]
    };
    const correlationId = options.correlationId ?? 'unknown';

    let lastError: Error | unknown;

    for (let attempt = 0; attempt < config.maxAttempts; attempt++) {
        try {
            logger.debug({
                correlationId,
                context,
                attempt: attempt + 1,
                maxAttempts: config.maxAttempts
            }, `Attempting ${context}`);

            const result = await fn();

            if (attempt > 0) {
                logger.info({
                    correlationId,
                    context,
                    attempt: attempt + 1,
                    totalAttempts: attempt + 1
                }, `${context} succeeded after retry`);
            }

            return result;

        } catch (error) {
            if (error instanceof GitHubRateLimitError) {
                logger.debug({ correlationId, context, retryAt: error.retryAt }, 'GitHub request deferred by the installation budget');
                throw error;
            }
            lastError = error;
            const err = error as ErrorLike;

            logger.warn({
                correlationId,
                context,
                attempt: attempt + 1,
                maxAttempts: config.maxAttempts,
                error: {
                    message: err.message,
                    code: err.code,
                    status: err.status
                }
            }, `${context} failed on attempt ${attempt + 1}`);

            if (attempt === config.maxAttempts - 1) {
                logger.error({
                    correlationId,
                    context,
                    totalAttempts: config.maxAttempts,
                    finalError: {
                        message: err.message,
                        code: err.code,
                        status: err.status,
                        stack: (error as Error).stack
                    }
                }, `${context} failed after all retry attempts`);
                break;
            }

            if (!(options.shouldRetry?.(error) ?? isRetryableError(error, config))) {
                logger.error({
                    correlationId,
                    context,
                    attempt: attempt + 1,
                    error: {
                        message: err.message,
                        code: err.code,
                        status: err.status
                    }
                }, `${context} failed with non-retryable error`);
                break;
            }

            const delay = calculateDelay(attempt, config);

            logger.info({
                correlationId,
                context,
                attempt: attempt + 1,
                nextAttemptIn: delay,
                retryReason: 'retryable_error'
            }, `Retrying ${context} in ${delay}ms`);

            await sleep(delay);
        }
    }

    throw lastError;
}

/**
 * Sleep for the specified number of milliseconds
 * @param ms - Milliseconds to sleep
 * @returns Promise that resolves after the delay
 */
function sleep(ms: number): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * Creates a retry wrapper with predefined configuration for specific operations
 * @param config - Default retry configuration
 * @returns Retry wrapper function
 */
export function createRetryWrapper(config: Partial<RetryConfig> = {}): <T>(
    fn: () => Promise<T>,
    context?: string,
    options?: RetryOptions
) => Promise<T> {
    const mergedConfig = { ...DEFAULT_RETRY_CONFIG, ...config };

    return function retryWrapper<T>(
        fn: () => Promise<T>,
        context: string = 'operation',
        options: RetryOptions = {}
    ): Promise<T> {
        const finalConfig = { ...mergedConfig, ...options };
        return withRetry(fn, finalConfig, context);
    };
}

/**
 * Predefined retry configurations for common operations
 */
export const retryConfigs: Record<string, Partial<RetryConfig>> = {
    // GitHub API operations
    githubApi: {
        maxAttempts: 3,
        baseDelay: 2000,
        maxDelay: 30000,
        exponentialBase: 2,
        retryableErrors: ['ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'ENOTFOUND']
    },

    // Git operations
    git: {
        maxAttempts: 2,
        baseDelay: 1000,
        maxDelay: 10000,
        exponentialBase: 2,
        retryableErrors: ['ECONNRESET', 'ETIMEDOUT', 'NETWORK_ERROR']
    },

    // Git push operations (with authentication retry)
    gitPush: {
        maxAttempts: 3,
        baseDelay: 2000,
        maxDelay: 15000,
        exponentialBase: 2,
        retryableErrors: ['ECONNRESET', 'ETIMEDOUT', 'NETWORK_ERROR', 'EAUTH', 'ENOTFOUND']
    },

    // Claude Code execution
    claude: {
        maxAttempts: 2,
        baseDelay: 5000,
        maxDelay: 60000,
        exponentialBase: 2,
        retryableErrors: ['TIMEOUT', 'DOCKER_ERROR', 'NETWORK_ERROR']
    },

    // Database/Redis operations
    redis: {
        maxAttempts: 5,
        baseDelay: 500,
        maxDelay: 5000,
        exponentialBase: 2,
        retryableErrors: ['ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT']
    }
};

export default withRetry;
