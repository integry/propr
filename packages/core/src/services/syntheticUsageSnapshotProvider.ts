import type { SyntheticModelMember } from '@propr/shared';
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

/** Shared by normal routing and panel expansion, before either selects physical members. */
export async function inspectSyntheticUsage(
  member: Pick<SyntheticModelMember, 'directAgentAlias' | 'usageLimits'>,
  provider: SyntheticUsageSnapshotProvider,
): Promise<{ headroom: number } | { reason: string }> {
  if (!member.usageLimits) return { headroom: 1 };
  const snapshot = await provider.getSnapshot(member.directAgentAlias);
  if (!snapshot) return { reason: 'fresh alias-specific usage data unavailable' };
  const headrooms: number[] = [];
  if (member.usageLimits.sessionMaxPercent !== undefined) {
    if (snapshot.sessionPercent === undefined) return { reason: 'session usage is unavailable' };
    if (snapshot.sessionPercent >= member.usageLimits.sessionMaxPercent) return { reason: 'session usage cap reached' };
    headrooms.push((member.usageLimits.sessionMaxPercent - snapshot.sessionPercent) / member.usageLimits.sessionMaxPercent);
  }
  if (member.usageLimits.weeklyMaxPercent !== undefined) {
    if (snapshot.weeklyPercent === undefined) return { reason: 'weekly usage is unavailable' };
    if (snapshot.weeklyPercent >= member.usageLimits.weeklyMaxPercent) return { reason: 'weekly usage cap reached' };
    headrooms.push((member.usageLimits.weeklyMaxPercent - snapshot.weeklyPercent) / member.usageLimits.weeklyMaxPercent);
  }
  return { headroom: headrooms.length ? Math.min(...headrooms) : 1 };
}
