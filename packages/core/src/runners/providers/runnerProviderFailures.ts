import type { PluginCredentialBinding } from '../../plugins/pluginCredentialGeneration.js';
/**
 * Consecutive failed provider calls of each plugin: a plugin whose calls keep
 * failing makes its runners unavailable to placement until a call succeeds or
 * the cooldown runs out.
 */
import { PROVIDER_INSTANCE_URL_ENV, type PluginHandlerInput, type PluginHandlerRun } from '@propr/shared';
import { PROVIDER_FAILING_AFTER, PROVIDER_FAILING_COOLDOWN_MS, PROVISION_MAX_ATTEMPTS, type ProviderRunnerAvailability, type RunnerProviderCall, type RunnerProviderControllerDeps, type ProviderRunnerTarget } from './runnerProviderTypes.js';

export const clipError = (text: string | null | undefined) => (text ? text.slice(0, 1000) : null);

/** Provider settings as a canonical string: the same settings in another key order compare equal. */
export function providerSettingsKey(settings: unknown): string {
    if (!settings || typeof settings !== 'object' || Array.isArray(settings)) return JSON.stringify(settings ?? null);
    return JSON.stringify(Object.entries(settings as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

/** Whether two provider settings objects hold the same values. */
export const sameProviderSettings = (a: unknown, b: unknown): boolean => providerSettingsKey(a) === providerSettingsKey(b);

const bindingKey = ({ connection, generation }: PluginCredentialBinding) => JSON.stringify([connection, generation]);

export class ProviderCallFailures {
    /** One ordinary bucket, plus active credential versions for declared connections. Rotation only discards matching credential failures. */
    private readonly failures = new Map<string, Map<string, { count: number; since: number; last: number; lastError: string; binding?: PluginCredentialBinding }>>();

    constructor(private readonly now: () => number) {}

    note(plugin: string, run: PluginHandlerRun, binding?: PluginCredentialBinding, accepted: readonly PluginCredentialBinding[] = []): void {
        const buckets = this.failures.get(plugin) ?? new Map();
        if (run.outcome === 'succeeded') {
            buckets.delete('');
            for (const use of accepted) buckets.delete(bindingKey(use));
        } else {
            const key = binding ? bindingKey(binding) : '';
            const current = buckets.get(key);
            const now = this.now();
            const continuation = current && now - current.since < PROVIDER_FAILING_COOLDOWN_MS;
            buckets.set(key, { count: continuation ? current.count + 1 : 1, since: continuation ? current.since : now, last: now, lastError: clipError(run.error) ?? 'failed', binding });
        }
        if (buckets.size) this.failures.set(plugin, buckets);
        else this.failures.delete(plugin);
    }

    /** Keep unrelated errors and check again when deleting so an awaited lookup cannot delete a newer entry. */
    async failingReason(plugin: string, stale: (binding: PluginCredentialBinding) => Promise<boolean>): Promise<string | null> {
        const buckets = this.failures.get(plugin);
        if (!buckets) return null;
        for (const [key, record] of buckets) {
            if ((this.now() - record.since >= PROVIDER_FAILING_COOLDOWN_MS || (record.binding && await stale(record.binding))) && buckets.get(key) === record) buckets.delete(key);
        }
        const active = [...buckets.values()];
        if (active.reduce((count, row) => count + row.count, 0) < PROVIDER_FAILING_AFTER) return null;
        const latest = active.reduce((a, b) => a.last <= b.last ? b : a);
        return `its provider calls are failing (${latest.lastError})`;
    }
}

/**
 * Runners whose last machine could not be provisioned (a refusal, or every retry failed), until when, and with
 * which settings. Without this a waiting run reserved a new machine as soon as the failed one was destroyed, and an
 * unavailable server type was tried again every minute or two for as long as runs waited.
 */
export class ProvisionBlocks {
    private readonly blocks = new Map<string, { until: number; reason: string; settings: string; binding?: PluginCredentialBinding }>();
    /** Consecutive machines of each runner that stopped before their runner joined (see `bootFailed`). */
    private readonly bootFailures = new Map<string, number>();

    constructor(private readonly now: () => number) {}

    /** No new machine for `runner` until the cooldown passes or its settings change. Returns the unavailability reason. */
    block(runner: string, error: string, settings: unknown, binding?: PluginCredentialBinding): string {
        const reason = clipError(error) ?? 'provision failed';
        this.blocks.set(runner, { until: this.now() + PROVIDER_FAILING_COOLDOWN_MS, reason, settings: providerSettingsKey(settings), binding });
        return `its last machine could not be provisioned (${reason})`;
    }

    clear(runner: string): void {
        this.blocks.delete(runner);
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
        return { count, blocked: this.block(runner, `${count} machines in a row did not get their runner joined; the last: ${detail}`, settings) };
    }

    /** A machine of `runner` joined: its count of machines that stopped before joining starts over. */
    joined(runner: string): void {
        this.bootFailures.delete(runner);
    }

    /** Why `runner` takes no runs after a failed provisioning, or null (cooldown over, settings changed, never failed). */
    async reason(runner: string, settings: unknown, stale: (binding: PluginCredentialBinding) => Promise<boolean>): Promise<string | null> {
        const block = this.blocks.get(runner);
        if (!block) return null;
        if (this.now() >= block.until || block.settings !== providerSettingsKey(settings) || (block.binding && await stale(block.binding))) {
            if (this.blocks.get(runner) === block) this.blocks.delete(runner);
            return null;
        }
        return `its last machine could not be provisioned (${block.reason}); it is tried again after ${new Date(block.until).toISOString()} or once its settings change`;
    }
}

/** Provider outcomes contribute to health only for the credential versions they actually used. */
export class RunnerProviderCalls {
    private readonly failures: ProviderCallFailures;
    constructor(private readonly deps: Pick<RunnerProviderControllerDeps, 'invoke' | 'credentialGeneration'>, now: () => number) {
        this.failures = new ProviderCallFailures(now);
    }

    /** A failed lookup is not evidence that a replacement was saved. */
    credentialReplaced(plugin: string, binding: PluginCredentialBinding): Promise<boolean> {
        return this.deps.credentialGeneration(plugin, binding.connection).then(generation => generation !== binding.generation, () => false);
    }

    failingReason(plugin: string): Promise<string | null> {
        return this.failures.failingReason(plugin, binding => this.credentialReplaced(plugin, binding));
    }

    async invoke(plugin: string, handler: string, input: PluginHandlerInput, secrets?: readonly string[]): Promise<RunnerProviderCall> {
        const run = await this.deps.invoke(plugin, handler, input, secrets);
        if (run.credentialRefusal && await this.credentialReplaced(plugin, run.credentialRefusal)) return run;
        let accepted = run.acceptedCredentials;
        if (run.outcome === 'succeeded' && accepted?.length) {
            const stale = await Promise.all(accepted.map(binding => this.credentialReplaced(plugin, binding)));
            accepted = accepted.filter((_binding, index) => !stale[index]);
            if (!accepted.length) return { ...run, outdatedSuccess: true };
        }
        this.failures.note(plugin, run, run.credentialRefusal, accepted);
        return run;
    }
}


/** An older asynchronous availability read must not overwrite a newer refresh or direct update. */
export class RunnerAvailability {
    private readonly values = new Map<string, ProviderRunnerAvailability>();
    private readonly pending = new Map<string, Promise<ProviderRunnerAvailability>>();

    get(runner: string): ProviderRunnerAvailability { return this.values.get(runner) ?? { usable: true }; }

    set(runner: string, value: ProviderRunnerAvailability): void {
        this.pending.delete(runner);
        this.values.set(runner, value);
    }

    refresh(runner: string, read: () => Promise<ProviderRunnerAvailability>): Promise<ProviderRunnerAvailability> {
        const pending = read().then(value => {
            if (this.pending.get(runner) !== pending) return this.pending.get(runner) ?? this.get(runner);
            this.set(runner, value);
            return value;
        }, error => {
            if (this.pending.get(runner) === pending) this.pending.delete(runner);
            throw error;
        });
        this.pending.set(runner, pending);
        return pending;
    }
}

/** Compute availability from current plugin health and the matching refusal state. */
export async function readRunnerAvailability(target: ProviderRunnerTarget, deps: Pick<RunnerProviderControllerDeps, 'pluginHealth' | 'instanceUrl'>, calls: RunnerProviderCalls, blocks: ProvisionBlocks): Promise<ProviderRunnerAvailability> {
    if (!target.definition.enabled) return { usable: false, retiring: true, reason: 'the runner is disabled' };
    const plugin = target.config.plugin;
    const health = await deps.pluginHealth(plugin).catch(error => ({ usable: false, reason: (error as Error).message }));
    if (!health.usable) return health;
    const failing = await calls.failingReason(plugin);
    if (failing) return { usable: false, reason: failing };
    const blocked = await blocks.reason(target.definition.id, target.config.settings, binding => calls.credentialReplaced(plugin, binding));
    if (blocked) return { usable: false, reason: blocked };
    return deps.instanceUrl ? health : { usable: false, reason: `no instance URL for machines to join (${PROVIDER_INSTANCE_URL_ENV})` };
}
