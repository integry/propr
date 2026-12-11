import type { SyntheticModelMember } from '@propr/shared';
import { SubscriptionUsageWaitError, type SubscriptionTelemetryState, type SyntheticMemberDiagnostic, type SyntheticUsageSnapshotProvider } from './syntheticRoutingTypes.js';

type UsageAdmission = { headroom: number } | { refusal: string; state?: SubscriptionTelemetryState };

export async function inspectSubscriptionLimits(member: SyntheticModelMember, provider: SyntheticUsageSnapshotProvider): Promise<UsageAdmission> {
  const limits = member.usageLimits;
  if (!limits || (limits.sessionMaxPercent === undefined && limits.weeklyMaxPercent === undefined)) return { headroom: 1 };

  const reading = provider.getReading ? await provider.getReading(member.directAgentAlias) : null;
  const snapshot = reading ? reading.snapshot : await provider.getSnapshot(member.directAgentAlias);
  if (!snapshot) {
    const state = reading?.state ?? 'unknown';
    return { refusal: 'fresh alias-specific usage data unavailable (' + state + ')', state };
  }
  if (snapshot.directAgentAlias !== member.directAgentAlias) return { refusal: 'usage data belongs to another account', state: 'wrong_account' };

  const headrooms: number[] = [];
  for (const [window, max, percent] of [
    ['session', limits.sessionMaxPercent, snapshot.sessionPercent],
    ['weekly', limits.weeklyMaxPercent, snapshot.weeklyPercent],
  ] as const) {
    if (max === undefined) continue;
    if (percent === undefined) return { refusal: window + ' usage is unavailable' };
    if (percent >= max) return { refusal: window + ' usage cap reached' };
    headrooms.push((max - percent) / max);
  }
  return { headroom: Math.min(...headrooms) };
}

/** A temporary lack of telemetry must not block an already-eligible fallback. */
export function assertSubscriptionTelemetryReady(diagnostics: SyntheticMemberDiagnostic[]): void {
  if (diagnostics.some(item => item.eligible)) return;
  const waiting = diagnostics.filter(item => item.telemetryState === 'unknown'
    || item.telemetryState === 'stale' || item.telemetryState === 'error');
  if (waiting.length) throw new SubscriptionUsageWaitError(waiting);
}
