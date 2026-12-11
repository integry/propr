/**
 * The ledger's Redis keys and its read-only views (metrics, holders per alias,
 * per runner and per parent). Every runner's holders live in the same hash.
 */
import { createHash } from 'node:crypto';
import type { AdmissionRedis } from './agentRunAdmission.js';

const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');

export function agentAdmissionKeys(instance: string): [string, string, string, string] {
    const scope = sha256(instance);
    return [`propr:agent-admission:{${scope}}:holders`, `propr:agent-admission:{${scope}}:config`, `propr:agent-admission:{${scope}}:waiting`, `propr:agent-admission:{${scope}}:parents`];
}

/** Hash of `runner id -> runner identity` beside the admission keys (same hash
 * tag). Each runner registers its identity once, after confirming no execution
 * of the instance survives on it; an acquire on a runner whose current identity
 * differs is refused, so two Docker runners on different daemons share one
 * ledger without a daemon conflict. */
export function agentAdmissionRunnersKey(instance: string): string {
    return `${agentAdmissionKeys(instance)[0].replace(/:holders$/, '')}:runners`;
}

/** Sorted set beside the admission keys (same hash tag) of a runner's
 * provider resources that occupy its capacity without an admission holder:
 * Fly build Machines and Machines kept past their run. Members are resource
 * names scored by their lease deadline (Redis time, ms); the owning process
 * renews them. Every entry counts, expired or not: an expired entry (its owner
 * stopped) is adopted by another worker, which renews it and removes it only
 * once the provider confirms the resource gone (`AgentRunnerUsage.reconcile`).
 * The admission acquire counts the entries against the runner limit, so every
 * worker sees them. */
export function agentAdmissionRunnerUsageKey(instance: string, runner: string): string {
    return `${agentAdmissionKeys(instance)[0].replace(/:holders$/, '')}:usage:${runner}`;
}

/** Hash beside a runner's usage set (same hash tag) of `member -> JSON { scope, token }`: the provider scope the
 * entry's resource lives in (the Fly app), which is the only place its absence can be confirmed, and the fencing
 * token of the entry's current owner, which renewal, removal and the pre-create confirmation require. */
export function agentAdmissionRunnerUsageOwnersKey(instance: string, runner: string): string {
    return `${agentAdmissionRunnerUsageKey(instance, runner)}:owners`;
}

/** Hash of `token -> JSON detail` beside the admission keys (same hash tag): the
 * alias, runner, task and wait reason of each waiting or admitted token, which
 * the bare waiting-set members and the holder records do not carry. Read by
 * `readAgentRunAdmissionSnapshot`, which also removes entries of tokens that are
 * gone. Never read by the admission decision itself. */
export function agentAdmissionDetailsKey(instance: string): string {
    return `${agentAdmissionKeys(instance)[0].replace(/:holders$/, '')}:details`;
}

interface HolderRecord { state: 'reserved' | 'running' | 'draining' | 'recovering'; alias?: string; runner?: string; id?: string; parent?: string; depth?: number; shared?: boolean; runnerShared?: boolean; scope?: string }
async function holderRecords(client: Pick<AdmissionRedis, 'hgetall'>, instance: string): Promise<Array<[string, HolderRecord]>> {
    return Object.entries(await client.hgetall(agentAdmissionKeys(instance)[0])).map(([token, value]) => [token, JSON.parse(value) as HolderRecord]);
}

/** Holders and waiters of one runner. `holders` counts every holder executing on it, nested ones included. */
export interface AgentAdmissionRunnerCounts { holders: number; waiting: number }

/** `nested` counts executions charged under a parent's reservation; each is
 * also counted in its own state. `draining` parents finished but keep their
 * slot until their nested executions end. `runners` has the holders and the
 * waiters of each runner (a waiter whose runner is not recorded yet is
 * counted in `waiting` only). */
export async function agentAdmissionMetrics(client: AdmissionRedis, instance: string) {
    const [, , waiting] = agentAdmissionKeys(instance);
    await client.zremrangebyscore(waiting, '-inf', Date.now());
    const counts = { waiting: await client.zcard(waiting), reserved: 0, running: 0, draining: 0, recovering: 0, nested: 0 };
    const runners = new Map<string, AgentAdmissionRunnerCounts>();
    const runner = (id: string) => { let entry = runners.get(id); if (!entry) runners.set(id, entry = { holders: 0, waiting: 0 }); return entry; };
    const holders = await holderRecords(client, instance);
    const holding = new Set(holders.map(([token]) => token));
    for (const [, record] of holders) {
        counts[record.state]++;
        if (record.parent) counts.nested++;
        if (record.runner) runner(record.runner).holders++;
    }
    const waiters = (await client.zrangebyscore(waiting, `(${Date.now()}`, '+inf')).filter(token => !holding.has(token));
    if (waiters.length) {
        const details = await client.hgetall(agentAdmissionDetailsKey(instance));
        for (const token of waiters) {
            const id = details[token] ? (JSON.parse(details[token]) as { runner?: string }).runner : undefined;
            if (id) runner(id).waiting++;
        }
    }
    return { ...counts, runners: Object.fromEntries(runners) as Record<string, AgentAdmissionRunnerCounts> };
}

/** Holder count per direct agent alias, every state included: a recovering
 * holder occupies its alias until removal is confirmed. Holders without an
 * alias (pre-upgrade records, exempt launches) appear under no alias. A nested
 * execution on its parent's alias is charged under the parent's slot and is
 * not counted here; see agentAdmissionNestedHolders. With `byRunner`, each
 * alias's count is split by the runner its holders execute on. */
export async function agentAdmissionAliasHolders(client: Pick<AdmissionRedis, 'hgetall'>, instance: string): Promise<Record<string, number>>;
export async function agentAdmissionAliasHolders(client: Pick<AdmissionRedis, 'hgetall'>, instance: string, options: { byRunner: true }): Promise<Record<string, Record<string, number>>>;
export async function agentAdmissionAliasHolders(client: Pick<AdmissionRedis, 'hgetall'>, instance: string, options?: { byRunner: true }) {
    // Maps, so an alias such as `constructor` never reads an inherited property.
    const counts = new Map<string, number>();
    const byRunner = new Map<string, Map<string, number>>();
    for (const [, { alias, shared, runner }] of await holderRecords(client, instance)) {
        if (!alias || shared) continue;
        counts.set(alias, (counts.get(alias) ?? 0) + 1);
        const runners = byRunner.get(alias) ?? new Map<string, number>();
        byRunner.set(alias, runners);
        runners.set(runner ?? '', (runners.get(runner ?? '') ?? 0) + 1);
    }
    if (options?.byRunner) return Object.fromEntries([...byRunner].map(([alias, runners]) => [alias, Object.fromEntries(runners)]));
    return Object.fromEntries(counts);
}

/** Holder count per runner, every state included: what each runner's limit is
 * compared with. A nested execution on its parent's runner is charged under
 * the parent's runner slot and is not counted. */
export async function agentAdmissionRunnerHolders(client: Pick<AdmissionRedis, 'hgetall'>, instance: string): Promise<Record<string, number>> {
    const counts = new Map<string, number>();
    for (const [, { runner, runnerShared }] of await holderRecords(client, instance)) {
        if (runner && !runnerShared) counts.set(runner, (counts.get(runner) ?? 0) + 1);
    }
    return Object.fromEntries(counts);
}

export interface AgentAdmissionNestedHolder {
    /** First 8 characters of the parent's holder token (never the full token). */
    parent: string;
    parentAlias?: string;
    parentRunner?: string;
    parentState: HolderRecord['state'] | 'missing';
    nested: Array<{ alias?: string; runner?: string; state: HolderRecord['state']; chargedUnderParent: boolean; containerId?: string }>;
}

/** Each parent holder with the nested executions charged under it, for diagnostics. */
export async function agentAdmissionNestedHolders(client: AdmissionRedis, instance: string): Promise<AgentAdmissionNestedHolder[]> {
    const records = new Map(await holderRecords(client, instance));
    const parents = new Map<string, AgentAdmissionNestedHolder>();
    for (const record of records.values()) {
        if (!record.parent) continue;
        const parent = records.get(record.parent);
        const entry = parents.get(record.parent) ?? {
            parent: record.parent.slice(0, 8), ...(parent?.alias ? { parentAlias: parent.alias } : {}),
            ...(parent?.runner ? { parentRunner: parent.runner } : {}), parentState: parent?.state ?? 'missing', nested: [],
        };
        parents.set(record.parent, entry);
        entry.nested.push({
            ...(record.alias ? { alias: record.alias } : {}), ...(record.runner ? { runner: record.runner } : {}), state: record.state,
            chargedUnderParent: Boolean(record.shared), ...(record.id ? { containerId: record.id } : {}),
        });
    }
    return [...parents.values()];
}

