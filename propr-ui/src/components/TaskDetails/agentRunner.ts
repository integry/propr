import type { HistoryItem } from './types';

/** `agent.runner`: which listed runner a run was placed on, and why others were not. */
export interface AgentRunnerPlacement {
  runner: string;
  /** The run's container or sandbox name. */
  run?: string;
  skipped?: Array<{ runner: string; reason: string }>;
  estimates?: Array<{ runner: string; hourlyUsd: number | null }>;
  /** The run waited on a preferred runner, then spilled down the list. */
  spilled?: { from: string; afterMs: number };
}

const placementOf = (item: HistoryItem | undefined): AgentRunnerPlacement | undefined => {
  const placement = item?.metadata?.agentRunner;
  return placement && typeof placement.runner === 'string' && placement.runner ? placement : undefined;
};

/** The `agent.runner` event: recorded as a run is placed, shown under the step it belongs to. */
export const isAgentRunnerEvent = (item: HistoryItem): boolean =>
  item.metadata?.event === 'agent.runner' && Boolean(placementOf(item));

/** Like runtime events, a placement has no lifecycle of its own: fold it into the step before it. */
export function foldAgentRunnerEvent(previous: HistoryItem | undefined, item: HistoryItem): HistoryItem | null {
  if (!previous || !isAgentRunnerEvent(item)) return null;
  return { ...previous, metadata: { ...previous.metadata, agentRunner: item.metadata!.agentRunner } };
}

/**
 * A remote runner's own step (`agent.runner.startup`: connecting, image check, slot, clone;
 * `agent.runner.connection`: disconnected, reconnected, revoked). Its reason names the runner
 * and the step, so it is the step's label.
 */
export const isRemoteRunnerStep = (item: HistoryItem): boolean =>
  /^agent\.runner\.(startup|connection)$/.test(item.metadata?.event ?? '') && Boolean(item.reason);

/** `1m 30s` for a spill delay; `850ms` under a second. */
export function formatSpillDelay(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '—';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return seconds % 60 ? `${minutes}m ${seconds % 60}s` : `${minutes}m`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

/** `spilled from local after 1m 30s`, or null. */
export function describeSpill(placement: AgentRunnerPlacement): string | null {
  const spill = placement.spilled;
  if (!spill || typeof spill.from !== 'string') return null;
  return `spilled from ${spill.from}${typeof spill.afterMs === 'number' ? ` after ${formatSpillDelay(spill.afterMs)}` : ''}`;
}

/** `Ran on runner gpu-box · spilled from local after 1m 30s · skipped mac (disabled)`. */
export function describeAgentRunner(placement: AgentRunnerPlacement, includeRunner = true): string {
  const skipped = placement.skipped?.filter(entry => entry && typeof entry.runner === 'string') ?? [];
  return [
    includeRunner ? `Ran on runner ${placement.runner}` : null,
    describeSpill(placement),
    skipped.length ? `skipped ${skipped.map(entry => `${entry.runner} (${entry.reason})`).join(', ')}` : null,
  ].filter(Boolean).join(' · ');
}

/**
 * The runner the task's latest run executed on: the newest placement event,
 * the runner its compute usage names, or the runner of its newest remote-runner
 * step, whichever is newer. The steps name the runner while the run is going,
 * and for a run that ended before it reported its usage (a revoked runner).
 */
export function pickTaskRunner(history: HistoryItem[] | null | undefined): string | undefined {
  if (!history) return undefined;
  for (let index = history.length - 1; index >= 0; index -= 1) {
    const item = history[index];
    const placement = item?.metadata?.event === 'agent.runner' ? placementOf(item) : undefined;
    if (placement) return placement.runner;
    const runner = item?.metadata?.computeUsage?.runner ?? item?.metadata?.remoteRunner?.runner;
    if (typeof runner === 'string' && runner) return runner;
  }
  return undefined;
}
