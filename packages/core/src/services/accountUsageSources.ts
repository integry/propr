import { createProviderAccountFingerprint } from './providerAccountFingerprint.js';
import { loadAgents, loadAgentTankSettings } from '../config/configManager.js';
import { guardUsageResult, changedUsageResults, type UsageReadGuard } from './accountUsageReadGuard.js';
import { readUsageConfigSnapshot } from './accountUsageConfigSnapshot.js';
import { captureClaudeUsageRenewal, bindUsageRenewal, type ClaudeUsageFile } from './accountUsageClaudeRenewal.js';
import { configuredClaudeProbeToken } from './agentTankClaudeOAuthSelection.js';
import { usageCredentialIdentity, usageCredentialMatchesSnapshot, usageCredentialRoot, usageCredentialStillCurrent, usageRevisionKey } from './accountUsageCredentialIdentity.js';
import { bundledProbeTimeoutMs } from './agentTankBundledConfig.js';
import { bindAccountUsageIdentity } from './accountUsageIdentity.js';
import type { AgentConfig } from '../agents/types.js';
import { getEventPublisher } from '../utils/eventPublisher.js';
import { AccountUsageLedger, ACCOUNT_USAGE_FRESH_MS, usageAccount, type AccountUsage, type UsageAccount, type UsageSample, type UsageMeasurement } from './accountUsageLedger.js';
import { classifyUsageFailure, describeUsageFailure } from './accountUsageFailure.js';
import { windowMetricKey } from './accountUsageDelta.js';
import { normalizeUsageWindows } from './agentTankAccountUsage.js';
import { isCanonicalAgentTankProvider, parseAgentTankStatus, supportsAgentTankUsage, toAgentTankAgent, toProprAgent, type AgentStatusResponse } from './agentTankTypes.js';

type Settings = Awaited<ReturnType<typeof loadAgentTankSettings>>;
import type { BundledUsageProof } from './agentTankBundledProof.js';

interface Source { guard?: UsageReadGuard; claudeFile?: ClaudeUsageFile; account: UsageAccount; agent: AgentConfig; settings: Settings; credentialRoot?: string; credentialIdentity?: string; credentialProbe?: string; credentialProof?: BundledUsageProof; unverified?: boolean; legacyAgy: boolean }
interface ReadOptions {
  refresh?: boolean; freshMs?: number; waitMs?: number; force?: boolean; afterCall?: boolean; operator?: boolean;
  retryPartial?: (sample: UsageSample) => boolean;
}
const HTTP_BUDGET = 25_000;
const probeBudget = (settings: Settings) => settings.mode === 'bundled' ? bundledProbeTimeoutMs() : HTTP_BUDGET;
const ledger = async () => new AccountUsageLedger((await import('../db/connection.js')).db);
// An ordered list is persisted in separate snapshots. Keep the same value
// (and runner preference order) in both the read guard and the quota scope.
const usageRuntimeKey = (runtime: AgentConfig['runtime']) => Array.isArray(runtime) ? JSON.stringify(runtime) : runtime;

function matchesUsageConfig(current: AgentConfig | undefined, previous: AgentConfig, explicit?: string): boolean {
  return !!current?.enabled && current.alias === previous.alias && current.type === previous.type
    && Array.isArray(current.runtime) === Array.isArray(previous.runtime)
    && usageRuntimeKey(current.runtime) === usageRuntimeKey(previous.runtime)
    && current.configPath === previous.configPath && (current.type !== 'claude' || configuredClaudeProbeToken(current) === explicit);
}

function sourceGuard(agent: AgentConfig, explicit: string | undefined, pin: Awaited<ReturnType<typeof usageCredentialIdentity>> | undefined,
  latest: Awaited<ReturnType<typeof readUsageConfigSnapshot>> | undefined): UsageReadGuard | undefined {
  const key = pin && usageRevisionKey(pin);
  if (!pin || !key || !latest) return;
  const guard: UsageReadGuard = { key, matches: snapshot => matchesUsageConfig(snapshot.agents.get(agent.id), agent, explicit)
    && usageCredentialMatchesSnapshot(pin, snapshot.revisions) };
  return guard.matches(latest) ? guard : undefined;
}

async function resolveSources(settings: Settings, alias?: string): Promise<Source[]> {
  if (settings.mode === 'disabled') return [];
  const agents = await loadAgents({ fresh: true });
  // Even a disabled sibling owns its ID. Never borrow its quota.
  const agyClaimed = agents.some(agent => agent.alias === 'agy');
  // Only probe providers with a subscription endpoint. External daemons can
  // still report their own display-only rows through the aggregate /status.
  const selected = agents.filter(agent => agent.enabled && (!alias || agent.alias === alias) && supportsAgentTankUsage(toAgentTankAgent(agent.type)));
  const bindings = await Promise.all(selected.map(async agent => {
    const credentialRoot = settings.mode === 'bundled' ? usageCredentialRoot(agent) : undefined;
    const explicit = agent.type === 'claude' ? configuredClaudeProbeToken(agent) : undefined;
    const credential = settings.mode === 'bundled' ? await usageCredentialIdentity(agent, credentialRoot).catch(() => undefined) : undefined;
    return { agent, credentialRoot, credential, explicit };
  }));
  // At this barrier even an alias whose own derivation finished first must
  // still match its original source. None of these checks reruns the KDF.
  const verified = await Promise.all(bindings.map(async ({ credential }) => !!credential && await usageCredentialStillCurrent(credential)));
  // Read agent settings and all durable login revisions in one database snapshot.
  // After that last await, recheck every local file mark without yielding to a sibling.
  const keys = bindings.flatMap(({ credential }, i) => credential && verified[i] ? usageRevisionKey(credential) ?? [] : []);
  const latest = keys.length ? await readUsageConfigSnapshot(keys).catch(() => undefined) : undefined;
  return bindings.map(({ agent, credentialRoot, credential: candidate, explicit }, index) => {
    const provider = toAgentTankAgent(agent.type);
    const guard = verified[index] ? sourceGuard(agent, explicit, candidate, latest) : undefined;
    const credential = guard && candidate;
    const unverified = settings.mode === 'bundled' && !credential;
    const antigravityAlias = settings.mode === 'external' && agent.alias === 'antigravity';
    const legacyAgy = antigravityAlias && provider === 'agy' && !agyClaimed;
    // Invalidate pre-fix observations and fence in-flight fallbacks when a sibling is configured.
    const account = usageAccount(agent.alias, provider, [agent.id, agent.configPath, credentialRoot ?? '', usageRuntimeKey(agent.runtime) ?? process.env.PROPR_AGENT_RUNTIME ?? 'docker',
      settings.mode, settings.mode === 'external' ? settings.url : '',
      ...(credential ? [credential.scope] : unverified ? ['unverified-credential'] : []),
      ...(antigravityAlias ? [legacyAgy ? 'exact-or-legacy-agy' : 'exact-only'] : [])]);
    return { guard, account, agent, settings, claudeFile: credential?.claudeFile, credentialRoot, credentialIdentity: credential?.scope, credentialProbe: credential?.probe, credentialProof: credential?.proof, unverified, legacyAgy };
  });
}

export async function configuredUsageHistoryScopes(settings: Settings): Promise<Map<string, string>> {
  const sources = await resolveSources(settings);
  const store = sources.length && settings.mode === 'bundled' ? await ledger() : undefined;
  const scoped = await Promise.all(sources.map(async ({ account, unverified }) => {
    const withheld = unverified || (await store?.read(account))?.identityUnverified;
    return [account.alias, usageViewScope(account, withheld)] as const;
  }));
  const view = new Map(scoped);
  for (const source of sources) guardUsageResult(view, source.account.alias, source.guard);
  const changed = await changedUsageResults([view]);
  for (const { account } of sources) if (changed.has(account.alias)) view.set(account.alias, usageViewScope(account, true));
  return view;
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

async function currentProbeSource(source: Source): Promise<Source | undefined> {
  const settings = await loadAgentTankSettings({ fresh: true });
  const [current] = await resolveSources(settings, source.account.alias);
  return current;
}

const matchesProbe = (source: Source, current: Source | undefined): boolean =>
  !current?.unverified && current?.account.scope === source.account.scope && current.credentialProbe === source.credentialProbe;

async function settleProbeRotation(source: Source, options: ReadOptions, lastSuccessAt: number | undefined, mayRetry: boolean): Promise<UsageMeasurement> {
  const current = await currentProbeSource(source);
  if (!current || current.account.scope !== source.account.scope) {
    // A changed scope starts its own observation and must never commit to the
    // old claim. Ask connected views to refresh even though this probe discards.
    void getEventPublisher().publishUsageUpdate({ accountChanged: true }).catch(() => undefined);
    return 'discarded';
  }
  if (mayRetry && !current.unverified && current.credentialProbe !== source.credentialProbe) {
    return measure(current, options, lastSuccessAt, false);
  }
  // The host changed, but the backend did not see a corresponding input; it
  // cannot safely retain the old numbers or re-probe the stale mounted file.
  return 'identity_unverified';
}

async function scopedProbe(source: Source, options: ReadOptions, lastSuccessAt?: number): Promise<AgentStatusResponse | null | undefined> {
  const { agent, settings } = source;
  const probe = async () => settings.mode === 'bundled'
    ? (await import('./agentTankBundledRunner.js')).probeBundledUsageAccount(agent, options.operator, lastSuccessAt, source.credentialProof ?? null)
    : externalMeasurement(source);
  if (!source.claudeFile) return probe();
  const { result, capture } = await captureClaudeUsageRenewal(source.claudeFile, probe);
  if (!capture.advanced) return result;
  const current = (await currentProbeSource(source))?.claudeFile;
  const bound = await bindUsageRenewal(capture, current).catch(() => false);
  return { name: agent.alias, usage: {}, ...(bound ? { credentialProbeAdvanced: true } : { identityUnverified: true }) };
}

async function measure(source: Source, options: ReadOptions, lastSuccessAt?: number, mayRetry = true): Promise<UsageMeasurement> {
  const { account, settings } = source;
  if (!matchesProbe(source, await currentProbeSource(source))) return 'discarded';
  const status = await scopedProbe(source, options, lastSuccessAt);
  if (status?.credentialProbeAdvanced) return settleProbeRotation(source, options, lastSuccessAt, mayRetry);
  if (!matchesProbe(source, await currentProbeSource(source))) return 'discarded';
  if (status?.identityUnverified) return 'identity_unverified';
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
        if ((await currentProbeSource(source))?.account.scope !== source.account.scope) return;
        const sample = await store.read(source.account);
        if (sample.state === 'fresh') {
          const { recordAgentTankUsageHistory } = await import('./agentTankUsageHistory.js');
          await recordAgentTankUsageHistory({ [source.account.alias]: accountUsageStatus(sample) });
        }
      } finally { await getEventPublisher().publishUsageUpdate(); }
    },
  });
}

const UNVERIFIED_USAGE_IDENTITY = 'ProPR can’t verify the active account from this credential store.';
function unknownUsage(source: Source): AccountUsage {
  return { account: source.account, state: 'unknown', ...(source.unverified ? { identityUnverified: true } : {}) };
}

async function readSource(source: Source, options: ReadOptions): Promise<AccountUsage> {
  if (source.unverified) return unknownUsage(source);
  try { return await readFromStore(source, options); }
  catch { return { account: source.account, state: 'error' }; }
}

// Read-boundary provenance, never serialized with status or ledger records.
const verifiedBundledReads = new WeakMap<AccountUsage, string>();
export function verifiedBundledUsageScope(usage: AccountUsage): string | undefined {
  return verifiedBundledReads.has(usage) ? usage.account.scope : undefined;
}

export function verifiedBundledUsageIdentity(usage: AccountUsage): string | undefined {
  const identity = verifiedBundledReads.get(usage);
  return identity && createProviderAccountFingerprint()?.('tank-proof', identity);
}

export async function readAccountUsageForAlias(alias: string, options: ReadOptions = {}): Promise<AccountUsage | undefined> {
  const start = performance.now();
  const settings = await loadAgentTankSettings({ fresh: true });
  const [source] = await resolveSources(settings, alias);
  if (!source) return;
  // Execution and failover cannot requeue: allow the transport's full probe budget
  // unless the caller has a shorter deadline (e.g. queue preflight).
  const waitMs = options.waitMs ?? probeBudget(settings);
  const result = await readSource(source, { ...options, waitMs: Math.max(0, waitMs - (performance.now() - start)) });
  // A concurrent account edit must not release a sample for its former credentials to an admission reader.
  const [current] = await resolveSources(await loadAgentTankSettings({ fresh: true }), alias);
  if (!current || current.account.scope !== result.account.scope) return current && unknownUsage(current);
  if (current.settings.mode === 'bundled' && current.guard && current.credentialIdentity && !current.unverified && !result.identityUnverified) verifiedBundledReads.set(result, current.credentialIdentity);
  return result;
}

function usageViewScope(account: UsageAccount, unverified?: boolean): string {
  return unverified ? usageAccount(account.alias, account.provider, [account.scope, 'identity-unverified']).scope : account.scope;
}

export function accountUsageStatus(result: AccountUsage, credentialRoot?: string): AgentStatusResponse {
  const status: AgentStatusResponse = { name: result.account.alias, accountProvider: toProprAgent(result.account.provider),
    accountState: result.state, usage: {}, windows: result.sample?.windows ?? [],
    ...(result.sample && { lastUpdated: new Date(result.sample.measuredAt).toISOString() }),
    ...(result.state === 'error' && { error: describeUsageFailure(result.failure, result.retryAt) }),
    ...(result.identityUnverified && { identityUnverified: true, error: UNVERIFIED_USAGE_IDENTITY }) };
  if (result.operatorRefreshVerified) Object.defineProperty(status, 'operatorRefreshVerified', { value: true });
  return bindAccountUsageIdentity(status, usageViewScope(result.account, result.identityUnverified),
    result.identityUnverified ? undefined : credentialRoot);
}

/** Normal reads return immediately; competing workers join the same SQLite-fenced account refresh. */
export async function readAccountUsageForDisplay(settings: Settings, refresh: boolean, cacheOnly = false): Promise<Record<string, AgentStatusResponse> | undefined> {
  const sources = await resolveSources(settings);
  if (!sources.length) return;
  const results = new Map<string, AccountUsage>();
  const deadline = performance.now() + probeBudget(settings);
  let next = 0;
  async function visit() {
    while (next < sources.length) {
      const source = sources[next++], remaining = deadline - performance.now();
      const result = await readSource(source, { refresh: !cacheOnly && (!refresh || remaining > 0), force: refresh, operator: refresh,
        freshMs: ACCOUNT_USAGE_FRESH_MS, waitMs: refresh ? Math.max(0, remaining) : 0 });
      results.set(source.account.alias, result);
    }
  }
  await Promise.all([visit(), visit()]);
  const current = await resolveSources(await loadAgentTankSettings({ fresh: true }));
  return Object.fromEntries(current.map(source => {
    const reading = results.get(source.account.alias);
    if (reading?.account.scope === source.account.scope) {
      const row = accountUsageStatus(reading, source.credentialRoot);
      return [source.account.alias, guardUsageResult(row, source.account.alias, source.guard)];
    }
    // The operator changed accounts during a long read. Show no measurement
    // for the new scope and enqueue its normal non-blocking refresh.
    if (!cacheOnly) void readSource(source, { waitMs: 0 });
    return [source.account.alias, accountUsageStatus(unknownUsage(source), source.credentialRoot)];
  }));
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
