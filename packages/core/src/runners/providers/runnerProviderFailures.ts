/**
 * Consecutive failed provider calls of each plugin: a plugin whose calls keep
 * failing makes its runners unavailable to placement until a call succeeds or
 * the cooldown runs out.
 */
import type { PluginHandlerRun } from '@propr/shared';
import { PROVIDER_FAILING_AFTER, PROVIDER_FAILING_COOLDOWN_MS } from './runnerProviderTypes.js';

export const clipError = (text: string | null | undefined) => (text ? text.slice(0, 1000) : null);

export class ProviderCallFailures {
    /** Consecutive failed provider calls of each plugin, and when they started failing. */
    private readonly failures = new Map<string, { count: number; since: number; lastError: string }>();

    constructor(private readonly now: () => number) {}

    /** Record the outcome of one provider call of `plugin`. */
    note(plugin: string, run: PluginHandlerRun): void {
        if (run.outcome === 'succeeded') { this.failures.delete(plugin); return; }
        const current = this.failures.get(plugin);
        const count = (current?.count ?? 0) + 1;
        // A cooldown that ran out starts a fresh window: one more failure makes it unavailable again.
        const since = current && this.now() - current.since < PROVIDER_FAILING_COOLDOWN_MS ? current.since : this.now();
        this.failures.set(plugin, { count, since, lastError: clipError(run.error) ?? 'failed' });
    }

    /** Why `plugin`'s runners are unavailable because its calls keep failing, or null. */
    failingReason(plugin: string): string | null {
        const failing = this.failures.get(plugin);
        if (!failing || failing.count < PROVIDER_FAILING_AFTER || this.now() - failing.since >= PROVIDER_FAILING_COOLDOWN_MS) return null;
        return `its provider calls are failing (${failing.lastError})`;
    }
}
