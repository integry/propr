import type { SyntheticModelMember } from '@propr/shared';
import type { SyntheticUsageSnapshotProvider } from './syntheticRoutingTypes.js';
import { inspectSubscriptionLimits } from './syntheticSubscriptionReadiness.js';

/** Panel expansion selects physical reviewers now, so use the execution probe budget, not queue preflight. */
export async function inspectSyntheticUsage(
  member: Pick<SyntheticModelMember, 'directAgentAlias' | 'usageLimits'>,
  provider: SyntheticUsageSnapshotProvider,
): Promise<{ headroom: number } | { reason: string }> {
  const usage = await inspectSubscriptionLimits(member, provider, 'probe');
  return 'refusal' in usage ? { reason: usage.refusal } : usage;
}
