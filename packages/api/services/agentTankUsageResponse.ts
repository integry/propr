import * as configManager from '@propr/core';
import type { AgentConfig } from '@propr/core';
import { getAgentTankStatuses, getBundledAgentTankProbeIssue, getBundledUsageView, type AgentStatusResponse } from '@propr/core';

/** What `/api/config/agent-tank/usage` answers, and what the shell snapshot pushes. */
export interface AgentTankUsageResponse {
  enabled: boolean;
  mode?: string;
  scopeRevision?: string;
  agents?: Record<string, AgentStatusResponse>;
  /** Bundled mode: agent -> when its entry was measured (ISO 8601). */
  measuredAt?: Record<string, string>;
  /** Bundled mode: agents shown from their last measurement because nothing new was measured. */
  stale?: string[];
  /** Bundled mode: agent -> why that specific stale row was not refreshed. */
  staleDetails?: Record<string, string>;
  /** Rows whose stale detail describes a probe issue, not a provider quota failure. */
  staleProbeOnly?: string[];
  error?: string;
  /** Why nothing new was measured (bundled mode). */
  detail?: string;
}

/** A usage row that carries no measurement because the provider rejected the account's login. */
export type AgentTankAuthErrorRow = AgentStatusResponse & { authError: 'expired' };

export const CLAUDE_USAGE_LOGIN_EXPIRED = 'The stored Claude login has expired. Log in again in Coding agents.';

/**
 * Whether the stored login of the Claude account a bundled probe inspects is
 * expired, or was refused by the provider. Only that account is measured (the
 * first enabled one wins, see `bundledProbeAgent`), so another Claude agent's
 * usable login cannot stand in for it. False when no Claude account is
 * inspected or its login is not known to be expired.
 */
export async function claudeProbeLoginExpired(agents?: AgentConfig[]): Promise<boolean> {
  try {
    // Loaded here, not at module scope, so readers without the credential store
    // (and tests that replace @propr/core) still get the usage response.
    const { readStoredAgentAuth } = await import('./agentCredentialStore.js');
    const probed = await configManager.bundledProbeAgent('claude', agents);
    return probed ? (await readStoredAgentAuth(probed)).status === 'expired' : false;
  } catch {
    return false;
  }
}

/**
 * The Claude row when its login is known to be expired and nothing current
 * was measured for it: the Usage block keeps a Claude line saying so instead
 * of dropping it (or showing numbers from before the login stopped working).
 */
async function claudeAuthErrorRow(
  view: { agents: Record<string, AgentStatusResponse>; stale: string[] },
  loginsExpired: () => Promise<boolean>,
): Promise<AgentTankAuthErrorRow | undefined> {
  const current = view.agents.claude;
  if (current && !view.stale.includes('claude') && !current.error) return undefined;
  if (!await loginsExpired()) return undefined;
  return { name: 'claude', usage: {}, error: CLAUDE_USAGE_LOGIN_EXPIRED, authError: 'expired' };
}

/** The view with Claude's row replaced by its login-expired row, when it has one. */
async function withClaudeAuthError<T extends { agents: Record<string, AgentStatusResponse>; measuredAt: Record<string, string>; stale: string[] }>(
  view: T, loginsExpired: () => Promise<boolean>,
): Promise<T> {
  const row = await claudeAuthErrorRow(view, loginsExpired);
  if (!row) return view;
  const measuredAt = Object.fromEntries(Object.entries(view.measuredAt).filter(([name]) => name !== 'claude'));
  return {
    ...view,
    agents: { ...view.agents, claude: row },
    measuredAt,
    stale: view.stale.filter(name => name !== 'claude'),
  };
}

/** Project account-owned snapshots directly; legacy provider cache entries cannot fill an alias. */
async function accountUsageView(
  rows: Record<string, AgentStatusResponse>, mode: string,
  expiredOverride?: (alias?: string) => Promise<boolean>,
): Promise<AgentTankUsageResponse> {
  const agents = Object.fromEntries(Object.entries(rows));
  const measuredAt: Record<string, string> = Object.create(null);
  const stale: string[] = [];
  let configs: Promise<AgentConfig[]> | undefined;
  async function expired(alias: string) {
    if (expiredOverride) return expiredOverride(alias);
    try {
      configs ??= configManager.loadAgents();
      const account = (await configs).find(agent => agent.enabled && agent.type === 'claude' && agent.alias === alias);
      if (!account) return false;
      const { readStoredAgentAuth } = await import('./agentCredentialStore.js');
      return (await readStoredAgentAuth(account)).status === 'expired';
    } catch { return false; }
  }
  for (const [alias, status] of Object.entries(agents)) {
    if (mode === 'bundled' && status.accountProvider === 'claude' && !status.identityUnverified
      && status.accountState !== 'fresh' && await expired(alias)) {
      const row: AgentTankAuthErrorRow = { name: alias, accountProvider: 'claude', accountState: 'error',
        usage: {}, error: CLAUDE_USAGE_LOGIN_EXPIRED, authError: 'expired' };
      agents[alias] = row;
      continue;
    }
    if (status.lastUpdated) measuredAt[alias] = status.lastUpdated;
    // A failed probe can retain the previous windows for display only. Preserve
    // the error state and original capture time; this is not a new reading.
    if (status.accountState === 'stale' || (status.accountState === 'error' && status.windows?.length)) stale.push(alias);
  }
  const scopeRevision = await configManager.accountUsageViewRevision?.(configManager.usageSnapshotAccountScopes(rows));
  const changed = await configManager.changedUsageResults(Object.values(rows));
  for (const alias of changed) {
    agents[alias] = configManager.withheldUsageRow(rows[alias]);
    delete measuredAt[alias];
  }
  const visibleStale = stale.filter(alias => !changed.has(alias));
  return { enabled: true, mode, agents, measuredAt, ...(scopeRevision && !changed.size ? { scopeRevision } : {}),
    ...(visibleStale.length ? { stale: visibleStale } : {}) };
}

/**
 * Read the usage the sidebar shows. In bundled mode a probe that was skipped,
 * is still running or failed never hides the block: the last successful
 * measurement of each account comes back marked stale, with the probe issue
 * alongside it. `error` is set only when there is nothing to show at all.
 */
export async function readAgentTankUsageResponse(
  options: { observe?: boolean; claudeLoginsExpired?: (alias?: string) => Promise<boolean> } = {},
): Promise<AgentTankUsageResponse> {
  const settings = await configManager.loadAgentTankSettings({ fresh: true });
  if (settings.mode === 'disabled') return { enabled: false };
  const agents = await getAgentTankStatuses();
  // Observe the exact normalized snapshot before returning it, for either
  // transport. A stale entry is not a new observation.
  if (agents && options.observe) await configManager.observeAgentTankUsageSnapshot(agents);
  if (agents && Object.values(agents).some(status => status.accountProvider)) {
    return accountUsageView(agents, settings.mode, options.claudeLoginsExpired);
  }
  if (settings.mode !== 'bundled') {
    return agents ? { enabled: true, mode: settings.mode, agents } : { enabled: true, mode: settings.mode, error: 'unreachable' };
  }
  const view = await withClaudeAuthError(await getBundledUsageView(agents), options.claudeLoginsExpired ?? (() => claudeProbeLoginExpired()));
  if (Object.keys(view.agents).length === 0) {
    // Nothing to show. A run that measured nothing (`agents` is undefined) or
    // settled empty with a probe issue (`{}`: every configured account was left
    // out, e.g. a failed Claude pre-refresh) has never measured: the sidebar
    // keeps the block with the issue. An empty answer without an issue means
    // nothing is configured to measure.
    const detail = view.detail ?? getBundledAgentTankProbeIssue();
    if (!agents || detail) {
      return { enabled: true, mode: settings.mode, error: 'bundled_run_failed', ...(detail ? { detail } : {}) };
    }
  }
  const staleProbeOnly = (view.staleProbeOnly ?? []).filter(name => view.stale.includes(name));
  return {
    enabled: true,
    mode: settings.mode,
    agents: view.agents,
    measuredAt: view.measuredAt,
    ...(view.stale.length > 0 ? { stale: view.stale } : {}),
    ...(view.staleDetails ? { staleDetails: view.staleDetails } : {}),
    ...(staleProbeOnly.length ? { staleProbeOnly } : {}),
    ...(view.detail ? { detail: view.detail } : {}),
  };
}
