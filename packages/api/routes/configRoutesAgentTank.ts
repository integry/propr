import { Request, Response } from 'express';
import * as configManager from '@propr/core';
import {
  bundledAgentTankAvailability,
  getBundledAgentTankProbeIssue,
  hasAgentTankStatuses,
  hasUsableAgentTankStatuses,
  getBundledUsageView,
  getAgentTankStatuses,
  parseAgentTankStatusMap,
  type AgentStatusResponse
} from '@propr/core';
import { readAgentTankUsageResponse } from '../services/agentTankUsageResponse.js';
import { AGENT_TANK_HISTORY_RETENTION_DAYS, AGENT_TANK_MODES, AGENT_TANK_ORIGIN_ERROR, isAgentTankMode, isAgentTankOrigin, normalizeAgentTankMode, type AgentTankMode } from '@propr/shared';

/**
 * Tells every open tab that capacity may have moved.
 *
 * The event is a trigger, not a snapshot: each client re-reads
 * `/api/config/agent-tank/usage`, which keeps owning the projection and its
 * permission check. It goes out over Redis so a tab connected to another API
 * instance hears about the change too, and a failed publish only costs those
 * tabs freshness - it must never fail the request that caused it.
 */
function publishUsageChanged(accountChanged?: true): void {
  try {
    void configManager.getEventPublisher().publishUsageUpdate(accountChanged ? { accountChanged } : {}).catch(() => undefined);
  } catch {
    // Freshness only; the write that caused this already succeeded.
  }
}

const DEFAULT_HISTORY_RANGE_MS = 24 * 60 * 60 * 1000;

/** `detail` explaining a failed bundled run, when the runner recorded one. */
function bundledFailureDetail(): { detail?: string } {
  const detail = getBundledAgentTankProbeIssue();
  return detail ? { detail } : {};
}

/** The last measured entries (stale), when nothing current is held. */
async function lastKnownBundledStatuses(): Promise<Record<string, AgentStatusResponse> | undefined> {
  const view = await getBundledUsageView(undefined);
  return Object.keys(view.agents).length > 0 ? view.agents : undefined;
}

/** Epoch ms or an ISO 8601 string; undefined when absent, NaN when unreadable. */
function parseTime(value: unknown): number | undefined {
  if (value === undefined || value === '') return undefined;
  if (typeof value !== 'string') return Number.NaN;
  return /^\d+$/.test(value) ? Number(value) : Date.parse(value);
}

/**
 * `?since=&until=` (epoch ms or ISO 8601), `?agent=claude,codex`, `?metric=`.
 * The range defaults to the last day and is clamped to what history retains.
 */
export function parseHistoryQuery(
  query: Record<string, unknown>,
  now: number = Date.now()
): { since: number; until: number; agents?: string[]; metric?: string } | { error: string } {
  const until = parseTime(query.until) ?? now;
  const since = parseTime(query.since) ?? until - DEFAULT_HISTORY_RANGE_MS;
  if (!Number.isFinite(since) || !Number.isFinite(until)) {
    return { error: 'since and until must be epoch milliseconds or ISO 8601 timestamps' };
  }
  if (since > until) return { error: 'since must not be after until' };
  const agents = typeof query.agent === 'string'
    ? query.agent.split(',').map(agent => agent.trim()).filter(Boolean)
    : undefined;
  const metric = typeof query.metric === 'string' && query.metric ? query.metric : undefined;
  return {
    since: Math.max(since, now - AGENT_TANK_HISTORY_RETENTION_DAYS * DEFAULT_HISTORY_RANGE_MS),
    until,
    ...(agents?.length ? { agents } : {}),
    ...(metric ? { metric } : {}),
  };
}

function verifiedBundledRefresh(row: AgentStatusResponse, previous: AgentStatusResponse | undefined): boolean {
  const measuredAt = Date.parse(row.lastUpdated ?? '');
  const baseline = Date.parse(previous?.lastUpdated ?? '');
  if (!Number.isFinite(measuredAt)) return false;
  const sameBaseline = row.accountScope === previous?.accountScope && Number.isFinite(baseline);
  if (row.accountProvider) {
    // Configured accounts require this call’s own fresh ledger receipt. A cold
    // account can succeed without a baseline, but an unchanged timestamp can't.
    return row.operatorRefreshVerified === true && (!sameBaseline || measuredAt > baseline);
  }
  return sameBaseline && measuredAt > baseline;
}

/** An omitted or inactive blank URL keeps the saved value; validate an explicit
 * external URL before reading or saving any settings. */
function agentTankUrlInput(mode: AgentTankMode, value: unknown): { url?: string; error?: string } {
  if (value === undefined) return {};
  if (typeof value !== 'string') return { error: AGENT_TANK_ORIGIN_ERROR };
  const url = value.trim();
  if (mode === 'external') {
    if (!url) return { error: 'url is required when mode is "external"' };
    if (!isAgentTankOrigin(url)) return { error: AGENT_TANK_ORIGIN_ERROR };
  }
  return { url };
}

export function createAgentTankRoutes() {
  async function getAgentTankSettings(_req: Request, res: Response): Promise<void> {
    try {
      const settings = await configManager.loadAgentTankSettings();
      res.json(settings);
    } catch (error) {
      console.error('Error in /api/config/agent-tank GET:', error);
      res.status(500).json({ error: 'Failed to load Agent Tank settings' });
    }
  }

  async function postAgentTankSettings(req: Request, res: Response): Promise<void> {
    try {
      const { mode, enabled, url } = req.body ?? {};
      // Accept the legacy `{ enabled }` body so older CLI builds and any
      // in-flight clients keep working during a rolling upgrade.
      if (mode !== undefined && !isAgentTankMode(mode)) {
        res.status(400).json({ error: `mode must be one of: ${AGENT_TANK_MODES.join(', ')}` });
        return;
      }
      const resolvedMode = mode === undefined
        ? (enabled === true ? 'external' : 'disabled')
        : normalizeAgentTankMode(mode);
      const { url: suppliedUrl, error } = agentTankUrlInput(resolvedMode, url);
      if (error) {
        res.status(400).json({ error });
        return;
      }
      // Keep a hand-tuned external URL when the caller omits one (bundled mode
      // has no URL to send), so switching modes back and forth is lossless.
      const previous = await configManager.loadAgentTankSettings({ fresh: true });
      const resolvedUrl = suppliedUrl || previous.url;
      // Older clients echo the saved URL when disabling or bundling. Keep an
      // unchanged invalid legacy value only while inactive, never activate it
      // or allow a newly invalid URL to replace the saved one.
      if (!isAgentTankOrigin(resolvedUrl) && (resolvedMode === 'external' || resolvedUrl !== previous.url)) {
        res.status(400).json({ error: AGENT_TANK_ORIGIN_ERROR });
        return;
      }
      await configManager.saveAgentTankSettings({ mode: resolvedMode, url: resolvedUrl });
      res.json({ success: true });
      // Enabling, disabling or repointing the integration changes what every
      // open sidebar should be showing, and the sidebar no longer polls to
      // find that out for itself.
      publishUsageChanged(previous.mode !== resolvedMode || (resolvedMode === 'external' && resolvedUrl !== previous.url) ? true : undefined);
    } catch (error) {
      console.error('Error in /api/config/agent-tank POST:', error);
      res.status(500).json({ error: 'Failed to save Agent Tank settings' });
    }
  }

  async function getAgentTankStatus(_req: Request, res: Response): Promise<void> {
    try {
      const settings = await configManager.loadAgentTankSettings();
      if (settings.mode === 'disabled') {
        res.json({ available: false, reason: 'disabled' });
        return;
      }
      if (settings.mode === 'bundled') {
        // No way to run the probe here (no Docker daemon and no remote agent
        // runtime): say why instead of starting a run that can only fail.
        const support = await bundledAgentTankAvailability();
        if (support.agents > 0 && !support.usable) {
          res.json({ available: false, mode: 'bundled', reason: 'bundled_unsupported', ...(support.reason ? { detail: support.reason } : {}) });
          return;
        }
        // "Available" for bundled mode means "we can produce a snapshot that
        // carries at least one provider's usage". It never waits for a probe:
        // the current entries answer, or the last-known ones once the cache has
        // expired (a refresh then starts in the background). That keeps the
        // status indicator honest instead of asserting health from image
        // presence alone, without holding the request for a remote probe.
        const current = await getAgentTankStatuses();
        const agents = current ?? await lastKnownBundledStatuses();
        if (!agents) {
          res.json({ available: false, mode: 'bundled', reason: 'bundled_run_failed', ...bundledFailureDetail() });
          return;
        }
        // A run that had nothing to inspect - only OpenCode/Vibe enabled, or no
        // enabled agent at all - succeeds with an empty map and starts no
        // container. That is a successful run, not usage tracking: announcing it
        // as ready would promise a gauge that can never show a number.
        if (!hasAgentTankStatuses(agents)) {
          res.json({ available: false, mode: 'bundled', reason: 'no_supported_agents' });
          return;
        }
        // A provider Agent Tank failed to read still appears in the map, carrying
        // its error and an empty usage object. Keys alone therefore prove only
        // that a provider was configured, so readiness asks for usage that
        // actually came back.
        if (!hasUsableAgentTankStatuses(agents)) {
          res.json({ available: false, mode: 'bundled', reason: 'no_usage_data' });
          return;
        }
        res.json({ available: true, mode: 'bundled' });
        return;
      }
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 3000);
      try {
        const response = await fetch(`${settings.url}/status/claude`, { signal: controller.signal });
        clearTimeout(timer);
        if (response.ok) {
          res.json({ available: true, mode: 'external' });
        } else {
          res.json({ available: false, mode: 'external', reason: `HTTP ${response.status}` });
        }
      } catch {
        clearTimeout(timer);
        res.json({ available: false, mode: 'external', reason: 'unreachable' });
      }
    } catch (error) {
      console.error('Error in /api/config/agent-tank/status GET:', error);
      res.status(500).json({ error: 'Failed to check Agent Tank status' });
    }
  }

  async function getAgentTankUsage(_req: Request, res: Response): Promise<void> {
    try {
      // One transport-agnostic read, shared with the shell snapshot so a pushed
      // snapshot and a fetched one always agree.
      res.json(await readAgentTankUsageResponse({ observe: true }));
    } catch (error) {
      console.error('Error in /api/config/agent-tank/usage GET:', error);
      res.status(500).json({ error: 'Failed to fetch Agent Tank usage' });
    }
  }

  async function getAgentTankHistory(req: Request, res: Response): Promise<void> {
    try {
      const query = parseHistoryQuery(req.query as Record<string, unknown>);
      if ('error' in query) {
        res.status(400).json({ error: query.error });
        return;
      }
      res.json(await configManager.readAgentTankUsageHistory(query));
    } catch (error) {
      console.error('Error in /api/config/agent-tank/history GET:', error);
      res.status(500).json({ error: 'Failed to read Agent Tank usage history' });
    }
  }

  async function postAgentTankRefresh(_req: Request, res: Response): Promise<void> {
    try {
      const settings = await configManager.loadAgentTankSettings();
      if (settings.mode === 'disabled') {
        res.json({ success: false, error: 'Agent Tank not enabled' });
        return;
      }
      const baseline = settings.mode === 'bundled' ? await getAgentTankStatuses({ cacheOnly: true }) : undefined;
      // Read and refresh the same account-scoped ledger the sidebar projects.
      // Refreshing only the legacy provider cache leaves these rows unchanged.
      const agents = await getAgentTankStatuses({ refresh: true });
      if (!agents) {
        res.json(settings.mode === 'bundled'
          ? { success: false, error: 'bundled_run_failed', ...bundledFailureDetail() }
          : { success: false, error: 'unreachable' });
        return;
      }
      if (!hasAgentTankStatuses(agents)) {
        res.json({ success: false, error: 'no_supported_agents' });
        return;
      }
      const accounts = Object.values(agents).some(row => row.accountProvider);
      // A standalone daemon's POST may only enqueue a refresh. Its subsequent
      // cached status isn't a receipt, even when it happens to be newer.
      const refreshed = settings.mode === 'bundled' ? Object.fromEntries(Object.entries(agents).filter(([alias, row]) =>
        (!accounts || row.accountProvider) && verifiedBundledRefresh(row, baseline?.[alias]))) : undefined;
      const success = hasUsableAgentTankStatuses(refreshed);
      res.json(success ? { success: true } : {
        success: false,
        error: hasUsableAgentTankStatuses(agents) ? 'no_new_usage' : 'no_usage_data',
      });
      if (success) publishUsageChanged();
    } catch (error) {
      console.error('Error in /api/config/agent-tank/refresh POST:', error);
      res.status(500).json({ error: 'Failed to refresh Agent Tank' });
    }
  }

  async function getAgentTankDetect(_req: Request, res: Response): Promise<void> {
    const DEFAULT_URL = 'http://host.docker.internal:3456';
    try {
      const settings = await configManager.loadAgentTankSettings();
      // Whether bundled mode can run here (starts nothing). Reported with every
      // answer so Settings and `propr doctor` can say why it cannot.
      const support = await bundledAgentTankAvailability();
      const bundled = {
        supported: support.usable,
        transports: support.transports,
        ...(support.reason ? { reason: support.reason } : {}),
      };
      // Only offer the banner when tracking is entirely off.
      if (settings.mode !== 'disabled') {
        res.json({ detected: false, reason: 'already_enabled', bundled });
        return;
      }
      // An external instance, if one happens to be running, wins the offer so
      // we point the operator at what they already set up. Otherwise bundled is
      // suggested: it is the lower-friction option and needs nothing installed.
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 2000);
      try {
        const response = await fetch(`${DEFAULT_URL}/status`, { signal: controller.signal });
        clearTimeout(timer);
        if (response.ok) {
          // Either response generation: 0.10's `{ providers: [...] }` or the
          // 0.9.x map. An empty `providers` list is not an installation to offer.
          const hasAgents = hasAgentTankStatuses(parseAgentTankStatusMap(await response.json()));
          if (hasAgents) {
            res.json({ detected: true, mode: 'external', url: DEFAULT_URL, bundled });
            return;
          }
        }
      } catch {
        clearTimeout(timer);
      }
      // Only offer bundled when it would actually report something: a fresh
      // install with no authenticated agent would just get an empty sidebar,
      // and a deployment that cannot run the probe would only ever fail.
      if (support.usable) {
        res.json({ detected: true, mode: 'bundled', bundled });
        return;
      }
      res.json(support.agents > 0
        ? { detected: false, reason: 'bundled_unsupported', bundled }
        : { detected: false, bundled });
    } catch (error) {
      console.error('Error in /api/config/agent-tank/detect GET:', error);
      res.json({ detected: false });
    }
  }

  return {
    getAgentTankSettings,
    postAgentTankSettings,
    getAgentTankStatus,
    getAgentTankUsage,
    getAgentTankHistory,
    postAgentTankRefresh,
    getAgentTankDetect
  };
}
