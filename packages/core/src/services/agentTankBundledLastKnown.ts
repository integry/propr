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
import { entryCapturedAt, type CachedSnapshot } from './agentTankBundledSnapshot.js';
import { toProprAgent, type AgentStatusResponse } from './agentTankTypes.js';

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

/**
 * Record a successful run. `configured` (provider -> alias) names every account
 * the run covered, measured or not: an account no longer configured, or now
 * configured with different credentials, loses its earlier measurement.
 */
export function recordLastKnown(snapshot: CachedSnapshot, configured: Record<string, string>, now: number): void {
    const next: Record<string, LastKnownEntry> = {};
    const maxAge = lastKnownMaxAgeMs();
    for (const [provider, entry] of Object.entries(entries)) {
        if (configured[provider] === entry.alias && now - entry.measuredAt <= maxAge) next[provider] = entry;
    }
    for (const [provider, status] of Object.entries(snapshot.agents)) {
        const alias = snapshot.aliases[provider] ?? configured[provider];
        if (alias === undefined) continue;
        const measuredAt = entryCapturedAt(snapshot, provider);
        const previous = next[provider];
        if (previous && previous.alias === alias && previous.measuredAt > measuredAt) continue;
        next[provider] = { status, alias, measuredAt };
    }
    entries = next;
    recordedHere = true;
    persist();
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
    recordedHere = false;
    loading = undefined;
}

/** What the Usage display shows in bundled mode: current entries plus the last measurement of every other account. */
export interface BundledUsageView {
    /** ProPR agent name -> status: current where measured, otherwise the last known measurement. */
    agents: Record<string, AgentStatusResponse>;
    /** ProPR agent name -> when its entry was measured (ISO 8601). */
    measuredAt: Record<string, string>;
    /** Agents whose entry is a last known measurement rather than a current one. */
    stale: string[];
    /** Why nothing new was measured, when an entry is stale or there is none at all. */
    detail?: string;
}

/**
 * `current` is the normalized answer of the refresh just made (undefined when
 * it measured nothing). An account it leaves out - skipped for capacity, still
 * running, failed, or past the polling cadence - keeps its last successful
 * measurement for up to a day, marked stale, so the display never blanks
 * because one probe could not run. `issue` is the probe's reason.
 */
export async function buildBundledUsageView(
    current: Record<string, AgentStatusResponse> | undefined, issue: string | undefined,
): Promise<BundledUsageView> {
    const view: BundledUsageView = { agents: {}, measuredAt: {}, stale: [] };
    for (const [provider, entry] of Object.entries(await readLastKnown(Date.now()))) {
        const name = toProprAgent(provider);
        view.agents[name] = { ...entry.status, name: toProprAgent(entry.status.name || provider) };
        view.measuredAt[name] = new Date(entry.measuredAt).toISOString();
        if (!current?.[name]) view.stale.push(name);
    }
    Object.assign(view.agents, current ?? {});
    if (issue && (view.stale.length > 0 || Object.keys(view.agents).length === 0)) view.detail = issue;
    return view;
}
