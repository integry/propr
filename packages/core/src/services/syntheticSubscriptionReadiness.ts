import type { SyntheticModelMember, SyntheticUsageLimits } from '@propr/shared';
import { SubscriptionUsageWaitError, type SubscriptionTelemetryState, type SyntheticMemberDiagnostic, type SyntheticUsageSnapshot, type SyntheticUsageSnapshotProvider, type SyntheticUsageWait } from './syntheticRoutingTypes.js';

type UsageAdmission = { headroom: number; accountScope?: string } | { refusal: string; state?: SubscriptionTelemetryState; quota?: { resetTimestamp?: number } };

export async function inspectSubscriptionLimits(
  member: Pick<SyntheticModelMember, 'directAgentAlias' | 'usageLimits'>,
  provider: SyntheticUsageSnapshotProvider,
  wait: SyntheticUsageWait = 'brief',
  exactModel?: string,
): Promise<UsageAdmission> {
  const limits = member.usageLimits;
  if (!limits || (limits.sessionMaxPercent === undefined && limits.weeklyMaxPercent === undefined)) return { headroom: 1 };

  const reading = provider.getReading ? await provider.getReading(member.directAgentAlias, limits, wait) : null;
  const snapshot = reading ? reading.snapshot : await provider.getSnapshot(member.directAgentAlias);
  if (!snapshot) {
    const state = reading?.state ?? 'unknown';
    return { refusal: 'fresh alias-specific usage data unavailable (' + state + ')', state };
  }
  if (snapshot.directAgentAlias !== member.directAgentAlias) return { refusal: 'usage data belongs to another account', state: 'wrong_account' };

  if (exactModel && snapshot.exhaustedModels?.some(scope => exhaustedScopeMatches(scope, exactModel))) return { refusal: 'model-specific usage cap reached', quota: {} };
  if (exactModel && !snapshot.accountScope) return { refusal: 'verified physical account identity unavailable', state: 'unknown' };
  const usage = assessSubscriptionWindows(limits, snapshot);
  return exactModel && 'headroom' in usage ? { ...usage, accountScope: snapshot.accountScope } : usage;
}

export function assessSubscriptionWindows(limits: SyntheticUsageLimits, snapshot: SyntheticUsageSnapshot): UsageAdmission {
  const headrooms: number[] = [];
  let missing: string | undefined;
  for (const [window, max, percent] of [
    ['session', limits.sessionMaxPercent, snapshot.sessionPercent],
    ['weekly', limits.weeklyMaxPercent, snapshot.weeklyPercent],
  ] as const) {
    if (max === undefined) continue;
    if (percent === undefined) {
      missing ??= window;
      continue;
    }
    if (percent >= max) {
      const sessionOnly = window === 'session' && (limits.weeklyMaxPercent === undefined || (snapshot.weeklyPercent !== undefined && snapshot.weeklyPercent < limits.weeklyMaxPercent));
      const reset = sessionOnly ? snapshot.sessionResetsAt?.getTime() : undefined;
      // A fresh sample that still exceeds the cap after its advertised reset
      // is evidence of a refusal, not of a future reset. Use the bounded retry
      // fallback rather than repeatedly scheduling immediately on a stale clock.
      const resetTimestamp = reset !== undefined && Number.isFinite(reset) && Math.floor(reset / 1000) > Math.floor(Date.now() / 1000)
        ? Math.floor(reset / 1000) : undefined;
      return { refusal: window + ' usage cap reached', quota: { resetTimestamp } };
    }
    headrooms.push((max - percent) / max);
  }
  // One measured refusal is decisive even if another window is missing.
  if (missing) return { refusal: missing + ' usage is unavailable', state: 'unknown' };
  return { headroom: Math.min(...headrooms) };
}

/** A temporary lack of telemetry must not block an already-eligible fallback. */
export function assertSubscriptionTelemetryReady(diagnostics: SyntheticMemberDiagnostic[]): void {
  if (diagnostics.some(item => item.eligible)) return;
  const waiting = diagnostics.filter(item => item.telemetryState === 'unknown'
    || item.telemetryState === 'stale' || item.telemetryState === 'error');
  if (waiting.length) throw new SubscriptionUsageWaitError(waiting);
}

function exhaustedScopeMatches(scope: string, exactModel: string): boolean {
  const name = scope.trim().toLowerCase(), model = exactModel.toLowerCase();
  if (name === model) return true;
  return ['sonnet', 'opus', 'haiku', 'fable'].includes(name) && model.startsWith('claude-' + name + '-');
}
