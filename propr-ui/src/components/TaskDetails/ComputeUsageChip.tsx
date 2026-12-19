import { RuntimeBetaBadge } from '../AgentExecutionRuntime';
import { runtimeLabel, isBetaAgentRuntime } from '@propr/shared';
import React from 'react';
import { Cpu } from 'lucide-react';
import type { ComputeUsage } from './types';
import { COMPUTE_COST_SOURCE_LABELS, COMPUTE_LIST_PRICE_NOTE, formatComputeCost, formatMemory, formatWallTime, isFiniteNumber } from './computeUsage';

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

/** The runner the latest run executed on: `Runner gpu-box`. */
export const RunnerChip: React.FC<{ runner?: string; compact?: boolean }> = ({ runner, compact }) => {
  if (!runner) return null;
  return (
    <span className={`inline-flex min-w-0 items-center gap-1 text-xs text-slate-500${compact ? ' shrink-0' : ''}`}
      title={`The latest run executed on runner ${runner}`} data-testid="task-runner-chip">
      Runner
      <span className="rounded-sm border border-slate-200 bg-slate-100 px-1.5 py-0.5 font-mono text-slate-800">{runner}</span>
    </span>
  );
};
