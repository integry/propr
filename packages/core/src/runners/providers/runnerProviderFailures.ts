/**
 * Consecutive failed provider calls of each plugin: a plugin whose calls keep
 * failing makes its runners unavailable to placement until a call succeeds or
 * the cooldown runs out.
 */
import type { PluginHandlerRun } from '@propr/shared';
import { PROVIDER_FAILING_AFTER, PROVIDER_FAILING_COOLDOWN_MS, PROVISION_MAX_ATTEMPTS } from './runnerProviderTypes.js';

export const clipError = (text: string | null | undefined) => (text ? text.slice(0, 1000) : null);

export class ProviderCallFailures {
    /** Consecutive failed provider calls of each plugin, and when they started failing. */
    private readonly failures = new Map<string, { count: number; since: number; last: number; lastError: string }>();

    constructor(private readonly now: () => number) {}

    /** Record the outcome of one provider call of `plugin`. */
    note(plugin: string, run: PluginHandlerRun): void {
        if (run.outcome === 'succeeded') { this.failures.delete(plugin); return; }
        const current = this.failures.get(plugin);
        const count = (current?.count ?? 0) + 1;
        // A cooldown that ran out starts a fresh window: one more failure makes it unavailable again.
        const since = current && this.now() - current.since < PROVIDER_FAILING_COOLDOWN_MS ? current.since : this.now();
        this.failures.set(plugin, { count, since, last: this.now(), lastError: clipError(run.error) ?? 'failed' });
    }

    /**
     * The plugin was changed at `at` (a token replaced): failures that all came before no longer say anything
     * about it. A failure after the change, with the new token, keeps the window.
     */
    forgetBefore(plugin: string, at: number): void {
        const failing = this.failures.get(plugin);
        if (failing && failing.last < at) this.failures.delete(plugin);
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
    private readonly blocks = new Map<string, { at: number; until: number; reason: string; settings: string }>();
    /** Consecutive machines of each runner that stopped before their runner joined (see `bootFailed`). */
    private readonly bootFailures = new Map<string, number>();

    constructor(private readonly now: () => number) {}

    /** No new machine for `runner` until the cooldown passes or its settings change. Returns the unavailability reason. */
    block(runner: string, error: string, settings: unknown): string {
        const reason = clipError(error) ?? 'provision failed';
        this.blocks.set(runner, { at: this.now(), until: this.now() + PROVIDER_FAILING_COOLDOWN_MS, reason, settings: JSON.stringify(settings) });
        return `its last machine could not be provisioned (${reason})`;
    }

    clear(runner: string): void {
        this.blocks.delete(runner);
    }

    /** Its plugin was changed at `at` (a token replaced): a block from before ends, so the next run tries again. */
    forgetBefore(runner: string, at: number): void {
        const block = this.blocks.get(runner);
        if (block && block.at < at) this.blocks.delete(runner);
    }

    /**
     * A machine stopped before its runner joined (an image whose entrypoint exits, a crash at boot). Each one used to
     * be replaced at once for as long as a run waited, so a broken image started a billable machine every minute
     * without end. After PROVISION_MAX_ATTEMPTS in a row the runner is blocked like a failed provisioning: the runs
     * waiting on it fail (or move down their agent's runner list) with the reason, until the cooldown ends or its
     * settings change. Returns the count, and the unavailability reason once the runner is blocked.
     */
    bootFailed(runner: string, detail: string, settings: unknown): { count: number; blocked: string | null } {
        const count = (this.bootFailures.get(runner) ?? 0) + 1;
        if (count < PROVISION_MAX_ATTEMPTS) { this.bootFailures.set(runner, count); return { count, blocked: null }; }
        this.bootFailures.delete(runner);
        return { count, blocked: this.block(runner, `${count} machines in a row stopped before their runner joined; the last: ${detail}`, settings) };
    }

    /** A machine of `runner` joined: its count of machines that stopped before joining starts over. */
    joined(runner: string): void {
        this.bootFailures.delete(runner);
    }

    /** Why `runner` takes no runs after a failed provisioning, or null (cooldown over, settings changed, never failed). */
    reason(runner: string, settings: unknown): string | null {
        const block = this.blocks.get(runner);
        if (!block) return null;
        if (this.now() >= block.until || block.settings !== JSON.stringify(settings)) {
            this.blocks.delete(runner);
            return null;
        }
        return `its last machine could not be provisioned (${block.reason}); it is tried again after ${new Date(block.until).toISOString()} or once its settings change`;
    }
}
