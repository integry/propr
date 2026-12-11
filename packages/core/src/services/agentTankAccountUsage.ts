import type { AgentStatusResponse, AgentTankUsageWindow } from './agentTankTypes.js';

interface AccountWindow {
  percent: number;
  resetsAt?: Date;
}

function percent(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 100 ? value : undefined;
}

function resetTime(absolute: unknown, seconds: unknown, capturedAt: Date): Date | undefined {
  const absoluteMs = typeof absolute === 'string' ? Date.parse(absolute) : NaN;
  if (Number.isFinite(absoluteMs)) return new Date(absoluteMs);
  if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds < 0) return undefined;
  const reset = new Date(capturedAt.getTime() + seconds * 1000);
  return Number.isFinite(reset.getTime()) ? reset : undefined;
}

function legacyWindow(usage: Record<string, unknown>, keys: string[], capturedAt: Date): AccountWindow | undefined {
  for (const key of keys) {
    const entry = usage[key];
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const window = entry as Record<string, unknown>;
    const left = percent(window.percentLeft);
    const used = percent(window.percentUsed) ?? percent(window.percent) ?? (left !== undefined ? 100 - left : undefined);
    if (used !== undefined) return { percent: used, resetsAt: resetTime(window.resetsAt, window.resetsInSeconds, capturedAt) };
  }
  return undefined;
}

function canonicalWindow(windows: AgentTankUsageWindow[] | undefined, types: string[], capturedAt: Date): AccountWindow | undefined {
  // A model/group quota is never evidence for an account-wide cap.
  for (const window of windows ?? []) {
    if (window.model !== null || !types.includes(window.type)) continue;
    const used = percent(window.used_percent);
    const remaining = percent(window.remaining_percent);
    const value = used ?? (remaining !== undefined ? 100 - remaining : undefined);
    if (value !== undefined) return { percent: value, resetsAt: resetTime(window.resets_at, window.resets_in_seconds, capturedAt) };
  }
  return undefined;
}

/** One projection of account-wide windows for both synthetic admission and the run cost gate. */
export function accountUsageWindows(status: AgentStatusResponse, capturedAt: Date) {
  return {
    session: canonicalWindow(status.windows, ['session', 'five_hour'], capturedAt)
      ?? legacyWindow(status.usage, ['session', 'fiveHour'], capturedAt),
    weekly: canonicalWindow(status.windows, ['weekly'], capturedAt)
      ?? legacyWindow(status.usage, ['weeklyAll', 'weekly', 'week'], capturedAt),
  };
}
