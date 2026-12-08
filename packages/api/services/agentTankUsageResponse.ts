import * as configManager from '@propr/core';
import { getAgentTankStatuses, getBundledAgentTankProbeIssue, getBundledUsageView, type AgentStatusResponse } from '@propr/core';

/** What `/api/config/agent-tank/usage` answers, and what the shell snapshot pushes. */
export interface AgentTankUsageResponse {
  enabled: boolean;
  mode?: string;
  agents?: Record<string, AgentStatusResponse>;
  /** Bundled mode: agent -> when its entry was measured (ISO 8601). */
  measuredAt?: Record<string, string>;
  /** Bundled mode: agents shown from their last measurement because nothing new was measured. */
  stale?: string[];
  error?: string;
  /** Why nothing new was measured (bundled mode). */
  detail?: string;
}

/**
 * Read the usage the sidebar shows. In bundled mode a probe that was skipped,
 * is still running or failed never hides the block: the last successful
 * measurement of each account comes back marked stale, with the probe issue
 * alongside it. `error` is set only when there is nothing to show at all.
 */
export async function readAgentTankUsageResponse(options: { observe?: boolean } = {}): Promise<AgentTankUsageResponse> {
  const settings = await configManager.loadAgentTankSettings();
  if (settings.mode === 'disabled') return { enabled: false };
  const agents = await getAgentTankStatuses();
  // Observe the exact normalized snapshot before returning it, for either
  // transport. A stale entry is not a new observation.
  if (agents && options.observe) await configManager.observeAgentTankUsageSnapshot(agents);
  if (settings.mode !== 'bundled') {
    return agents ? { enabled: true, mode: settings.mode, agents } : { enabled: true, mode: settings.mode, error: 'unreachable' };
  }
  const view = await getBundledUsageView(agents);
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
  return {
    enabled: true,
    mode: settings.mode,
    agents: view.agents,
    measuredAt: view.measuredAt,
    ...(view.stale.length > 0 ? { stale: view.stale } : {}),
    ...(view.detail ? { detail: view.detail } : {}),
  };
}
