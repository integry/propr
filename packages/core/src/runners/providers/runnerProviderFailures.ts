/**
 * Consecutive failed provider calls of each plugin: a plugin whose calls keep
 * failing makes its runners unavailable to placement until a call succeeds or
 * the cooldown runs out.
 */
import type { PluginHandlerRun } from '@propr/shared';
import { PROVIDER_FAILING_AFTER, PROVIDER_FAILING_COOLDOWN_MS } from './runnerProviderTypes.js';

export const clipError = (text: string | null | undefined) => (text ? text.slice(0, 1000) : null);

/** Provider settings as a canonical string: the same settings in another key order compare equal. */
export function providerSettingsKey(settings: unknown): string {
    if (!settings || typeof settings !== 'object' || Array.isArray(settings)) return JSON.stringify(settings ?? null);
    return JSON.stringify(Object.entries(settings as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

/** Whether two provider settings objects hold the same values. */
export const sameProviderSettings = (a: unknown, b: unknown): boolean => providerSettingsKey(a) === providerSettingsKey(b);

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

/**
 * Runners whose last machine could not be provisioned (a refusal, or every retry failed), until when, and with
 * which settings. Without this a waiting run reserved a new machine as soon as the failed one was destroyed, and an
 * unavailable server type was tried again every minute or two for as long as runs waited.
 */
export class ProvisionBlocks {
    private readonly blocks = new Map<string, { until: number; reason: string; settings: string }>();

    constructor(private readonly now: () => number) {}

    /** No new machine for `runner` until the cooldown passes or its settings change. Returns the unavailability reason. */
    block(runner: string, error: string, settings: unknown): string {
        const reason = clipError(error) ?? 'provision failed';
        this.blocks.set(runner, { until: this.now() + PROVIDER_FAILING_COOLDOWN_MS, reason, settings: providerSettingsKey(settings) });
        return `its last machine could not be provisioned (${reason})`;
    }

    clear(runner: string): void {
        this.blocks.delete(runner);
    }

    /** Why `runner` takes no runs after a failed provisioning, or null (cooldown over, settings changed, never failed). */
    reason(runner: string, settings: unknown): string | null {
        const block = this.blocks.get(runner);
        if (!block) return null;
        if (this.now() >= block.until || block.settings !== providerSettingsKey(settings)) {
            this.blocks.delete(runner);
            return null;
        }
        return `its last machine could not be provisioned (${block.reason}); it is tried again after ${new Date(block.until).toISOString()} or once its settings change`;
    }
}
