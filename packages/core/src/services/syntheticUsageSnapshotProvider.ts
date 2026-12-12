import { accountUsageWindows } from './agentTankAccountUsage.js';
import { loadAgentTankSettings } from '../config/configManager.js';
import logger from '../utils/logger.js';
import { getStatusForAlias, type AgentStatusResponse } from './agentTankService.js';
import type { SyntheticUsageSnapshot, SyntheticUsageSnapshotProvider } from './syntheticRoutingTypes.js';

const DEFAULT_USAGE_FRESHNESS_MS = 5 * 60_000;

/**
 * Provides fresh usage data only when Agent Tank names the requested direct alias
 * exactly. `getStatusForAlias` is what makes that name trustworthy in bundled
 * mode, where only one account per provider is inspected: it refuses to answer
 * for an alias whose credentials did not produce the snapshot, and names the
 * answers it does give after the alias that produced them rather than after the
 * provider key the bundled snapshot carries.
 */
export class AliasSpecificAgentTankSnapshotProvider implements SyntheticUsageSnapshotProvider {
  constructor(
    private readonly now: () => Date = () => new Date(),
    private readonly freshnessMs = Number(process.env.SYNTHETIC_USAGE_FRESHNESS_MS) || DEFAULT_USAGE_FRESHNESS_MS,
    private readonly fetchStatus: (alias: string) => Promise<AgentStatusResponse> = getStatusForAlias,
    private readonly loadSettings: () => Promise<{ enabled: boolean }> = loadAgentTankSettings,
  ) {}

  async getSnapshot(directAgentAlias: string): Promise<SyntheticUsageSnapshot | null> {
    const settings = await this.loadSettings();
    if (!settings.enabled) return null;

    let status: AgentStatusResponse;
    try {
      status = await this.fetchStatus(directAgentAlias);
    } catch (error) {
      logger.warn({ directAgentAlias, error: (error as Error).message }, 'Alias-specific usage snapshot unavailable');
      return null;
    }

    if (status.name !== directAgentAlias || status.error || status.isRefreshing || !status.lastUpdated) return null;
    const capturedAt = new Date(status.lastUpdated);
    if (!Number.isFinite(capturedAt.getTime()) || this.now().getTime() - capturedAt.getTime() > this.freshnessMs) return null;

    const { session, weekly } = accountUsageWindows(status, capturedAt);
    return {
      directAgentAlias,
      capturedAt,
      sessionPercent: session?.percent,
      weeklyPercent: weekly?.percent,
      sessionResetsAt: session?.resetsAt,
    };
  }
}
