import { loadAgents, loadAgentTankSettings } from '../config/configManager.js';
import path from 'node:path';
import { resolveConfigPath, resolveCodexConfigPath } from '../config/agentConfigPaths.js';
import { bindAccountUsageIdentity } from './accountUsageIdentity.js';
import type { AgentConfig } from '../agents/types.js';
import { getEventPublisher } from '../utils/eventPublisher.js';
import { AccountUsageLedger, ACCOUNT_USAGE_FRESH_MS, usageAccount, type AccountUsage, type UsageAccount, type UsageSample } from './accountUsageLedger.js';
import { windowMetricKey } from './accountUsageDelta.js';
import { normalizeUsageWindows } from './agentTankAccountUsage.js';
import { isCanonicalAgentTankProvider, parseAgentTankStatus, toAgentTankAgent, toProprAgent, type AgentStatusResponse } from './agentTankTypes.js';

type Settings = Awaited<ReturnType<typeof loadAgentTankSettings>>;
interface Source { account: UsageAccount; agent: AgentConfig; settings: Settings; credentialRoot?: string }
interface ReadOptions { refresh?: boolean; freshMs?: number; waitMs?: number; force?: boolean; afterCall?: boolean; operator?: boolean }
const SUPPORTED = new Set(['claude', 'agy', 'codex']);
const HTTP_BUDGET = 25_000;
const ledger = async () => new AccountUsageLedger((await import('../db/connection.js')).db);

async function resolveSources(settings: Settings): Promise<Source[]> {
  if (settings.mode === 'disabled') return [];
  const agents = await loadAgents();
  return agents.filter(agent => agent.enabled && (settings.mode === 'external' || SUPPORTED.has(toAgentTankAgent(agent.type)))).map(agent => {
    const provider = toAgentTankAgent(agent.type);
    // Replacing an alias or changing its credential store/transport must invalidate its old observations.
    let credentialRoot: string | undefined;
    if (settings.mode === 'bundled') {
      try { credentialRoot = path.resolve(agent.type === 'codex' ? resolveCodexConfigPath(agent.configPath) : resolveConfigPath(agent.configPath)); }
      catch { /* Missing host mapping: do not infer a different provider's credentials. */ }
    }
    const account = usageAccount(agent.alias, provider, [agent.id, agent.configPath, credentialRoot ?? '', agent.runtime ?? process.env.PROPR_AGENT_RUNTIME ?? 'docker',
      settings.mode, settings.mode === 'external' ? settings.url : '']);
    return { account, agent, settings, credentialRoot };
  });
}

export async function configuredUsageHistoryScopes(settings: Settings): Promise<Map<string, string>> {
  return new Map((await resolveSources(settings)).map(({ account }) => [account.alias, account.scope]));
}

async function externalMeasurement(source: Source) {
  const alias = source.account.alias;
  // Only the built-in antigravity alias is translated. Custom aliases are never mapped to a sibling account.
  const key = alias === 'antigravity' ? 'agy' : alias;
  const url = source.settings.url.replace(/\/$/, '');
  const signal = AbortSignal.timeout(HTTP_BUDGET);
  const refreshed = await fetch(`${url}/refresh/${encodeURIComponent(key)}`, { method: 'POST', signal });
  if (!refreshed.ok) return;
  const response = await fetch(`${url}/status/${encodeURIComponent(key)}`, { signal });
  if (!response.ok) return;
  const data = await response.json();
  // Missing identity is not evidence that the daemon answered for the requested account.
  const status = parseAgentTankStatus(data);
  if (!status) return;
  const id = isCanonicalAgentTankProvider(data) ? data.id : status.name;
  if (id !== key && id !== alias) return;
  if (isCanonicalAgentTankProvider(data) && typeof data.provider === 'string'
      && toAgentTankAgent(data.provider) !== source.account.provider) return;
  return { ...status, name: alias };
}

async function measure(source: Source, options: ReadOptions): Promise<UsageSample | undefined> {
  const { agent, account, settings } = source;
  const status = settings.mode === 'bundled'
    ? await (await import('./agentTankBundledRunner.js')).probeBundledUsageAccount(agent, options.operator)
    : await externalMeasurement(source);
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
  if (options.refresh === false || (!options.force && cached.state === 'fresh')) return cached;
  return store.refresh(source.account, () => measure(source, options), {
    force: options.force, afterCall: options.afterCall, freshMs: options.freshMs, waitMs: options.waitMs === undefined ? undefined : Math.max(0, options.waitMs - (performance.now() - start)),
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
  const result = await readSource(source, { ...options, waitMs: options.waitMs === undefined ? undefined : Math.max(0, options.waitMs - (performance.now() - start)) });
  // A concurrent account edit must not release a sample for its former credentials to an admission reader.
  if (!options.waitMs && options.refresh === false) return result;
  const current = (await resolveSources(await loadAgentTankSettings())).find(s => s.account.alias === alias);
  return current?.account.scope === result.account.scope ? result : current && { account: current.account, state: 'unknown' };
}

export function accountUsageStatus(result: AccountUsage, credentialRoot?: string): AgentStatusResponse {
  const status: AgentStatusResponse = { name: result.account.alias, accountProvider: toProprAgent(result.account.provider),
    accountState: result.state, usage: {}, windows: result.sample?.windows ?? [],
    ...(result.sample && { lastUpdated: new Date(result.sample.measuredAt).toISOString() }),
    ...(result.state === 'error' && { error: 'The latest usage probe did not return a valid measurement for this account.' }) };
  return bindAccountUsageIdentity(status, result.account.scope, credentialRoot);
}

/** Normal reads return immediately; competing workers join the same SQLite-fenced account refresh. */
export async function readAccountUsageForDisplay(settings: Settings, refresh: boolean): Promise<Record<string, AgentStatusResponse> | undefined> {
  const sources = await resolveSources(settings);
  if (!sources.length) return;
  const entries: [string, AgentStatusResponse][] = [];
  const budget = settings.mode === 'bundled' ? Number(process.env.AGENT_TANK_BUNDLED_TIMEOUT_MS) || 120_000 : HTTP_BUDGET;
  const deadline = performance.now() + Math.max(0, budget);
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
