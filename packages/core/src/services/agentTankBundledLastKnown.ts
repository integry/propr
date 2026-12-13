/**
 * The last successful bundled usage measurement of each account, for display.
 *
 * The bundled cache (`agentTankBundledSnapshot.ts`) answers capacity
 * questions, so it drops a measurement after the remote polling cadence:
 * an expired number must never pass for current capacity. The sidebar has the
 * opposite need. On Fly Machines with a low `PROPR_FLY_MACHINES_MAX` a probe
 * routinely yields to agent runs, and a control-plane restart empties the
 * in-memory cache; hiding the Usage block each time would make it flicker.
 * So each account's last measurement is kept here, with when it was taken, for
 * up to a day, and persisted in Redis so a restart can show it at once. It is
 * shown marked as stale and is never used for capacity decisions.
 */

import logger from '../utils/logger.js';
import { failFastRedisConfig, withFailFastRedis } from '../utils/failFastRedis.js';
import { entryCapturedAt, type CachedSnapshot, type MeasurementProblem } from './agentTankBundledSnapshot.js';
import { isUsableAgentTankStatus, toProprAgent, type AgentStatusResponse } from './agentTankTypes.js';

/** How long a measurement stays on display while no new one arrives. */
export const DEFAULT_LAST_KNOWN_MAX_AGE_MS = 24 * 60 * 60_000;
const REDIS_KEY = 'propr:agent-tank:bundled:last-known';
const FORMAT_VERSION = 1;

export interface LastKnownEntry {
    status: AgentStatusResponse;
    /** The configured account the measurement belongs to. */
    alias: string;
    /** Epoch ms when the measurement was taken. */
    measuredAt: number;
}

/** Where the last-known entries survive a restart; injectable for tests and embedders. */
export interface LastKnownStore {
    load(): Promise<string | null | undefined>;
    save(value: string, ttlMs: number): Promise<void>;
}

export function lastKnownMaxAgeMs(): number {
    const parsed = Number.parseInt(process.env.AGENT_TANK_LAST_KNOWN_MAX_AGE_MS || '', 10);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_LAST_KNOWN_MAX_AGE_MS;
}

/** The instance's Redis; none without a configured Redis (entries then live in memory only). */
export function redisLastKnownStore(env: NodeJS.ProcessEnv = process.env): LastKnownStore | undefined {
    const config = failFastRedisConfig(env);
    if (!config) return;
    return {
        load: () => withFailFastRedis(config, 'Agent Tank last-known usage', client => client.get(REDIS_KEY)),
        save: (value, ttlMs) => withFailFastRedis(config, 'Agent Tank last-known usage', async client => {
            await client.set(REDIS_KEY, value, 'PX', ttlMs);
        }),
    };
}

let entries: Record<string, LastKnownEntry> = {};
/**
 * Provider -> why its latest probe attempt measured nothing usable (its
 * runtime skipped for capacity or failed, or Agent Tank answered with an
 * error). Cleared only once that provider is measured again; until then its
 * row is shown stale even while the capacity cache still holds it.
 */
let problems: Record<string, MeasurementProblem> = {};
/** Whether this process has recorded a measurement itself (it then decides which accounts exist). */
let recordedHere = false;
let loading: Promise<void> | undefined;
let store: LastKnownStore | null | undefined;

function lastKnownStore(): LastKnownStore | undefined {
    if (store === undefined) store = redisLastKnownStore() ?? null;
    return store ?? undefined;
}

function isEntry(value: unknown): value is LastKnownEntry {
    if (!value || typeof value !== 'object') return false;
    const entry = value as Partial<LastKnownEntry>;
    return !!entry.status && typeof entry.status === 'object' && typeof entry.alias === 'string'
        && typeof entry.measuredAt === 'number' && Number.isFinite(entry.measuredAt);
}

function parsePersisted(raw: string | null | undefined): Record<string, LastKnownEntry> {
    if (!raw) return {};
    try {
        const parsed = JSON.parse(raw) as { version?: unknown; entries?: unknown };
        if (parsed?.version !== FORMAT_VERSION || !parsed.entries || typeof parsed.entries !== 'object') return {};
        return Object.fromEntries(Object.entries(parsed.entries as Record<string, unknown>).filter(([, entry]) => isEntry(entry))) as Record<string, LastKnownEntry>;
    } catch {
        return {};
    }
}

/** Seed from the store once per process; a measurement taken here since wins over a persisted one. */
function ensureLoaded(): Promise<void> {
    loading ??= (async () => {
        const persisted = parsePersisted(await lastKnownStore()?.load());
        for (const [provider, entry] of Object.entries(persisted)) {
            const current = entries[provider];
            // Once this process measured, it knows which accounts are configured:
            // a persisted account it no longer has is not brought back.
            if (current ? current.measuredAt < entry.measuredAt && current.alias === entry.alias : !recordedHere) {
                entries[provider] = entry;
            }
        }
    })().catch(error => {
        logger.debug({ error: (error as Error).message }, 'Could not read the last-known Agent Tank usage');
    });
    return loading;
}

function persist(): void {
    const target = lastKnownStore();
    if (!target) return;
    const value = JSON.stringify({ version: FORMAT_VERSION, entries });
    void target.save(value, lastKnownMaxAgeMs()).catch(error => {
        logger.debug({ error: (error as Error).message }, 'Could not persist the last-known Agent Tank usage');
    });
}

/** What a completed refresh measured, and which accounts it could not. */
export interface ProbeOutcome {
    /** Provider -> status of each account this run measured (not entries it retained). */
    agents: Record<string, AgentStatusResponse>;
    /** Provider -> why the runtime of an account this run did not measure produced nothing. */
    unmeasured?: Record<string, MeasurementProblem>;
}

function providerProblem(provider: string, status: AgentStatusResponse): string {
    const reason = status.error || 'it returned no usage data';
    return `Agent Tank could not read ${toProprAgent(provider)} usage: ${reason}`;
}

/** Note accounts a run left unmeasured with a reason; their rows stay stale until they are measured. */
export function noteUnmeasured(unmeasured: Record<string, MeasurementProblem> | undefined): void {
    Object.assign(problems, unmeasured ?? {});
}

/** Why an enabled account no probe could inspect (no readable credential directory) has no new measurement. */
function unreadableCredentialsIssue(aliases: string[]): string {
    return `The credential directory of ${aliases.join(', ')} is not readable right now, so its usage was not measured this time.`;
}

/**
 * Record a completed run against the accounts configured now (`accounts`, see
 * `configuredBundledAccounts`), not against the sources the run could read:
 * an enabled account whose credential directory is temporarily unreadable
 * keeps its last measurement, marked stale with the reason, and only an
 * account disabled, deleted or replaced loses it. Without `accounts` (the
 * configuration could not be read) no account is dropped. Only a usable
 * status replaces an account's last measurement: an error answer keeps the
 * previous one and its time, with the error noted as the account's issue.
 *
 * The persisted entries are loaded first, so the first refresh after a restart
 * merges with them instead of overwriting an account it could not measure.
 */
export async function recordLastKnown(
    snapshot: CachedSnapshot, accounts: ConfiguredAccounts | undefined, now: number, outcome: ProbeOutcome,
): Promise<void> {
    await ensureLoaded();
    const stillConfigured = (provider: string, alias: string) =>
        !accounts || describesConfiguredAccount(provider, alias, accounts);
    const next: Record<string, LastKnownEntry> = {};
    const maxAge = lastKnownMaxAgeMs();
    for (const [provider, entry] of Object.entries(entries)) {
        if (stillConfigured(provider, entry.alias) && now - entry.measuredAt <= maxAge) next[provider] = entry;
    }
    noteUnmeasured(outcome.unmeasured);
    for (const [provider, status] of Object.entries(outcome.agents)) {
        if (isUsableAgentTankStatus(status)) delete problems[provider];
        else problems[provider] = { reason: providerProblem(provider, status), scope: 'provider' };
    }
    if (accounts) {
        for (const [provider, aliases] of Object.entries(accounts.enabled)) {
            if (accounts.selected[provider] === undefined && aliases.length > 0 && !outcome.agents[provider]) {
                problems[provider] = { reason: unreadableCredentialsIssue(aliases), scope: 'provider' };
            }
        }
        problems = Object.fromEntries(Object.entries(problems)
            .filter(([provider]) => (accounts.enabled[provider]?.length ?? 0) > 0));
    }
    for (const [provider, status] of Object.entries(snapshot.agents)) {
        if (!isUsableAgentTankStatus(status)) continue;
        const alias = snapshot.aliases[provider];
        if (alias === undefined || !stillConfigured(provider, alias)) continue;
        const measuredAt = entryCapturedAt(snapshot, provider);
        const previous = next[provider];
        if (previous && previous.alias === alias && previous.measuredAt > measuredAt) continue;
        next[provider] = { status, alias, measuredAt };
    }
    entries = next;
    recordedHere = true;
    persist();
}

/** The outstanding per-account issues, joined; undefined once every account is measured again. */
export function outstandingProbeIssue(): string | undefined {
    const issues = [...new Set(Object.values(problems).map(problem => problem.reason))];
    return issues.length > 0 ? issues.join(' ') : undefined;
}

/** Every account's last measurement within the display limit, seeded from the store after a restart. */
export async function readLastKnown(now: number): Promise<Record<string, LastKnownEntry>> {
    await ensureLoaded();
    const maxAge = lastKnownMaxAgeMs();
    return Object.fromEntries(Object.entries(entries).filter(([, entry]) => now - entry.measuredAt <= maxAge));
}

/** Test and embedding hook: the store to use; `null` for none, `undefined` restores the default. */
export function setLastKnownStore(next: LastKnownStore | null | undefined): void {
    store = next;
    loading = undefined;
}

/** Forget what this process holds, as a restart would; the store keeps its copy. */
export function resetLastKnown(): void {
    entries = {};
    problems = {};
    recordedHere = false;
    loading = undefined;
}

/** The accounts configured now, per provider (see `configuredBundledAccounts`). */
export interface ConfiguredAccounts {
    /** Provider -> the alias a probe inspects now (the first enabled one with usable credentials). */
    selected: Record<string, string>;
    /** Provider -> every enabled alias, whether or not its credentials are readable right now. */
    enabled: Record<string, string[]>;
}

/**
 * Whether a measurement of `alias` still describes `provider`'s configured
 * account. A provider whose probe would inspect another alias has had its
 * account replaced; one with no inspectable alias keeps the measurement only
 * while `alias` is still enabled (its credentials may be unreadable for now).
 */
export function describesConfiguredAccount(provider: string, alias: string, accounts: ConfiguredAccounts): boolean {
    const selected = accounts.selected[provider];
    if (selected !== undefined) return selected === alias;
    return accounts.enabled[provider]?.includes(alias) ?? false;
}

/** What the Usage display shows in bundled mode: current entries plus the last measurement of every other account. */
export interface BundledUsageView {
    /** ProPR agent name -> status: current where measured, otherwise the last known measurement. */
    agents: Record<string, AgentStatusResponse>;
    /** ProPR agent name -> when its entry was measured (ISO 8601). */
    measuredAt: Record<string, string>;
    /** Agents whose entry is a last known measurement rather than a current one. */
    stale: string[];
    /** ProPR agent name -> why that specific stale account could not be measured. */
    staleDetails?: Record<string, string>;
    /** Stale rows whose detail describes the probe, not a provider quota failure. */
    staleProbeOnly?: string[];
    /** Why nothing new was measured, when an entry is stale or there is none at all. */
    detail?: string;
}

/** Drop a reason that another one already contains (a run's issue joins its runtimes' reasons). */
function joinReasons(reasons: Set<string>): string | undefined {
    const kept = [...reasons].filter(reason => ![...reasons].some(other => other !== reason && other.includes(reason)));
    return kept.length > 0 ? kept.join(' ') : undefined;
}

/**
 * `current` is the normalized answer of the refresh just made (undefined when
 * it measured nothing). An account it leaves out - skipped for capacity, still
 * running, failed, or past the polling cadence - keeps its last successful
 * measurement for up to a day, marked stale, so the display never blanks
 * because one probe could not run. So does an account whose latest probe
 * failed or answered with an error, even while the capacity cache still holds
 * an earlier entry for it: only a new measurement makes a row current again.
 * `issue` is the probe's reason; each such account's own reason comes with it.
 *
 * `accounts` is the configuration now: a kept measurement of an account since
 * removed or replaced is not shown, even when no probe has run since the
 * change (after a restart, or while every probe skips or fails). Without it
 * (the configuration could not be read) every kept measurement is shown.
 */
export async function buildBundledUsageView(
    current: Record<string, AgentStatusResponse> | undefined, issue: string | undefined, accounts?: ConfiguredAccounts,
): Promise<BundledUsageView> {
    const view: BundledUsageView = { agents: {}, measuredAt: {}, stale: [] };
    const staleDetails: Record<string, string> = {};
    const staleProbeOnly: string[] = [];
    const reasons = new Set<string>();
    let includeProbeIssue = false;
    const problemOf: Record<string, MeasurementProblem> = Object.fromEntries(
        Object.entries(problems).map(([provider, problem]) => [toProprAgent(provider), problem]));
    const noteStaleReason = (name: string) => {
        const problem = problemOf[name];
        if (problem) {
            staleDetails[name] = problem.reason;
            reasons.add(problem.reason);
            if (problem.scope === 'probe') staleProbeOnly.push(name);
        } else {
            includeProbeIssue = true;
            if (issue) {
                staleDetails[name] = issue;
                staleProbeOnly.push(name);
            }
        }
    };
    for (const [provider, entry] of Object.entries(await readLastKnown(Date.now()))) {
        if (accounts && !describesConfiguredAccount(provider, entry.alias, accounts)) continue;
        const name = toProprAgent(provider);
        view.measuredAt[name] = new Date(entry.measuredAt).toISOString();
        const status = current?.[name];
        if (status && isUsableAgentTankStatus(status) && !problemOf[name]) {
            view.agents[name] = status;
            continue;
        }
        view.agents[name] = { ...entry.status, name: toProprAgent(entry.status.name || provider) };
        view.stale.push(name);
        noteStaleReason(name);
    }
    for (const [name, status] of Object.entries(current ?? {})) {
        if (view.agents[name]) continue;
        view.agents[name] = status;
        if (problemOf[name]) reasons.add(problemOf[name].reason);
    }
    if (Object.keys(view.agents).length === 0) {
        for (const problem of Object.values(problemOf)) reasons.add(problem.reason);
        includeProbeIssue = true;
    }
    if (issue && includeProbeIssue) reasons.add(issue);
    if (Object.keys(staleDetails).length > 0) view.staleDetails = staleDetails;
    if (staleProbeOnly.length > 0) view.staleProbeOnly = staleProbeOnly;
    const detail = joinReasons(reasons);
    if (detail) view.detail = detail;
    return view;
}
