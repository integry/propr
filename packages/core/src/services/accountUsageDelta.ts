import type { AgentStatusResponse, AgentTankUsageWindow } from './agentTankTypes.js';

type ScopedStatus = AgentStatusResponse & { accountScope?: string };
export function windowMetricKey(w: AgentTankUsageWindow): string {
  return w.metricKey ?? JSON.stringify([w.type, w.model]);
}

export function comparableUsageBefore(pre: ScopedStatus, post: ScopedStatus): Record<string, unknown> | undefined {
  if (pre.accountScope !== post.accountScope) return;
  if (!pre.accountScope) return pre.usage;
  const previous = Date.parse(pre.lastUpdated ?? ''), now = Date.parse(post.lastUpdated ?? '');
  if (!Number.isFinite(previous) || !Number.isFinite(now) || previous > now) return;
  const comparable = { ...pre.usage };
  for (const window of pre.windows ?? []) {
    const reset = Date.parse(window.resets_at ?? '');
    // Even if usage after reset is higher than before it, that difference is not this task's consumption.
    if (Number.isFinite(reset) && reset <= now) delete comparable[windowMetricKey(window)];
  }
  return comparable;
}
