import type {
  RunnerConnectionState, RunnerHealth, RunnerLoad, RunnerMachineState, RunnerRate, RunnerRateSource, RunnerStatus, RunnerWaitReasons,
} from '../../../api/runnersApi';
import { formatComputeCost, formatMemory } from '../../../components/TaskDetails/computeUsage';
import { formatCount } from '../../../utils/dateFormat';

/** Built-in runners are configured from the environment: their limit, rate and state cannot be changed here. */
export const BUILT_IN_REFUSAL = 'Built-in runners are configured from the environment (PROPR_AGENT_RUNTIME and its variables), not here.';

/** `45s`, `12m`, `2h 5m`, `3d 4h`. */
export function formatAge(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return '—';
  const whole = Math.floor(seconds);
  if (whole < 60) return `${whole}s`;
  const minutes = Math.floor(whole / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ${minutes % 60}m`;
  return `${Math.floor(hours / 24)}d ${hours % 24}h`;
}

/** A machine's cost so far: `$0.42`, or `—` when no rate is known. */
export const formatMachineCost = (cost: number | null): string =>
  (typeof cost === 'number' && Number.isFinite(cost) ? formatComputeCost(cost) : '—');

export const RATE_SOURCE_LABELS: Record<RunnerRateSource, string> = {
  operator: 'runner rate',
  provider: 'provider price',
  rate_table: 'rate table',
  none: 'no rate',
};

/** `$0.12/h · runner rate`, `measured usage · rate table`, or `No rate`. */
export function formatRunnerRate(runner: Pick<RunnerStatus, 'hourlyUsd' | 'rateSource' | 'rate'>): string {
  if (runner.rateSource === 'none') return 'No rate';
  const source = RATE_SOURCE_LABELS[runner.rateSource];
  if (typeof runner.hourlyUsd === 'number') return `$${runner.hourlyUsd.toFixed(runner.hourlyUsd < 0.1 ? 3 : 2)}/h · ${source}`;
  return `measured usage · ${source}`;
}

/** The rate's parts for a tooltip: `$0.40/h, $0.00001/CPU-s, billed while idle`. */
export function describeRate(rate: RunnerRate | null): string {
  if (!rate) return 'No rate set on the runner';
  const parts = [
    typeof rate.perHourUsd === 'number' && `$${rate.perHourUsd}/h`,
    typeof rate.perCpuSecondUsd === 'number' && `$${rate.perCpuSecondUsd}/CPU-s`,
    typeof rate.perGiBHourUsd === 'number' && `$${rate.perGiBHourUsd}/GiB-h`,
    typeof rate.monthlyUsd === 'number' && `$${rate.monthlyUsd}/month`,
    rate.billedWhileIdle && 'billed while idle',
  ].filter(Boolean);
  return parts.length ? parts.join(', ') : 'No rate set on the runner';
}

export const CONNECTION_LABELS: Record<RunnerConnectionState, string> = {
  connected: 'Connected',
  disconnected: 'Disconnected',
  pending: 'Pending',
  revoked: 'Revoked',
  not_applicable: 'Local',
};

/** Connected is active (teal), disconnected needs attention (amber), revoked recedes (gray). */
export const CONNECTION_CLASSES: Record<RunnerConnectionState, string> = {
  connected: 'border-teal-200 bg-teal-50 text-teal-800',
  disconnected: 'border-amber-300 bg-white text-amber-800',
  pending: 'border-blue-200 bg-blue-50 text-blue-800',
  revoked: 'border-slate-200 bg-white text-slate-500',
  not_applicable: 'border-slate-200 bg-slate-50 text-slate-600',
};

export const HEALTH_LABELS: Record<RunnerHealth, string> = {
  ok: 'Healthy',
  disabled: 'Disabled',
  disconnected: 'Disconnected',
  at_limit: 'At limit',
};

export const HEALTH_CLASSES: Record<RunnerHealth, string> = {
  ok: 'text-slate-500',
  disabled: 'text-slate-500',
  disconnected: 'text-red-700',
  at_limit: 'text-amber-700',
};

export const MACHINE_STATE_CLASSES: Record<RunnerMachineState, string> = {
  provisioning: 'text-blue-700',
  starting: 'text-blue-700',
  ready: 'text-teal-700',
  destroying: 'text-amber-700',
  destroyed: 'text-slate-400',
};

const WAIT_REASON_LABELS: Record<keyof RunnerWaitReasons, string> = {
  globalLimit: 'global limit',
  agentCeiling: 'agent ceiling',
  runnerLimit: 'runner limit',
  recovering: 'recovering',
  starting: 'starting',
};

/** `2 global limit, 1 runner limit`, or `No waiting launches`. */
export function describeWaitReasons(reasons: RunnerWaitReasons | null | undefined): string {
  if (!reasons) return 'No waiting launches';
  const parts = (Object.keys(WAIT_REASON_LABELS) as Array<keyof RunnerWaitReasons>)
    .filter(key => (reasons[key] ?? 0) > 0)
    .map(key => `${formatCount(reasons[key])} ${WAIT_REASON_LABELS[key]}`);
  return parts.length ? parts.join(', ') : 'No waiting launches';
}

/** `inferred 4 · operator 2 · effective 2`, with `—` for an unbounded value. */
export const formatLimit = (value: number | null): string => (value === null ? '—' : formatCount(value));

/** `1.5 / 8 cores · 2.1 GiB / 16 GiB`; null when nothing was sampled. */
export function formatLoad(load: RunnerLoad | null): string | null {
  if (!load) return null;
  const cpu = typeof load.cpuCores === 'number'
    ? `${load.cpuCores.toFixed(1)}${typeof load.cpuTotal === 'number' ? ` / ${load.cpuTotal}` : ''} cores`
    : null;
  const memory = typeof load.memoryBytes === 'number'
    ? `${formatMemory(load.memoryBytes)}${typeof load.memoryTotalBytes === 'number' ? ` / ${formatMemory(load.memoryTotalBytes)}` : ''}`
    : null;
  const parts = [cpu, memory].filter(Boolean);
  return parts.length ? parts.join(' · ') : null;
}

/** `darwin/arm64`, or null when the runner has not reported a platform. */
export const formatPlatform = (runner: Pick<RunnerStatus, 'os' | 'arch'>): string | null =>
  (runner.os || runner.arch ? [runner.os ?? '?', runner.arch ?? '?'].join('/') : null);

export interface RateDraft {
  perHourUsd: string;
  perCpuSecondUsd: string;
  perGiBHourUsd: string;
  monthlyUsd: string;
  billedWhileIdle: boolean;
}

export const RATE_FIELDS: Array<{ key: Exclude<keyof RateDraft, 'billedWhileIdle'>; label: string }> = [
  { key: 'perHourUsd', label: 'Per hour (USD)' },
  { key: 'perCpuSecondUsd', label: 'Per CPU-second (USD)' },
  { key: 'perGiBHourUsd', label: 'Per GiB-hour (USD)' },
  { key: 'monthlyUsd', label: 'Monthly (USD)' },
];

export const rateDraftOf = (rate: RunnerRate | null): RateDraft => ({
  perHourUsd: rate?.perHourUsd?.toString() ?? '',
  perCpuSecondUsd: rate?.perCpuSecondUsd?.toString() ?? '',
  perGiBHourUsd: rate?.perGiBHourUsd?.toString() ?? '',
  monthlyUsd: rate?.monthlyUsd?.toString() ?? '',
  billedWhileIdle: Boolean(rate?.billedWhileIdle),
});

/** The rate a draft saves, null for an empty draft (clears the rate), or an error naming the field. */
export function rateFromDraft(draft: RateDraft): { rate: RunnerRate | null } | { error: string } {
  const rate: RunnerRate = {};
  for (const { key, label } of RATE_FIELDS) {
    const text = draft[key].trim();
    if (!text) continue;
    const value = Number(text);
    if (!Number.isFinite(value) || value < 0) return { error: `${label} must be a non-negative number` };
    rate[key] = value;
  }
  if (Object.keys(rate).length === 0) return { rate: null };
  if (draft.billedWhileIdle) rate.billedWhileIdle = true;
  return { rate };
}

/** A whole number at least `min`, or an error; empty text is `undefined` when `optional`. */
export function parseWholeNumber(text: string, label: string, min: number, optional = false): { value?: number; error?: string } {
  const trimmed = text.trim();
  if (!trimmed) return optional ? {} : { error: `${label} is required` };
  if (!/^\d+$/.test(trimmed)) return { error: `${label} must be a whole number` };
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value) || value < min) return { error: `${label} must be at least ${min}` };
  return { value };
}
