import { AGENT_TANK_CYCLE_DURATIONS_MS, parseAgentTankResetCountdown } from '@propr/shared';
import type { UsageMetric } from '../agentTankMetrics';

const MINUTE = 60_000;

export interface UsageReset {
  deadline?: number;
  remaining: string;
  periodStart?: number;
  elapsedPercent?: number;
}

function duration(ms: number): string {
  if (ms < MINUTE) return '<1m';
  const minutes = Math.ceil(ms / MINUTE);
  const parts = [Math.floor(minutes / 1440), Math.floor(minutes / 60) % 24, minutes % 60];
  return parts.map((n, i) => n ? n + ['d', 'h', 'm'][i] : '').filter(Boolean).join(' ');
}

function resolveDeadline(metric: UsageMetric, measuredAt: string | undefined, now: number): number | undefined {
  const absolute = Date.parse(metric.resetsAt ?? '');
  if (Number.isFinite(absolute)) return absolute;
  const seconds = metric.resetsInSeconds ?? parseAgentTankResetCountdown(metric.resetsIn);
  const observed = Date.parse(measuredAt ?? '');
  if (seconds === undefined || !Number.isFinite(seconds) || seconds < 0 || !Number.isFinite(observed) || observed > now) return undefined;
  const derived = new Date(observed + seconds * 1000).getTime();
  return Number.isFinite(derived) ? derived : undefined;
}

export function usageReset(metric: UsageMetric, measuredAt: string | undefined, now: number): UsageReset {
  const deadline = resolveDeadline(metric, measuredAt, now);
  if (deadline === undefined) {
    // A legacy daemon may give only the reported duration, without capture
    // time. Show it as historical, not as the time remaining right now.
    const seconds = metric.resetsInSeconds ?? parseAgentTankResetCountdown(metric.resetsIn);
    return { remaining: seconds !== undefined && seconds > 0 && Number.isFinite(new Date(seconds * 1000).getTime())
      ? `${duration(seconds * 1000)} at last reading · exact time unavailable` : 'Not reported' };
  }
  const left = deadline - now;
  if (metric.stale || left <= 0) return { deadline, remaining: 'Awaiting fresh reading' };
  const result = { deadline, remaining: `in ${duration(left)}` };
  // Chart ranges may default to five hours or approximate a calendar month;
  // neither is evidence of an actual fixed-length quota window.
  const cycle = metric.cycle;
  if (metric.cycleUnreported || !cycle || !['session', 'five_hour', 'daily', 'weekly'].includes(cycle)) return result;
  const length = AGENT_TANK_CYCLE_DURATIONS_MS[cycle];
  if (left > length) return result;
  return { ...result, periodStart: deadline - length, elapsedPercent: 100 * (1 - left / length) };
}
