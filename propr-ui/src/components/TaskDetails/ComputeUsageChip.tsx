import { RuntimeBetaBadge } from '../AgentExecutionRuntime';
import { runtimeLabel, isBetaAgentRuntime } from '@propr/shared';
import React from 'react';
import { Cpu } from 'lucide-react';
import type { ComputeUsage } from './types';
import { formatComputeCost, formatMemory, formatWallTime, isFiniteNumber } from './computeUsage';

/** How each compute cost source reads beside the cost. */
export const COMPUTE_COST_SOURCE_LABELS: Record<NonNullable<ComputeUsage['costSource']>, string> = {
  runtime: 'reported by the runtime',
  provider_price: 'provider price',
  runner_rate: 'runner rate',
  rate_table: 'rate table',
};

/** Compute cost is priced from measured usage at list price; the provider may bill differently. */
export const COMPUTE_LIST_PRICE_NOTE = "Compute cost is the list price of the measured usage, not the provider's invoice: discounts, free allowances and taxes are not reflected.";

/**
 * The sandbox's own consumption beside the token cost:
 * `⚙ 4m 12s · 182.4 CPU-s · 1.2 GiB peak · $0.03 (runner rate)`. Unmeasured figures
 * are left out. The cost names where it came from, and the tooltip says it is
 * the list price of the measured usage, not the provider's invoice.
 */
export const ComputeUsageChip: React.FC<{ computeUsage?: ComputeUsage }> = ({ computeUsage }) => {
  if (!computeUsage) return null;
  const { runtime, runner, wallTimeMs, queueMs, cpuSeconds, peakMemoryBytes, avgMemoryBytes, costUsd, costSource } = computeUsage;
  const sourceLabel = costSource ? COMPUTE_COST_SOURCE_LABELS[costSource] ?? costSource : undefined;
  const parts = [formatWallTime(wallTimeMs)];
  if (isFiniteNumber(queueMs)) parts.push(`${formatWallTime(queueMs)} queued`);
  if (isFiniteNumber(cpuSeconds)) parts.push(`${cpuSeconds.toFixed(1)} CPU-s`);
  if (isFiniteNumber(peakMemoryBytes)) parts.push(`${formatMemory(peakMemoryBytes)} peak`);
  if (isFiniteNumber(costUsd)) parts.push(`${formatComputeCost(costUsd)}${sourceLabel ? ` (${sourceLabel})` : ''}`);
  const details = [
    `Runtime: ${runtime}`,
    ...(runner && runner !== runtime ? [`Runner: ${runner}`] : []),
    `Wall time: ${formatWallTime(wallTimeMs)}`,
    ...(isFiniteNumber(queueMs) ? [`Queue time: ${formatWallTime(queueMs)}`] : []),
    isFiniteNumber(cpuSeconds) ? `CPU: ${cpuSeconds.toFixed(1)} s` : 'CPU: not measured',
    isFiniteNumber(peakMemoryBytes) ? `Peak memory: ${formatMemory(peakMemoryBytes)}` : 'Memory: not measured',
    ...(isFiniteNumber(avgMemoryBytes) ? [`Average memory: ${formatMemory(avgMemoryBytes)}`] : []),
    isFiniteNumber(costUsd)
      ? `Compute cost: ${formatComputeCost(costUsd)} (${sourceLabel ?? 'source unknown'}). ${COMPUTE_LIST_PRICE_NOTE}`
      : 'Compute cost: not priced (no rate is known for this runner)',
  ];
  return (
    <span
      className="inline-flex items-center gap-1 font-mono text-xs text-slate-500"
      title={`Compute usage. ${details.join(' | ')}`}
      aria-label={`Compute usage on ${runtime}: ${parts.join(', ')}`}
      data-testid="compute-usage-chip"
    >
      <Cpu size={12} aria-hidden="true" />
      {parts.join(' · ')}
      {isBetaAgentRuntime(runtime) && <> · {runtimeLabel(runtime)}<RuntimeBetaBadge runtime={runtime} /></>}
    </span>
  );
};
