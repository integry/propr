import { loadAgents, loadAgentTankSettings } from '../config/configManager.js';
import path from 'node:path';
import { resolveAgentTankCredentialPath } from '../config/agentConfigPaths.js';
import { bundledProbeTimeoutMs } from './agentTankBundledConfig.js';
import { bindAccountUsageIdentity } from './accountUsageIdentity.js';
import type { AgentConfig } from '../agents/types.js';
import { getEventPublisher } from '../utils/eventPublisher.js';
import { AccountUsageLedger, ACCOUNT_USAGE_FRESH_MS, usageAccount, type AccountUsage, type UsageAccount, type UsageSample } from './accountUsageLedger.js';
import { classifyUsageFailure, describeUsageFailure, type UsageFailure } from './accountUsageFailure.js';
import { windowMetricKey } from './accountUsageDelta.js';
import { normalizeUsageWindows } from './agentTankAccountUsage.js';
import { isCanonicalAgentTankProvider, parseAgentTankStatus, supportsAgentTankUsage, toAgentTankAgent, toProprAgent, type AgentStatusResponse } from './agentTankTypes.js';

type Settings = Awaited<ReturnType<typeof loadAgentTankSettings>>;
interface Source { account: UsageAccount; agent: AgentConfig; settings: Settings; credentialRoot?: string; legacyAgy: boolean }
interface ReadOptions {
  refresh?: boolean; freshMs?: number; waitMs?: number; force?: boolean; afterCall?: boolean; operator?: boolean;
  retryPartial?: (sample: UsageSample) => boolean;
}
const HTTP_BUDGET = 25_000;
const probeBudget = (settings: Settings) => settings.mode === 'bundled' ? bundledProbeTimeoutMs() : HTTP_BUDGET;
const ledger = async () => new AccountUsageLedger((await import('../db/connection.js')).db);

async function resolveSources(settings: Settings): Promise<Source[]> {
  if (settings.mode === 'disabled') return [];
  const agents = await loadAgents();
  // Even a disabled sibling owns its ID. Never borrow its quota.
  const agyClaimed = agents.some(agent => agent.alias === 'agy');
  // Only probe providers with a subscription endpoint. External daemons can
  // still report their own display-only rows through the aggregate /status.
  return agents.filter(agent => agent.enabled && supportsAgentTankUsage(toAgentTankAgent(agent.type))).map(agent => {
    const provider = toAgentTankAgent(agent.type);
    // Replacing an alias or changing its credential store/transport must invalidate its old observations.
    let credentialRoot: string | undefined;
    if (settings.mode === 'bundled') {
      try {
        const root = resolveAgentTankCredentialPath(agent.type, agent.configPath);
        if (root) credentialRoot = path.resolve(root);
      } catch { /* Missing host mapping: do not infer a different provider's credentials. */ }
    }
    const antigravityAlias = settings.mode === 'external' && agent.alias === 'antigravity';
    const legacyAgy = antigravityAlias && provider === 'agy' && !agyClaimed;
    // Invalidate pre-fix observations and fence in-flight fallbacks when a sibling is configured.
    const account = usageAccount(agent.alias, provider, [agent.id, agent.configPath, credentialRoot ?? '', Array.isArray(agent.runtime) ? JSON.stringify(agent.runtime) : agent.runtime ?? process.env.PROPR_AGENT_RUNTIME ?? 'docker',
      settings.mode, settings.mode === 'external' ? settings.url : '',
      ...(antigravityAlias ? [legacyAgy ? 'exact-or-legacy-agy' : 'exact-only'] : [])]);
    return { account, agent, settings, credentialRoot, legacyAgy };
  });
}

export async function configuredUsageHistoryScopes(settings: Settings): Promise<Map<string, string>> {
  return new Map((await resolveSources(settings)).map(({ account }) => [account.alias, account.scope]));
}

async function externalMeasurement(source: Source) {
  const { alias, provider } = source.account;
  const url = source.settings.url.replace(/\/$/, '');
  const signal = AbortSignal.timeout(HTTP_BUDGET);
  // Only an absent endpoint permits a legacy retry, never a transport error,
  // failed authentication or an answer for a different account.
  async function probe(key: string) {
    const refreshed = await fetch(`${url}/refresh/${encodeURIComponent(key)}`, { method: 'POST', signal });
    if (!refreshed.ok) return refreshed.status === 404 ? null : undefined;
    const response = await fetch(`${url}/status/${encodeURIComponent(key)}`, { signal });
    if (!response.ok) return response.status === 404 ? null : undefined;
    const data = await response.json();
    const status = parseAgentTankStatus(data);
    if (!status || status.name !== key) return;
    if (isCanonicalAgentTankProvider(data) && typeof data.provider === 'string'
        && toAgentTankAgent(data.provider) !== provider) return;
    return { ...status, name: alias };
  }
  const exact = await probe(alias);
  return exact === null && source.legacyAgy ? probe('agy') : exact;
}

async function measure(source: Source, options: ReadOptions, lastSuccessAt?: number): Promise<UsageSample | UsageFailure | undefined> {
  const { agent, account, settings } = source;
  const status = settings.mode === 'bundled'
    ? await (await import('./agentTankBundledRunner.js')).probeBundledUsageAccount(agent, options.operator, lastSuccessAt)
    : await externalMeasurement(source);
  if (status?.error && settings.mode === 'bundled' && account.provider === 'claude') return classifyUsageFailure(status.error);
  if (!status || status.error || status.isRefreshing || !status.lastUpdated) return;
  const captured = new Date(status.lastUpdated);
  if (!Number.isFinite(captured.getTime())) return;
  const windows = normalizeUsageWindows(status, account.provider, captured);
  return { measuredAt: captured.getTime(), windows };
}

async function readFromStore(source: Source, options: ReadOptions): Promise<AccountUsage> {
  const start = performance.now();
  const store = await ledger();
  const cached = await store.read(source.account, options.freshMs);
  if (options.refresh === false) return cached;
  const retryPartial = !options.force && cached.state === 'fresh' && !!cached.sample && !!options.retryPartial?.(cached.sample);
  if (!options.force && cached.state === 'fresh' && !retryPartial) return cached;
  const lastSuccessAt = cached.state === 'error' ? undefined : cached.sample?.measuredAt;
  return store.refresh(source.account, () => measure(source, options, lastSuccessAt), {
    retryPartial, operator: options.operator, force: options.force, afterCall: options.afterCall, freshMs: options.freshMs, waitMs: options.waitMs === undefined ? undefined : Math.max(0, options.waitMs - (performance.now() - start)),
    onSettled: async () => {
      try {
        const sample = await store.read(source.account);
        if (sample.state === 'fresh') {
          const { recordAgentTankUsageHistory } = await import('./agentTankUsageHistory.js');
          await recordAgentTankUsageHistory({ [source.account.alias]: accountUsageStatus(sample) });
        }
      } finally { await getEventPublisher().publishUsageUpdate(); }
    },
  });
}

async function readSource(source: Source, options: ReadOptions): Promise<AccountUsage> {
  try { return await readFromStore(source, options); }
  catch { return { account: source.account, state: 'error' }; }
}

export async function readAccountUsageForAlias(alias: string, options: ReadOptions = {}): Promise<AccountUsage | undefined> {
  const start = performance.now();
  const settings = await loadAgentTankSettings();
  const source = (await resolveSources(settings)).find(s => s.account.alias === alias);
  if (!source) return;
  // Execution and failover cannot requeue: allow the transport's full probe budget
  // unless the caller has a shorter deadline (e.g. queue preflight).
  const waitMs = options.waitMs ?? probeBudget(settings);
  const result = await readSource(source, { ...options, waitMs: Math.max(0, waitMs - (performance.now() - start)) });
  // A concurrent account edit must not release a sample for its former credentials to an admission reader.
  if (!options.waitMs && options.refresh === false) return result;
  const current = (await resolveSources(await loadAgentTankSettings())).find(s => s.account.alias === alias);
  return current?.account.scope === result.account.scope ? result : current && { account: current.account, state: 'unknown' };
}

export function accountUsageStatus(result: AccountUsage, credentialRoot?: string): AgentStatusResponse {
  const status: AgentStatusResponse = { name: result.account.alias, accountProvider: toProprAgent(result.account.provider),
    accountState: result.state, usage: {}, windows: result.sample?.windows ?? [],
    ...(result.sample && { lastUpdated: new Date(result.sample.measuredAt).toISOString() }),
    ...(result.state === 'error' && { error: describeUsageFailure(result.failure, result.retryAt) }) };
  return bindAccountUsageIdentity(status, result.account.scope, credentialRoot);
}

/** Normal reads return immediately; competing workers join the same SQLite-fenced account refresh. */
export async function readAccountUsageForDisplay(settings: Settings, refresh: boolean): Promise<Record<string, AgentStatusResponse> | undefined> {
  const sources = await resolveSources(settings);
  if (!sources.length) return;
  const entries: [string, AgentStatusResponse][] = [];
  const deadline = performance.now() + probeBudget(settings);
  let next = 0;
  async function visit() {
    while (next < sources.length) {
      const source = sources[next++], remaining = deadline - performance.now();
      const result = await readSource(source, { refresh: !refresh || remaining > 0, force: refresh, operator: refresh,
        freshMs: ACCOUNT_USAGE_FRESH_MS, waitMs: refresh ? Math.max(0, remaining) : 0 });
      entries.push([source.account.alias, accountUsageStatus(result, source.credentialRoot)]);
    }
  }
  await Promise.all([visit(), visit()]);
  return Object.fromEntries(entries);
}

/** Compatibility shape for task delta accounting. This does not rebase reset times or mix model scopes. */
export function accountDeltaStatus(result: AccountUsage): AgentStatusResponse {
  if (result.state !== 'fresh' || !result.sample) throw new Error('Agent Tank refresh timed out: no fresh measurement for this account');
  const status = accountUsageStatus(result);
  status.usage = Object.fromEntries(result.sample.windows.map(w => [
    windowMetricKey(w), { [result.account.provider === 'claude' ? 'percent' : 'percentUsed']: w.used_percent,
      ...(w.resets_in_seconds !== null && { resetsInSeconds: w.resets_in_seconds }) },
  ]));
  return status;
}
