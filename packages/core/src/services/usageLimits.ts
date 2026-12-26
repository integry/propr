// Lightweight job-error classification: no queue, database, or agent startup.
export { usageLimitRetry, syntheticUsageLimitRetry, syntheticPoolHasQuotaRefusal, isSyntheticPoolFailureMessage, usageLimitProviderLabel, type UsageLimitRetry } from './syntheticRoutingTypes.js';
