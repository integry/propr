import type { SyntheticUsageLimits } from '@propr/shared';
import type { UsageSample } from './accountUsageLedger.js';
import { assessSubscriptionWindows } from './syntheticSubscriptionReadiness.js';
import { accountUsageWindows } from './agentTankAccountUsage.js';
import { loadAgentTankSettings } from '../config/configManager.js';
import logger from '../utils/logger.js';
import type { AgentStatusResponse } from './agentTankService.js';
import type { SyntheticUsageReading, SyntheticUsageSnapshot, SyntheticUsageSnapshotProvider, SyntheticUsageWait } from './syntheticRoutingTypes.js';

const DEFAULT_USAGE_FRESHNESS_MS = 5 * 60_000;
const NOT_FRESH = { snapshot: null } as const;

type SettingsLoader = () => Promise<{ enabled: boolean; mode?: string }>;
interface UsageReaderOptions { loadSettings?: SettingsLoader; refresh?: boolean }

export class AliasSpecificAgentTankSnapshotProvider implements SyntheticUsageSnapshotProvider {
  private readonly loadSettings: SettingsLoader;
  private readonly refresh: boolean;

  constructor(
    private readonly now: () => Date = () => new Date(),
    private readonly freshnessMs = Number(process.env.SYNTHETIC_USAGE_FRESHNESS_MS) || DEFAULT_USAGE_FRESHNESS_MS,
    /** Explicit legacy injection remains available in standalone unit tests. */
    private readonly fetchStatus?: (alias: string) => Promise<AgentStatusResponse>,
    settings: SettingsLoader | UsageReaderOptions = loadAgentTankSettings,
  ) {
    this.loadSettings = typeof settings === 'function' ? settings : settings.loadSettings ?? loadAgentTankSettings;
    this.refresh = typeof settings === 'function' ? true : settings.refresh ?? true;
  }

  async getSnapshot(directAgentAlias: string): Promise<SyntheticUsageSnapshot | null> {
    return (await this.getReading(directAgentAlias)).snapshot;
  }

  async getReading(directAgentAlias: string, limits?: SyntheticUsageLimits, wait: SyntheticUsageWait = 'brief'): Promise<SyntheticUsageReading> {
    try {
      const settings = await this.loadSettings();
      if (!settings.enabled) return { state: 'disabled', ...NOT_FRESH };
      return this.fetchStatus ? await this.legacyReading(directAgentAlias, this.fetchStatus) : await this.accountReading(directAgentAlias, limits, wait);
    } catch {
      logger.warn({ directAgentAlias }, 'Account-specific subscription usage unavailable');
      return { state: 'error', ...NOT_FRESH };
    }
  }

  private isFresh(capturedAt: Date): boolean {
    const age = this.now().getTime() - capturedAt.getTime();
    return Number.isFinite(age) && age >= -5_000 && age <= this.freshnessMs;
  }

  private async accountReading(alias: string, limits: SyntheticUsageLimits | undefined, wait: SyntheticUsageWait): Promise<SyntheticUsageReading> {
    const { readAccountUsageForAlias, verifiedBundledUsageScope, verifiedBundledUsageIdentity } = await import('./accountUsageSources.js');
    const project = (sample: UsageSample) => this.project(alias, { name: alias, usage: {}, windows: sample.windows }, new Date(sample.measuredAt));
    const usage = await readAccountUsageForAlias(alias, { refresh: this.refresh, freshMs: this.freshnessMs,
      ...(this.refresh && wait === 'brief' ? { waitMs: 2_000 } : {}),
      retryPartial: limits ? sample => {
        const assessment = assessSubscriptionWindows(limits, project(sample));
        return 'state' in assessment && assessment.state === 'unknown';
      } : undefined,
    });
    if (!usage) return { state: 'unknown', ...NOT_FRESH };
    if (usage.account.alias !== alias) return { state: 'wrong_account', ...NOT_FRESH };
    // A failed refresh does not erase the unattended gate's last measurement.
    // Only the cache-only reader may use it, and only within its original TTL.
    const retained = !this.refresh && usage.state === 'error';
    if (!usage.sample || (usage.state !== 'fresh' && !retained)) {
      return { state: usage.state === 'fresh' ? 'unknown' : usage.state, ...NOT_FRESH };
    }
    if (!this.isFresh(new Date(usage.sample.measuredAt))) return { state: retained ? 'error' : 'stale', ...NOT_FRESH };
    const accountScope = verifiedBundledUsageScope(usage);
    const snapshot = { ...project(usage.sample), ...(accountScope ? { accountScope } : {}) };
    Object.defineProperties(snapshot, { windows: { value: usage.sample.windows }, tankIdentity: { value: verifiedBundledUsageIdentity(usage) } });
    return { state: usage.state, snapshot };
  }

  private async legacyReading(alias: string, fetch: (alias: string) => Promise<AgentStatusResponse>): Promise<SyntheticUsageReading> {
    const status = await fetch(alias);
    if (status.name !== alias) return { state: 'wrong_account', ...NOT_FRESH };
    if (status.error) return { state: 'error', ...NOT_FRESH };
    if (status.isRefreshing || !status.lastUpdated) return { state: 'unknown', ...NOT_FRESH };
    const capturedAt = new Date(status.lastUpdated);
    if (!this.isFresh(capturedAt)) return { state: 'stale', ...NOT_FRESH };
    return { state: 'fresh', snapshot: this.project(alias, status, capturedAt) };
  }

  private project(alias: string, status: AgentStatusResponse, capturedAt: Date): SyntheticUsageSnapshot {
    const { session, weekly, exhaustedModels } = accountUsageWindows(status, capturedAt);
    return {
      directAgentAlias: alias, capturedAt, sessionPercent: session?.percent, weeklyPercent: weekly?.percent,
      sessionResetsAt: session?.resetsAt, ...(weekly?.resetsAt ? { weeklyResetsAt: weekly.resetsAt } : {}), ...(exhaustedModels.length ? { exhaustedModels } : {}),
    };
  }
}
