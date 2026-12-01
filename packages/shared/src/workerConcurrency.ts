/** Accept only positive safe integers, including numeric configuration strings. */
function positiveInteger(value: unknown): number | undefined {
    const parsed = typeof value === 'string' && value.trim() ? Number(value) : value;
    return typeof parsed === 'number' && Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
}

/**
 * CONFIG_REPO opts self-hosted instances into the persisted override. Else the environment
 * is authoritative, including Hosted Fleet entitlements. The result is a per-process limit.
 */
export function resolveWorkerConcurrency(
    setting?: unknown,
    env: { CONFIG_REPO?: string; WORKER_CONCURRENCY?: string } = process.env,
): number {
    return (env.CONFIG_REPO ? positiveInteger(setting) : undefined)
        ?? positiveInteger(env.WORKER_CONCURRENCY)
        ?? 5;
}
