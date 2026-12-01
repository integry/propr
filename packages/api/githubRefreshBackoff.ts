const INITIAL_DELAY_MS = 30_000;
const MAX_DELAY_MS = 5 * 60_000;

export class GitHubRefreshBackoff {
  private readonly failures = new Map<string, {
    count: number;
    retryAt: number;
    cleanup: ReturnType<typeof setTimeout>;
  }>();

  isWaiting(key: string): boolean {
    return Date.now() < (this.failures.get(key)?.retryAt ?? 0);
  }

  recordFailure(key: string): void {
    const count = (this.failures.get(key)?.count ?? 0) + 1;
    const delay = Math.min(MAX_DELAY_MS, INITIAL_DELAY_MS * 2 ** (count - 1));
    this.clear(key);
    // Retain the failure count through the next retry window. Forget idle
    // credentials so expired sessions and replaced grants leave no entries.
    const cleanup = setTimeout(() => this.failures.delete(key), delay + MAX_DELAY_MS);
    cleanup.unref();
    this.failures.set(key, { count, retryAt: Date.now() + delay, cleanup });
  }

  clear(key: string): void {
    const failure = this.failures.get(key);
    if (!failure) return;
    clearTimeout(failure.cleanup);
    this.failures.delete(key);
  }
}
