/**
 * The runners read model and the operator actions on runners, shared by the
 * admin API (Settings > Runners), `propr runner`, the MCP runner tools and
 * the status snapshot.
 *
 * A runner is a definition agents name (`docker`, `sprites`, `fly-machines`,
 * or an operator-defined one stored under `agent_runners`), joined here with:
 * - its enrolled machine (`runners` table) for a `remote`/`ephemeral` runner,
 * - its limits: inferred by its runtime, set by the operator, effective,
 * - its admission counts (running, waiting by reason) from the ledger,
 * - its rate and the rate's source, its package status, its load,
 * - for a provider-backed runner (kind `plugin`), its provider and machines.
 *
 * Built-in runners are configured from the environment: their limit, rate
 * and enabled state cannot be changed here.
 */
import type { Knex } from 'knex';
import {
    PLUGIN_PROVIDER_AGENT_RUNTIME, RUNNER_JOIN_TOKEN_ENV, builtInAgentRunners, isBuiltInAgentRunnerId, parseAgentRunnerRate,
    parseProviderRunnerConfig, publicPluginManifest,
    type AgentRunnerDefinition, type AgentRunnerRate, type PluginManifest, type RemoteRunner, type RunnerConnectionState,
    type RunnerLoad, type RunnerMachine, type RunnerPackageStatus, type RunnerProviderType, type RunnerRateSource, type RunnerStatus,
    type RunnerJoinInstructions,
} from '@propr/shared';
import type { AgentRunAdmissionSnapshot, AgentAdmissionRunnerReport } from '../agents/agentRunAdmissionSnapshot.js';
import type { AgentConfig } from '../agents/types.js';
import logger from '../utils/logger.js';
import { normalizeId, RemoteRunnerError } from './remoteRunnerInput.js';
import { sameProviderSettings } from './providers/runnerProviderFailures.js';
import { writeInstanceAudit, type InstanceAuditParty } from '../services/instanceAudit.js';
import { runnerDependentsOf } from './runnerDependents.js';
import {
    admissionCounts, effectiveLimitOf, enrolmentOf, fallbackRate, healthOf, hostOf, iso, optionalLimit, parseObject, processRunnerPressure, providerOf,
    providerRunnerSettings, runnerIsFull, withTimeout, type EnrolledRow, type MachineRow, RunnerPressureTracker,
} from './runnerStatusModel.js';

export { RunnerPressureTracker, processRunnerPressure, reportSustainedRunnerPressure, runnerIsFull } from './runnerStatusModel.js';
import {
    defaultCapabilities, defaultInferLimit, defaultPackages, defaultPluginManifests, defaultRate, defaultTestConnection, enrolledRunnerIdOf, reportedRunnerLimit,
} from './runnerStatusDefaults.js';

export { enrolledRunnerIdOf };

/** Seconds a runner must stay full before it is reported `at_limit` and the `runner.at_limit` event is written. */
export const RUNNER_AT_LIMIT_ALERT_ENV = 'PROPR_RUNNER_AT_LIMIT_ALERT_SECONDS';
export const DEFAULT_RUNNER_AT_LIMIT_ALERT_SECONDS = 300;

export function runnerAtLimitAlertSeconds(environment: NodeJS.ProcessEnv = process.env): number {
    const raw = environment[RUNNER_AT_LIMIT_ALERT_ENV]?.trim();
    const value = raw ? Number(raw) : NaN;
    return Number.isFinite(value) && value >= 0 ? value : DEFAULT_RUNNER_AT_LIMIT_ALERT_SECONDS;
}

const REMOTE_KINDS = new Set(['remote', 'ephemeral']);
const MACHINES_SHOWN_DESTROYED = 5;
const CAPACITY_TIMEOUT_MS = 3_000;
const CAPACITY_CACHE_MS = 60_000;

export interface RunnerInferredLimit { limit: number | null; source: string | null }

export interface RunnerStatusDeps {
    database: Knex;
    environment?: NodeJS.ProcessEnv;
    now?: () => number;
    /** The stored operator-defined runners. */
    readDefinitions?: () => Promise<AgentRunnerDefinition[]>;
    /** Apply an atomic mutation to the latest list; production uses the transaction in the runner store. */
    mutateDefinitions?: <T>(edit: (runners: AgentRunnerDefinition[]) => { value: T; changed: boolean }) => Promise<{ value: T; changed: boolean }>;
    /** After a committed change, publish reload to other processes. */
    afterDefinitionsChanged?: () => Promise<void>;
    /** The stored agent configurations (which runners they list). */
    readAgents?: () => Promise<Array<Pick<AgentConfig, 'alias' | 'enabled' | 'runtime'>>>;
    /** The admission ledger's per-runner counts. */
    readAdmission?: () => Promise<Pick<AgentRunAdmissionSnapshot, 'runners'> | undefined>;
    /** What the runner's runtime infers it can hold. */
    inferLimit?: (runner: AgentRunnerDefinition) => Promise<RunnerInferredLimit>;
    /** Capability names the runner's runtime offers. */
    capabilities?: (runner: AgentRunnerDefinition) => Promise<string[]>;
    /** The runner's rate, its source and its hourly price. */
    rate?: (runner: AgentRunnerDefinition) => Promise<{ rate: AgentRunnerRate | null; source: RunnerRateSource; hourlyUsd: number | null }>;
    /** The runtime package status of each runner id. */
    packages?: (runners: AgentRunnerDefinition[]) => Promise<Map<string, RunnerPackageStatus>>;
    /** The latest load the runner reported (the API keeps the last `load` update per runner). */
    load?: (enrolledRunnerId: string) => RunnerLoad | null;
    /** Installed plugins' manifests with their names, for the provider types. */
    pluginManifests?: () => Promise<PluginManifest[]>;
    /** Whether an API process holds the enrolled runner's session. */
    connected?: (enrolledRunnerId: string) => Promise<boolean>;
    /** Check a runner's connection (readiness of its runtime). */
    testConnection?: (runner: AgentRunnerDefinition) => Promise<{ ok: boolean; detail: string }>;
}

export class RunnerStatusService {
    private readonly deps: RunnerStatusDeps;
    private readonly environment: NodeJS.ProcessEnv;
    private readonly now: () => number;
    private readonly capacityCache = new Map<string, { at: number; value: RunnerInferredLimit }>();

    constructor(deps: RunnerStatusDeps, private readonly pressure: RunnerPressureTracker = processRunnerPressure()) {
        this.deps = deps;
        this.environment = deps.environment ?? process.env;
        this.now = deps.now ?? Date.now;
    }

    private async definitions(): Promise<AgentRunnerDefinition[]> {
        const read = this.deps.readDefinitions ?? (async () => (await import('../agents/runtime/agentRunnerStore.js')).readAgentRunnerDefinitions());
        return read();
    }

    private async mutateDefinitions<T>(edit: (runners: AgentRunnerDefinition[]) => { value: T; changed: boolean }): Promise<T> {
        try {
            if (this.deps.mutateDefinitions) return (await this.deps.mutateDefinitions(edit)).value;
            const { mutateAgentRunnerDefinitions, loadAgentRunnerDefinitions } = await import('../agents/runtime/agentRunnerStore.js');
            const result = await mutateAgentRunnerDefinitions(this.deps.database, edit);
            if (result.changed) {
                await loadAgentRunnerDefinitions();
                await this.deps.afterDefinitionsChanged?.();
            }
            return result.value;
        } catch (error) {
            const message = (error as Error).message;
            if (/^Invalid agent runner definitions/.test(message)) throw new RemoteRunnerError(message, 400, 'INVALID_RUNNER_DEFINITION');
            throw error;
        }
    }

    private async agents(): Promise<Array<Pick<AgentConfig, 'alias' | 'enabled' | 'runtime'>>> {
        try {
            const read = this.deps.readAgents ?? (async () => (await import('../config/configManagerAgents.js')).loadAgents());
            return await read();
        } catch (error) {
            logger.debug({ error: (error as Error).message }, 'Runner status: agents unavailable');
            return [];
        }
    }

    private async admission(): Promise<Map<string, AgentAdmissionRunnerReport>> {
        try {
            const read = this.deps.readAdmission ?? (async () => (await import('../agents/agentRunAdmissionSnapshot.js')).readAgentRunAdmissionSnapshot({ includeRunnerSlotAges: true }));
            const snapshot = await read();
            return new Map((snapshot?.runners ?? []).map(entry => [entry.runner, entry]));
        } catch (error) {
            logger.debug({ error: (error as Error).message }, 'Runner status: admission snapshot unavailable');
            return new Map();
        }
    }

    private async inferredLimit(runner: AgentRunnerDefinition, enrolled: EnrolledRow | undefined): Promise<RunnerInferredLimit> {
        if (REMOTE_KINDS.has(runner.kind) && !this.deps.inferLimit) {
            return reportedRunnerLimit(runner, enrolled, this.environment);
        }
        const cached = this.capacityCache.get(runner.id);
        if (cached && this.now() - cached.at < CAPACITY_CACHE_MS) return cached.value;
        const infer = this.deps.inferLimit ?? defaultInferLimit;
        const value = await withTimeout(infer(runner), CAPACITY_TIMEOUT_MS, { limit: null, source: 'not reported in time' });
        this.capacityCache.set(runner.id, { at: this.now(), value });
        return value;
    }

    private async enrolledRows(): Promise<EnrolledRow[]> {
        try {
            return await this.deps.database<EnrolledRow>('runners').select('*');
        } catch { return []; }
    }

    private async machineRows(runnerIds: string[]): Promise<MachineRow[]> {
        if (!runnerIds.length) return [];
        try {
            return await this.deps.database<MachineRow>('runner_provider_machines').whereIn('runner', runnerIds).orderBy('requested_at', 'desc').select('*');
        } catch { return []; }
    }

    /** Every runner definition, built-in ones first, then operator-defined, then enrolled machines no definition names. */
    async listDefinitions(): Promise<{ definitions: AgentRunnerDefinition[]; enrolled: EnrolledRow[] }> {
        const [stored, enrolled] = await Promise.all([this.definitions(), this.enrolledRows()]);
        const definitions: AgentRunnerDefinition[] = [...builtInAgentRunners(), ...stored];
        const named = new Set(definitions.filter(def => REMOTE_KINDS.has(def.kind)).map(enrolledRunnerIdOf));
        // An enrolled runner no definition drives yet (created through the admin API, pending enrolment): listed so it can be managed.
        for (const row of enrolled) {
            if (row.provider_plugin || named.has(row.id) || definitions.some(def => def.id === row.id)) continue;
            definitions.push({ id: row.id, kind: 'remote', settings: {}, enabled: row.state !== 'revoked' });
        }
        return { definitions, enrolled };
    }

    /** The status of every runner. Built-in runners other than Docker are listed only when an agent uses them or they hold work. */
    async list(): Promise<RunnerStatus[]> {
        const [{ definitions, enrolled }, agents, admission] = await Promise.all([this.listDefinitions(), this.agents(), this.admission()]);
        const dependents = runnerDependentsOf(agents, this.environment);
        const shown = definitions.filter(def => !def.builtIn || def.id === 'docker' || dependents.has(def.id) || admission.has(def.id));
        const providerIds = shown.filter(def => def.kind === PLUGIN_PROVIDER_AGENT_RUNTIME).map(def => def.id);
        const [machines, packages] = await Promise.all([
            this.machineRows(providerIds),
            (this.deps.packages ?? defaultPackages)(shown).catch(() => new Map<string, RunnerPackageStatus>()),
        ]);
        const byEnrolledId = new Map(enrolled.map(row => [row.id, row]));
        return Promise.all(shown.map(def => this.describe(def, {
            enrolled: REMOTE_KINDS.has(def.kind) ? byEnrolledId.get(enrolledRunnerIdOf(def)) : undefined,
            admission: admission.get(def.id),
            usedBy: dependents.get(def.id) ?? [],
            machines: machines.filter(row => row.runner === def.id),
            packages: packages.get(def.id) ?? null,
        })));
    }

    async get(id: string): Promise<RunnerStatus | null> {
        return (await this.list()).find(runner => runner.id === id) ?? null;
    }

    private async describe(def: AgentRunnerDefinition, context: {
        enrolled?: EnrolledRow; admission?: AgentAdmissionRunnerReport; usedBy: string[]; machines: MachineRow[]; packages: RunnerPackageStatus | null;
    }): Promise<RunnerStatus> {
        const now = this.now();
        const { enrolled } = context;
        const [inferred, capabilities, rate, connection] = await Promise.all([
            def.enabled ? this.inferredLimit(def, enrolled) : Promise.resolve({ limit: null, source: 'disabled' }),
            (this.deps.capabilities ?? defaultCapabilities)(def).catch(() => [] as string[]),
            (this.deps.rate ?? defaultRate)(def).catch(() => fallbackRate(def)),
            this.connectionOf(def, enrolled),
        ]);
        const operator = def.limit ?? null;
        const effective = effectiveLimitOf(inferred.limit, operator);
        const counts = admissionCounts(context.admission);
        const full = def.enabled && runnerIsFull(effective, counts.running, counts.waiting);
        const since = this.pressure.observe(def.id, full, now);
        const health = healthOf(def.enabled, connection, { since, now, alertMs: runnerAtLimitAlertSeconds(this.environment) * 1000 });
        const machineRows = [...context.machines.filter(row => row.state !== 'destroyed'), ...context.machines.filter(row => row.state === 'destroyed').slice(0, MACHINES_SHOWN_DESTROYED)];
        const parsed = def.kind === PLUGIN_PROVIDER_AGENT_RUNTIME ? parseProviderRunnerConfig(def.settings) : null;
        const currentSettings = parsed && 'config' in parsed ? parsed.config.settings : null;
        const machines = machineRows.map(row => this.machine(row, rate.hourlyUsd, now, currentSettings));
        return {
            id: def.id, kind: def.kind, builtIn: def.builtIn === true, enabled: def.enabled, name: enrolled?.name ?? null,
            ...hostOf(def, enrolled),
            connection, lastSeenAt: iso(enrolled?.last_seen_at), capabilities,
            limits: { inferred: inferred.limit, inferredSource: inferred.source, operator, effective },
            ...counts,
            ...(connection === 'revoked' && counts.running > 0 ? { oldestHeldSince: iso(context.admission?.oldestHeldAt) } : {}),
            rate: rate.rate, rateSource: rate.source, hourlyUsd: rate.hourlyUsd, packages: context.packages,
            load: enrolled ? this.deps.load?.(enrolled.id) ?? null : null,
            enrolment: enrolled ? enrolmentOf(enrolled) : null,
            provider: providerOf(def, machines), machines, usedBy: context.usedBy, health,
            atLimitSince: since !== null ? new Date(since).toISOString() : null,
        };
    }

    private machine(row: MachineRow, hourlyUsd: number | null, now: number, currentSettings: Record<string, unknown> | null): RunnerMachine {
        const requested = Number(row.requested_at);
        const end = row.destroyed_at !== null && row.destroyed_at !== undefined ? Number(row.destroyed_at) : now;
        const ageMs = Math.max(0, end - requested);
        return {
            provisioningId: row.provisioning_id, machineId: row.machine_id, runnerId: row.runner_id, mode: row.mode, state: row.state,
            requestedAt: new Date(requested).toISOString(), joinedAt: iso(row.joined_at === null ? null : Number(row.joined_at)),
            destroyedAt: iso(row.destroyed_at === null ? null : Number(row.destroyed_at)), ageSeconds: Math.round(ageMs / 1000),
            costUsd: hourlyUsd === null ? null : Math.round(hourlyUsd * (ageMs / 3_600_000) * 10_000) / 10_000,
            lastError: row.last_error,
            ...(currentSettings && typeof row.settings === 'string' && row.state !== 'destroyed' && row.state !== 'destroying'
                && !sameProviderSettings(parseObject(row.settings), currentSettings) ? { outdated: true } : {}),
        };
    }

    private async connectionOf(def: AgentRunnerDefinition, enrolled: EnrolledRow | undefined): Promise<RunnerConnectionState> {
        if (!REMOTE_KINDS.has(def.kind)) return 'not_applicable';
        if (!enrolled) return 'pending';
        if (enrolled.state === 'revoked') return 'revoked';
        if (enrolled.state === 'pending') return 'pending';
        if (this.deps.connected) {
            try { return await this.deps.connected(enrolled.id) ? 'connected' : 'disconnected'; } catch { /* fall back to the record */ }
        }
        return enrolled.connected_at ? 'connected' : 'disconnected';
    }

    /** Installed plugins' runner providers an administrator can add a runner of. */
    async providerTypes(): Promise<RunnerProviderType[]> {
        try {
            const manifests = await (this.deps.pluginManifests ?? defaultPluginManifests)();
            return manifests.flatMap(manifest => publicPluginManifest(manifest).contributes.runnerProviders.map(provider => ({
                plugin: manifest.id, pluginName: manifest.name, provider: provider.id, name: provider.name,
                ...(provider.description ? { description: provider.description } : {}),
                mode: provider.mode, settings: provider.settings, capabilities: provider.capabilities, priced: provider.priced,
            })));
        } catch (error) {
            logger.debug({ error: (error as Error).message }, 'Runner status: plugin runner providers unavailable');
            return [];
        }
    }

    // --- Operator actions -------------------------------------------------

    private async update(id: string, change: (runner: AgentRunnerDefinition) => AgentRunnerDefinition): Promise<RunnerStatus | null> {
        if (isBuiltInAgentRunnerId(id)) {
            throw new RemoteRunnerError(`"${id}" is a built-in runner configured from the environment; define a runner of kind ${id} to set its limit, rate or state`, 409, 'RUNNER_BUILT_IN');
        }
        // Check an enrolled fallback outside the config transaction to avoid acquiring a second DB connection.
        const hasDefinition = (await this.definitions()).some(runner => runner.id === id);
        const enrolled = hasDefinition ? undefined : await this.deps.database('runners').where({ id }).first('id', 'provider_plugin').catch(() => undefined) as { provider_plugin: string | null } | undefined;
        await this.mutateDefinitions(list => {
            let index = list.findIndex(runner => runner.id === id);
            if (index < 0) {
                if (!enrolled || enrolled.provider_plugin) throw new RemoteRunnerError('Runner not found', 404, 'RUNNER_NOT_FOUND');
                list.push({ id, kind: 'remote', settings: {}, enabled: true });
                index = list.length - 1;
            }
            list[index] = change({ ...list[index], settings: { ...list[index].settings } });
            return { value: undefined, changed: true };
        });
        this.capacityCache.delete(id);
        return this.get(id);
    }

    async setLimit(id: string, limit: unknown): Promise<RunnerStatus | null> {
        if (limit !== null && (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1)) {
            throw new RemoteRunnerError('limit must be a positive whole number, or null to clear it', 400, 'INVALID_RUNNER_LIMIT');
        }
        return this.update(id, runner => {
            const next = { ...runner };
            delete next.limit;
            return limit === null ? next : { ...next, limit: limit as number };
        });
    }

    async setRate(id: string, value: unknown): Promise<RunnerStatus | null> {
        const { rate, error } = parseAgentRunnerRate(value, `Runner "${id}"`);
        if (error) throw new RemoteRunnerError(error, 400, 'INVALID_RUNNER_RATE');
        return this.update(id, runner => {
            const next = { ...runner };
            delete next.rate;
            return rate ? { ...next, rate } : next;
        });
    }

    async setEnabled(id: string, enabled: boolean): Promise<RunnerStatus | null> {
        return this.update(id, runner => ({ ...runner, enabled }));
    }

    /** Define a provider-backed runner (kind `plugin`) of an installed plugin's runner provider, with its scaling limits. */
    async addProviderRunner(input: Record<string, unknown>): Promise<RunnerStatus | null> {
        const id = typeof input.id === 'string' ? input.id.trim().toLowerCase() : '';
        const plugin = typeof input.plugin === 'string' ? input.plugin.trim() : '';
        const provider = typeof input.provider === 'string' ? input.provider.trim() : '';
        const type = (await this.providerTypes()).find(entry => entry.plugin === plugin && entry.provider === provider);
        if (!type) throw new RemoteRunnerError(`No installed plugin provides runner provider "${plugin}/${provider}"`, 400, 'UNKNOWN_RUNNER_PROVIDER');
        const settings = providerRunnerSettings(type, input);
        const limit = optionalLimit(input.limit);
        await this.mutateDefinitions(list => {
            if (isBuiltInAgentRunnerId(id) || list.some(runner => runner.id === id)) throw new RemoteRunnerError(`A runner with id "${id}" already exists`, 409, 'RUNNER_EXISTS');
            list.push({ id, kind: PLUGIN_PROVIDER_AGENT_RUNTIME, settings, enabled: true, ...(limit !== undefined && { limit }) });
            return { value: undefined, changed: true };
        });
        return this.get(id);
    }

    /**
     * Replace the settings of a provider-backed runner (kind `plugin`): its
     * scaling limits and provider settings, checked exactly as when it was
     * added. Its plugin and provider stay. Omitted scaling limits take their
     * defaults, and omitted provider settings are cleared, as on creation.
     * Machines started with other provider settings finish their runs and are
     * then retired by the provisioning controller; new machines use the new
     * settings. The change is written to the instance audit log.
     */
    async setProviderSettings(id: string, input: Record<string, unknown>, actor?: InstanceAuditParty): Promise<{ runner: RunnerStatus | null; changed: boolean }> {
        if (isBuiltInAgentRunnerId(id)) {
            throw new RemoteRunnerError(`"${id}" is a built-in runner configured from the environment; it has no provider settings to edit`, 409, 'RUNNER_BUILT_IN');
        }
        const list = await this.definitions();
        const index = list.findIndex(runner => runner.id === id);
        if (index < 0) throw new RemoteRunnerError('Runner not found', 404, 'RUNNER_NOT_FOUND');
        const existing = list[index];
        if (existing.kind !== PLUGIN_PROVIDER_AGENT_RUNTIME) {
            throw new RemoteRunnerError(
                `Runner "${id}" is a ${existing.kind} runner: only a provider-backed runner has settings to edit. Set its limit or rate instead`,
                409, 'RUNNER_NOT_PROVIDER_BACKED');
        }
        const plugin = typeof existing.settings.plugin === 'string' ? existing.settings.plugin : '';
        const provider = typeof existing.settings.provider === 'string' ? existing.settings.provider : '';
        for (const [key, value] of [['plugin', plugin], ['provider', provider]] as const) {
            if (input[key] !== undefined && input[key] !== value) {
                throw new RemoteRunnerError(`The ${key} of runner "${id}" cannot be changed; add a new runner of the other provider instead`, 400, 'INVALID_RUNNER_SETTINGS');
            }
        }
        const type = (await this.providerTypes()).find(entry => entry.plugin === plugin && entry.provider === provider);
        if (!type) throw new RemoteRunnerError(`No installed plugin provides runner provider "${plugin}/${provider}"; install or enable it to edit this runner`, 409, 'UNKNOWN_RUNNER_PROVIDER');
        const settings = providerRunnerSettings(type, input);
        const before = await this.mutateDefinitions(current => {
            const currentIndex = current.findIndex(runner => runner.id === id);
            if (currentIndex < 0) throw new RemoteRunnerError('Runner not found', 404, 'RUNNER_NOT_FOUND');
            const latest = current[currentIndex];
            const conflict = () => new RemoteRunnerError('Runner settings changed while being edited; reload and try again', 409, 'RUNNER_SETTINGS_CONFLICT');
            if (latest.kind !== PLUGIN_PROVIDER_AGENT_RUNTIME || latest.settings.plugin !== plugin || latest.settings.provider !== provider) throw conflict();
            if (sameProviderSettings(latest.settings, settings)) return { value: null, changed: false };
            if (!sameProviderSettings(latest.settings, existing.settings)) throw conflict();
            current[currentIndex] = { ...latest, settings };
            return { value: latest.settings, changed: true };
        });
        if (!before) return { runner: await this.get(id), changed: false };
        this.capacityCache.delete(id);
        // The definitions live in another store, so the entry cannot share their transaction: a failed write is
        // logged rather than reported as a failed change that was in fact saved.
        if (actor) {
            await writeInstanceAudit(this.deps.database, { actor, target: { id: `runner:${id}`, username: id }, action: 'runner_settings_changed' })
                .catch(error => logger.error({ runner: id, error: (error as Error).message }, 'Could not write the audit entry of a runner settings change'));
        }
        logger.info({ runner: id, before, after: settings, actor: actor?.username }, 'Provider runner settings changed');
        return { runner: await this.get(id), changed: true };
    }

    /** Reject a hidden machine before minting a token: recovery by this id would select a different definition. */
    async idForRemoteAdd(input: unknown): Promise<string> {
        const id = normalizeId(input);
        const existing = (await this.definitions()).find(def => def.id === id);
        if (existing && (!REMOTE_KINDS.has(existing.kind) || enrolledRunnerIdOf(existing) !== id)) {
            throw new RemoteRunnerError(`Runner definition "${id}" already names a different target; choose another id`, 409, 'RUNNER_EXISTS');
        }
        return id;
    }

    /** Define a `remote` runner driving the enrolled runner `runner` (just created), unless a definition names it already. */
    async defineRemoteRunner(runner: Pick<RemoteRunner, 'id' | 'kind'>): Promise<void> {
        await this.mutateDefinitions(list => {
            if (list.some(def => def.id === runner.id || (REMOTE_KINDS.has(def.kind) && enrolledRunnerIdOf(def) === runner.id))) return { value: undefined, changed: false };
            list.push({ id: runner.id, kind: 'remote', settings: {}, enabled: true });
            return { value: undefined, changed: true };
        });
    }

    /** Check the enrolled session or, for other runners, the runtime's capacity. */
    async testConnection(id: string): Promise<{ runner: string; ok: boolean; detail: string; testedAt: string }> {
        const { definitions, enrolled } = await this.listDefinitions();
        const def = definitions.find(runner => runner.id === id);
        if (!def) throw new RemoteRunnerError('Runner not found', 404, 'RUNNER_NOT_FOUND');
        const connected = async (runnerId: string): Promise<boolean> => {
            if (!enrolled.some(row => row.id === runnerId && row.state === 'active')) return false;
            if (this.deps.connected) return this.deps.connected(runnerId);
            const { remoteRunnerConnected } = await import('../agents/runtime/remoteRunnerRuntime.js');
            return remoteRunnerConnected(runnerId, this.environment);
        };
        const test = this.deps.testConnection ?? (runner => defaultTestConnection(runner, connected));
        let outcome: { ok: boolean; detail: string };
        try { outcome = await test(def); } catch (error) { outcome = { ok: false, detail: (error as Error).message }; }
        this.capacityCache.delete(id);
        return { runner: id, ...outcome, testedAt: new Date(this.now()).toISOString() };
    }
}

// Commander may print generic parent help and exit zero for an unknown command.
// Require the intended subcommand and an exact option row from its Options block.
// Use POSIX builtins: the runner's non-interactive PATH may contain little else.
const RUNNER_HELP_PROBE = `runner_help_has() {
    runner_help=$("$1" runner "$2" --help 2>/dev/null) || return 1
    printf '%s\\n' "$runner_help" | (
        runner_usage=; runner_options=
        while IFS= read -r runner_line; do
            case "$runner_line" in
                "Usage: propr runner $2"|"Usage: propr runner $2"[[:blank:]]*) runner_usage=1;;
                Options:) runner_options=1;;
                "") runner_options=;;
                [[:blank:]]*)
                    [ -n "$runner_usage" ] && [ -n "$runner_options" ] || continue
                    runner_option=\${runner_line#"\${runner_line%%[![:blank:]]*}"}
                    case "$runner_option" in "$3"|"$3"[[:blank:]]*) exit 0;; esac;;
            esac
        done
        exit 1
    )
};`;

/** The join command and its SSH form for a one-time enrolment token. */
export function runnerJoinInstructions(token: string, expiresAt: string, instanceUrl: string, sshTarget?: string): RunnerJoinInstructions {
    const quoted = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;
    const command = `propr runner join ${quoted(instanceUrl)} --token ${quoted(token)} --no-connect && propr runner install`;
    const target = sshTarget?.trim() && /^[A-Za-z0-9._@:][A-Za-z0-9._@:-]*$/.test(sshTarget.trim()) ? sshTarget.trim() : '<user@host>';
    // Probe the per-user install with its own PATH, but retain the original one if that CLI is stale.
    // Use the chosen path for both preflight commands and keep the enrolment token out of every probe.
    const guidance = 'ProPR: a runner-capable propr CLI is missing from this host\'s non-interactive SSH PATH. Update propr-cli or add its bin directory (and node) to PATH; for nvm, load nvm or add the selected version\'s bin directory.';
    const remote = [
        `unset ${RUNNER_JOIN_TOKEN_ENV};`,
        RUNNER_HELP_PROBE,
        'runner_capable() { [ -f "$1" ] && [ -x "$1" ] && runner_help_has "$1" join --no-connect && runner_help_has "$1" install --system; };',
        'if [ -n "${HOME:-}" ] && (PATH="$HOME/.local/bin:$PATH"; export PATH; runner_capable "$HOME/.local/bin/propr"); then',
        'runner_propr="$HOME/.local/bin/propr"; PATH="$HOME/.local/bin:$PATH"; export PATH;',
        'else',
        'runner_propr=$(command -v propr 2>/dev/null) || runner_propr=;',
        'case "$runner_propr" in /*|"") ;; *) runner_propr="./$runner_propr";; esac;',
        'if ! runner_capable "$runner_propr"; then runner_propr=; fi;',
        'fi;',
        `if [ -z "$runner_propr" ]; then printf '%s\\n' ${quoted(guidance)} >&2; exit 1; fi;`,
        // Keep the token out of the runner argv. The SSH command itself still contains it.
        `${RUNNER_JOIN_TOKEN_ENV}=${quoted(token)} "$runner_propr" runner join ${quoted(instanceUrl)} --no-connect && "$runner_propr" runner install`,
    ].join(' ');
    return { token, expiresAt, instanceUrl, command, sshCommand: `ssh ${target} ${quoted(`/bin/sh -c ${quoted(remote)}`)}` };
}

