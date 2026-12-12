import type { SyntheticModelMember } from '@propr/shared';
import type { SyntheticUsageSnapshotProvider } from './syntheticRoutingTypes.js';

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
