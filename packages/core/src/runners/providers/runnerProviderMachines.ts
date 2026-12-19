import type { PluginCredentialBinding } from '../../plugins/pluginCredentialGeneration.js';
/**
 * The machines runner provider plugins provisioned, as stored in
 * `runner_provider_machines`, and the claims runs hold on them
 * (`runner_provider_claims`). Every state change is a conditional update, so
 * several workers can drive the same machines.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import type { Knex } from 'knex';
import type { PluginRunnerProviderMode, PluginRunnerSettings } from '@propr/shared';

export const PROVIDER_MACHINE_STATES = ['provisioning', 'starting', 'ready', 'destroying', 'destroyed'] as const;
export type ProviderMachineState = typeof PROVIDER_MACHINE_STATES[number];
/** States in which a machine may exist on the service and cost money: it keeps its slots. */
export const LIVE_PROVIDER_MACHINE_STATES: readonly ProviderMachineState[] = ['provisioning', 'starting', 'ready', 'destroying'];

/** How many machines of plugin `pluginId` are not destroyed yet (none on a database without the table, as some tests use). */
export async function liveProviderMachineCount(database: Knex, pluginId: string): Promise<number> {
    if (!await database.schema.hasTable('runner_provider_machines')) return 0;
    const row = await database('runner_provider_machines').where({ plugin_id: pluginId }).whereIn('state', [...LIVE_PROVIDER_MACHINE_STATES])
        .count<{ count: string | number }[]>({ count: '*' }).first();
    return Number(row?.count ?? 0);
}
/** Why a machine is destroyed. */
export type ProviderMachineDestroyReason =
    | 'join_timeout' | 'idle' | 'run_ended' | 'revoked' | 'provision_failed' | 'failed' | 'runner_removed' | 'settings_changed' | 'orphan';

export interface ProviderMachine {
    provisioningId: string;
    /** The provider-backed runner definition (the parent). */
    runner: string;
    pluginId: string;
    providerId: string;
    mode: PluginRunnerProviderMode;
    state: ProviderMachineState;
    slot: number | null;
    instanceSlot: number | null;
    /** The enrolled runner the machine's `propr runner` joins as. */
    runnerId: string | null;
    /** The provider's machine id, once `provision` returned it. */
    machineId: string | null;
    /** The run an ephemeral machine was used for. */
    runId: string | null;
    settings: PluginRunnerSettings;
    provisionAttempts: number;
    destroyAttempts: number;
    destroyReason: ProviderMachineDestroyReason | null;
    lastError: string | null;
    lastErrorAt: number | null;
    nextAttemptAt: number | null;
    requestedAt: number;
    joinedAt: number | null;
    idleSince: number | null;
    destroyedAt: number | null;
    updatedAt: number;
}

interface MachineRow {
    provisioning_id: string; runner: string; plugin_id: string; provider_id: string; mode: string; state: string;
    slot: number | null; instance_slot: number | null; runner_id: string | null; machine_id: string | null; run_id: string | null;
    settings: string; provision_attempts: number; destroy_attempts: number; destroy_reason: string | null;
    last_error: string | null; last_error_at: number | string | null; next_attempt_at: number | string | null;
    requested_at: number | string; joined_at: number | string | null; idle_since: number | string | null;
    destroyed_at: number | string | null; updated_at: number | string;
}

const num = (value: number | string | null | undefined): number | null => (value === null || value === undefined ? null : Number(value));

function parseSettings(text: string): PluginRunnerSettings {
    try {
        const value = JSON.parse(text) as unknown;
        return value && typeof value === 'object' && !Array.isArray(value) ? value as PluginRunnerSettings : {};
    } catch { return {}; }
}

export function toProviderMachine(row: MachineRow): ProviderMachine {
    return {
        provisioningId: row.provisioning_id, runner: row.runner, pluginId: row.plugin_id, providerId: row.provider_id,
        mode: row.mode === 'ephemeral' ? 'ephemeral' : 'host', state: row.state as ProviderMachineState,
        slot: num(row.slot), instanceSlot: num(row.instance_slot), runnerId: row.runner_id, machineId: row.machine_id, runId: row.run_id,
        settings: parseSettings(row.settings), provisionAttempts: Number(row.provision_attempts), destroyAttempts: Number(row.destroy_attempts),
        destroyReason: row.destroy_reason as ProviderMachineDestroyReason | null, lastError: row.last_error, lastErrorAt: num(row.last_error_at),
        nextAttemptAt: num(row.next_attempt_at), requestedAt: Number(row.requested_at), joinedAt: num(row.joined_at), idleSince: num(row.idle_since),
        destroyedAt: num(row.destroyed_at), updatedAt: Number(row.updated_at),
    };
}

/** A new provisioning id: the provider's idempotency key, the same on every attempt. */
export const newProvisioningId = (): string => `prv-${randomUUID()}`;
/** The id of the runner a machine enrols as (the runner id syntax: at most 32 characters). */
export const newMachineRunnerId = (): string => `pm-${randomBytes(10).toString('hex')}`;

/** Lowest free number in [0, max), unless the machine maximum has been reached. */
export function freeSlot(used: Iterable<number | null>, max: number): number | null {
    const taken = new Set([...used].filter((slot): slot is number => slot !== null));
    // After lowering a cap, live machines in higher slots still count against it.
    if (taken.size >= max) return null;
    for (let slot = 0; slot < max; slot++) if (!taken.has(slot)) return slot;
    return null;
}

/** Whether `error` is a unique constraint violation (two workers took the same slot). */
export function isUniqueViolation(error: unknown): boolean {
    const text = `${(error as { code?: unknown })?.code ?? ''} ${(error as Error)?.message ?? ''}`;
    return /SQLITE_CONSTRAINT|UNIQUE constraint|23505|duplicate key/i.test(text);
}

export class ProviderMachineStore {
    constructor(private readonly database: Knex, private readonly now: () => number) {}

    async get(provisioningId: string): Promise<ProviderMachine | null> {
        const row = await this.database<MachineRow>('runner_provider_machines').where({ provisioning_id: provisioningId }).first();
        return row ? toProviderMachine(row) : null;
    }

    /** Machines not yet destroyed, optionally of one runner. */
    async live(runner?: string): Promise<ProviderMachine[]> {
        const query = this.database<MachineRow>('runner_provider_machines').whereIn('state', LIVE_PROVIDER_MACHINE_STATES as ProviderMachineState[]);
        if (runner) query.where({ runner });
        return (await query.orderBy('requested_at', 'asc')).map(toProviderMachine);
    }

    /** Due cleanup, including retained runners whose rejected credential was replaced before backoff. */
    async *dueDestroys(replaced: (plugin: string, binding: PluginCredentialBinding) => Promise<boolean>): AsyncGenerator<ProviderMachine> {
        const now = this.now();
        for (const machine of (await this.live()).filter(row => row.state === 'destroying')) {
            if ((machine.nextAttemptAt ?? 0) <= now) { yield machine; continue; }
            const binding = machine.lastErrorAt === null ? null : await this.errorCredential(machine.provisioningId);
            if (binding && await replaced(machine.pluginId, binding)) yield machine;
        }
    }

    /** Every machine, newest first (for the operator's view). */
    async all(limit = 200): Promise<ProviderMachine[]> {
        return (await this.database<MachineRow>('runner_provider_machines').orderBy('requested_at', 'desc').limit(limit)).map(toProviderMachine);
    }

    /**
     * Record a machine about to be provisioned, in a free slot under its
     * runner's maximum and the instance-wide maximum. Null when either is
     * reached. The unique slots make this safe across workers: a slot another
     * worker took first fails the insert, and the next free one is tried.
     */
    async reserve(input: { runner: string; pluginId: string; providerId: string; mode: PluginRunnerProviderMode; settings: PluginRunnerSettings; maxMachines: number; instanceMax: number }): Promise<ProviderMachine | null> {
        for (let tries = 0; tries < 5; tries++) {
            const live = await this.database<MachineRow>('runner_provider_machines').whereIn('state', LIVE_PROVIDER_MACHINE_STATES as ProviderMachineState[]).select('runner', 'slot', 'instance_slot');
            const slot = freeSlot(live.filter(row => row.runner === input.runner).map(row => num(row.slot)), input.maxMachines);
            const instanceSlot = freeSlot(live.map(row => num(row.instance_slot)), input.instanceMax);
            if (slot === null || instanceSlot === null) return null;
            const now = this.now();
            const provisioningId = newProvisioningId();
            try {
                await this.database('runner_provider_machines').insert({
                    provisioning_id: provisioningId, runner: input.runner, plugin_id: input.pluginId, provider_id: input.providerId, mode: input.mode,
                    state: 'provisioning', slot, instance_slot: instanceSlot, settings: JSON.stringify(input.settings), requested_at: now, updated_at: now,
                });
                return this.get(provisioningId);
            } catch (error) {
                if (!isUniqueViolation(error)) throw error;
            }
        }
        return null;
    }

    /** Apply `changes` when the machine is still in one of `from`; whether it was. */
    async transition(provisioningId: string, from: readonly ProviderMachineState[], changes: Record<string, unknown>): Promise<boolean> {
        const updated = await this.database('runner_provider_machines')
            .where({ provisioning_id: provisioningId }).whereIn('state', from as ProviderMachineState[])
            .update({ ...changes, updated_at: this.now() });
        return updated === 1;
    }

    /** Live claims of each of `provisioningIds` (claims renewed within `lapseMs`). */
    async claimCounts(provisioningIds: readonly string[], lapseMs: number): Promise<Map<string, number>> {
        const counts = new Map<string, number>();
        if (!provisioningIds.length) return counts;
        const rows = await this.database('runner_provider_claims').whereIn('provisioning_id', provisioningIds as string[])
            .where('renewed_at', '>=', this.now() - lapseMs).groupBy('provisioning_id').select('provisioning_id').count({ count: '*' }) as { provisioning_id: string; count: number | string }[];
        for (const row of rows) counts.set(row.provisioning_id, Number(row.count));
        return counts;
    }

    /**
     * Claim a place on a ready machine of `runner` for one run: an ephemeral
     * machine once only (its `run_id`), a host machine while it has fewer than
     * `runsPerMachine` live claims. Null when none has room. `accept`, when
     * given, is asked right before each candidate is claimed: a machine it
     * refuses (its runner disconnected) is skipped.
     */
    async claim(runner: string, runsPerMachine: number, lapseMs: number, accept?: (machine: ProviderMachine) => Promise<boolean>): Promise<{ machine: ProviderMachine; claimId: string } | null> {
        const ready = (await this.live(runner)).filter(machine => machine.state === 'ready' && (machine.mode === 'host' || machine.runId === null));
        const counts = await this.claimCounts(ready.map(m => m.provisioningId), lapseMs);
        // Least loaded first, so runs spread over the machines that are up.
        ready.sort((a, b) => (counts.get(a.provisioningId) ?? 0) - (counts.get(b.provisioningId) ?? 0));
        for (const machine of ready) {
            if (accept && !await accept(machine)) continue;
            const claimId = `pc-${randomUUID()}`;
            const now = this.now();
            if (machine.mode === 'ephemeral') {
                // Once only: the update is conditional on no run having taken the machine since it was read,
                // and the claim row is written with it, so no pass sees a used machine without its claim.
                const taken = await this.database.transaction(async trx => {
                    const updated = await trx('runner_provider_machines').where({ provisioning_id: machine.provisioningId, state: 'ready' }).whereNull('run_id')
                        .update({ run_id: claimId, idle_since: null, updated_at: now });
                    if (updated !== 1) return false;
                    await trx('runner_provider_claims').insert({ claim_id: claimId, provisioning_id: machine.provisioningId, claimed_at: now, renewed_at: now });
                    return true;
                });
                if (!taken) continue;
                return { machine: { ...machine, runId: claimId }, claimId };
            }
            const claimed = await this.database.transaction(async trx => {
                const count = await trx('runner_provider_claims').where({ provisioning_id: machine.provisioningId }).where('renewed_at', '>=', now - lapseMs).count({ count: '*' }).first() as { count: number | string } | undefined;
                if (Number(count?.count ?? 0) >= runsPerMachine) return false;
                const still = await trx('runner_provider_machines').where({ provisioning_id: machine.provisioningId, state: 'ready' }).update({ idle_since: null, updated_at: now });
                if (still !== 1) return false;
                await trx('runner_provider_claims').insert({ claim_id: claimId, provisioning_id: machine.provisioningId, claimed_at: now, renewed_at: now });
                return true;
            });
            if (claimed) return { machine, claimId };
        }
        return null;
    }

    /**
     * Mark a machine `destroying` for being idle, only if it still is:
     * ready, idle since at most `idleBefore`, never used by a run (`run_id`
     * null: an ephemeral machine that got a run is destroyed when it ends)
     * and without a live claim. A claim clears `idle_since` (and sets an
     * ephemeral machine's `run_id`) in the same transaction it is inserted
     * in, so a run placed after the caller's checks makes this match no row.
     */
    async markIdleDestroying(provisioningId: string, idleBefore: number, lapseMs: number): Promise<boolean> {
        const now = this.now();
        return this.database.transaction(async trx => {
            const count = await trx('runner_provider_claims').where({ provisioning_id: provisioningId }).where('renewed_at', '>=', now - lapseMs).count({ count: '*' }).first() as { count: number | string } | undefined;
            if (Number(count?.count ?? 0) > 0) return false;
            const updated = await trx('runner_provider_machines').where({ provisioning_id: provisioningId, state: 'ready' })
                .whereNull('run_id').whereNotNull('idle_since').where('idle_since', '<=', idleBefore)
                .update({ state: 'destroying', destroy_reason: 'idle', next_attempt_at: null, updated_at: now });
            return updated === 1;
        });
    }

    /**
     * A provision lease can still create a billable machine. Check the current
     * row under lock, not the caller's snapshot, before any worker can destroy
     * by provisioning id and release the slots. A replacement additionally
     * drains claims under the same lock as claim(); explicit removal does not.
     */
    async markDestroying(provisioningId: string, reason: ProviderMachineDestroyReason, drainClaimsMs?: number): Promise<boolean> {
        return this.database.transaction(async trx => {
            const key = { provisioning_id: provisioningId };
            const row = await trx<MachineRow>('runner_provider_machines').where(key).forUpdate().first('state', 'next_attempt_at');
            if (!row || row.state === 'destroying' || row.state === 'destroyed') return false;
            const now = this.now();
            if (row.state === 'provisioning' && Number(row.next_attempt_at) > now) return false;
            if (drainClaimsMs !== undefined && await trx('runner_provider_claims').where(key).where('renewed_at', '>=', now - drainClaimsMs).first('claim_id')) return false;
            const updated = await trx('runner_provider_machines').where({ ...key, state: row.state })
                .update({ state: 'destroying', destroy_reason: reason, next_attempt_at: null, updated_at: now });
            return updated === 1;
        });
    }

    /** Only the current attempt may release its lease, handing a final failure straight to destroy. */
    async failProvisionAttempt(provisioningId: string, attempt: number, failure: { error: string | null; retryAt: number | null; credential?: PluginCredentialBinding }): Promise<boolean> {
        const { error, retryAt, credential } = failure;
        const now = this.now();
        const updated = await this.database('runner_provider_machines')
            .where({ provisioning_id: provisioningId, state: 'provisioning', provision_attempts: attempt })
            .update({
                last_error: error, last_error_at: now, last_error_credential: credential ? JSON.stringify(credential) : null, updated_at: now, next_attempt_at: retryAt,
                ...(retryAt === null ? { state: 'destroying', destroy_reason: 'provision_failed' } : {}),
            });
        return updated === 1;
    }

    /** Internal persistence only; machine API views never include the credential binding. */
    async errorCredential(provisioningId: string): Promise<PluginCredentialBinding | null> {
        const row = await this.database('runner_provider_machines').where({ provisioning_id: provisioningId }).first('last_error_credential');
        const binding = row?.last_error_credential;
        if (typeof binding !== 'string') return null;
        try {
            const parsed = JSON.parse(binding) as PluginCredentialBinding;
            return typeof parsed?.connection === 'string' && /^[a-f0-9]{64}$/.test(parsed.generation) ? parsed : null;
        } catch { return null; }
    }

    /**
     * Take provision attempt `attempt` of a machine still provisioning, as
     * read (`provision_attempts` one less, `next_attempt_at` unchanged), and
     * hold it until `leaseUntil`: another worker's pass leaves the machine
     * alone while the call is in flight. False when another worker took it.
     */
    async takeProvisionAttempt(machine: Pick<ProviderMachine, 'provisioningId' | 'provisionAttempts' | 'nextAttemptAt'>, leaseUntil: number): Promise<boolean> {
        const query = this.database('runner_provider_machines')
            .where({ provisioning_id: machine.provisioningId, state: 'provisioning', provision_attempts: machine.provisionAttempts });
        if (machine.nextAttemptAt === null) query.whereNull('next_attempt_at');
        else query.where({ next_attempt_at: machine.nextAttemptAt });
        const updated = await query.update({ provision_attempts: machine.provisionAttempts + 1, next_attempt_at: leaseUntil, updated_at: this.now() });
        return updated === 1;
    }

    async renewClaim(claimId: string): Promise<void> {
        await this.database('runner_provider_claims').where({ claim_id: claimId }).update({ renewed_at: this.now() });
    }

    /** Drop a claim; the provisioning id of its machine, if it still had one. */
    async releaseClaim(claimId: string): Promise<string | null> {
        const row = await this.database('runner_provider_claims').where({ claim_id: claimId }).first('provisioning_id') as { provisioning_id?: string } | undefined;
        await this.database('runner_provider_claims').where({ claim_id: claimId }).delete();
        return row?.provisioning_id ?? null;
    }

    /** Remove claims whose worker stopped renewing them. */
    async dropLapsedClaims(lapseMs: number): Promise<number> {
        return this.database('runner_provider_claims').where('renewed_at', '<', this.now() - lapseMs).delete();
    }
}
