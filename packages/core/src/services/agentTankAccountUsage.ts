import { agentTankWindowKey, parseAgentTankResetCountdown } from '@propr/shared';
import type { AgentStatusResponse, AgentTankUsageWindow } from './agentTankTypes.js';

type Value = Record<string, unknown>;

function record(value: unknown): Value | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Value : undefined;
}

function percent(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 100 ? value : undefined;
}

function resetTime(absolute: unknown, seconds: unknown, capturedAt: Date): string | null {
  const ms = typeof absolute === 'string' ? Date.parse(absolute) : NaN;
  if (Number.isFinite(ms)) return new Date(ms).toISOString();
  if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds < 0) return null;
  const reset = new Date(capturedAt.getTime() + seconds * 1000);
  return Number.isFinite(reset.getTime()) ? reset.toISOString() : null;
}

interface WindowInput {
  type: string; label: string; model: string | null; used: unknown; remaining: unknown;
  absolute: unknown; seconds: unknown; metricKey?: string;
  displayResetInSeconds?: number; modelSessionCycleReported?: boolean;
}

function makeWindow(input: WindowInput, capturedAt: Date): AgentTankUsageWindow | undefined {
  const { type, label, model, used, remaining, absolute, seconds, metricKey,
    displayResetInSeconds, modelSessionCycleReported } = input;
  const left = percent(remaining);
  const value = percent(used) ?? (left !== undefined ? 100 - left : undefined);
  if (!type || type === 'unknown' || value === undefined) return undefined;
  return { type, label: label || type, model, used_percent: value, remaining_percent: 100 - value,
    resets_at: resetTime(absolute, seconds, capturedAt),
    // Relative offsets describe the original capture. Never rebase them when a snapshot is re-read.
    resets_in_seconds: typeof seconds === 'number' && Number.isFinite(seconds) && seconds >= 0 ? seconds : null,
    ...(metricKey ? { metricKey } : {}),
    ...(typeof displayResetInSeconds === 'number' && displayResetInSeconds >= 0
      && Number.isFinite(displayResetInSeconds) ? { displayResetInSeconds } : {}),
    ...(type === 'session' && model !== null && typeof modelSessionCycleReported === 'boolean' ? { modelSessionCycleReported } : {}),
  };
}

const sections: ReadonlyArray<readonly [string, string, string, string | null]> = [
  ['session', 'session', 'Current session', null], ['fiveHour', 'five_hour', '5h limit', null],
  ['weeklyAll', 'weekly', 'Current week (all models)', null], ['weekly', 'weekly', 'Weekly limit', null],
  ['week', 'weekly', 'Current week', null], ['weeklySonnet', 'weekly', 'Current week (Sonnet)', 'Sonnet'],
  ['weeklyFable', 'weekly', 'Current week (Fable)', 'Fable'],
  // Grok and OpenCode Go report a monthly limit alongside their other windows.
  ['monthly', 'monthly', 'Monthly limit', null],
];
const modelCycles: Record<string, string> = { fiveHour: 'five_hour', sessionAgy: 'session' };

function legacyWindows(usage: Value, capturedAt: Date): AgentTankUsageWindow[] {
  const windows: AgentTankUsageWindow[] = [];
  function addSections(source: Value, scope: string | null) {
    for (const [key, type, defaultLabel, implicitScope] of sections) {
      const row = record(source[key]);
      if (!row) continue;
      const model = scope || implicitScope;
      const label = typeof row.label === 'string' && row.label ? row.label : defaultLabel;
      const window = makeWindow({ type, label: scope ? `${scope} ${label}` : label, model,
        used: percent(row.percentUsed) ?? row.percent, remaining: row.percentLeft, absolute: row.resetsAt,
        seconds: row.resetsInSeconds, displayResetInSeconds: parseAgentTankResetCountdown(row.resetsIn), metricKey: scope ? `${scope}:${key}` : key }, capturedAt);
      if (window) windows.push(window);
    }
  }
  addSections(usage, null);
  for (const value of Array.isArray(usage.modelLimits) ? usage.modelLimits : []) {
    const row = record(value);
    if (row && typeof row.name === 'string' && row.name) addSections(row, row.name);
  }
  for (const value of Array.isArray(usage.models) ? usage.models : []) {
    const row = record(value);
    if (!row || typeof row.model !== 'string' || !row.model) continue;
    const cycle = typeof row.cycle === 'string' ? row.cycle : undefined;
    const type = cycle ? (modelCycles[cycle] ?? cycle) : 'session';
    const model = typeof row.group === 'string' && row.group ? row.group : row.model;
    const left = percent(row.usageLeft);
    const window = makeWindow({ type, label: row.model, model, used: left !== undefined ? 100 - left : row.percentUsed,
      remaining: left, absolute: row.resetsAt, seconds: row.resetsInSeconds, displayResetInSeconds: parseAgentTankResetCountdown(row.resetsIn),
      modelSessionCycleReported: Boolean(cycle), metricKey: `model:${row.model}` }, capturedAt);
    if (window) windows.push(window);
  }
  return windows;
}

/**
 * Older Antigravity names the quota "Gemini 4 Argon Weekly Limit" with no
 * cycle/group metadata; its canonical counterpart calls the pool "Gemini 4
 * Argon" and specifies `weekly`. Match explicit cycle suffixes only.
 */
function namedLegacyPool(raw: AgentTankUsageWindow, canonical: AgentTankUsageWindow): boolean {
  if (!canonical.model || !raw.model) return false;
  const match = /^(.*?)\s+(?:·\s*)?(weekly|daily|five hour|5h|session)\s+limit(?:\s+remaining)?$/i.exec(raw.label);
  if (!match) return false;
  const cycle = ['five hour', '5h'].includes(match[2].toLowerCase()) ? 'five_hour' : match[2].toLowerCase();
  const pool = match[1].trim().toLowerCase();
  return cycle === canonical.type && pool === canonical.model.trim().toLowerCase();
}

function canonicalWindow(input: AgentTankUsageWindow, capturedAt: Date) {
  if (!input || typeof input.type !== 'string' || (input.model !== null && typeof input.model !== 'string')) return;
  return makeWindow({ ...input, used: input.used_percent, remaining: input.remaining_percent,
    absolute: input.resets_at, seconds: input.resets_in_seconds,
    // Older persisted rows carry a legacy model key but no provenance.
    modelSessionCycleReported: input.modelSessionCycleReported ?? !input.metricKey?.startsWith('model:'), }, capturedAt);
}

function mergeLegacyWindowMetadata(window: AgentTankUsageWindow, raw: AgentTankUsageWindow | undefined, provider: string): void {
  window.metricKey ??= raw?.metricKey ?? agentTankWindowKey(provider, window);
  window.resets_at ??= raw?.resets_at ?? null;
  const displaySeconds = window.displayResetInSeconds ?? raw?.displayResetInSeconds;
  if (displaySeconds !== undefined) window.displayResetInSeconds = displaySeconds;
}

/** Preserve every measured scope, deriving absolute reset instants only at capture time. */
export function normalizeUsageWindows(status: AgentStatusResponse, provider: string, capturedAt: Date): AgentTankUsageWindow[] {
  const legacy = legacyWindows(status.usage ?? {}, capturedAt);
  const normalized: AgentTankUsageWindow[] = [];
  const covered = new Set<string>();
  const consumed = new Set<AgentTankUsageWindow>();
  const agy = provider === 'agy' || provider === 'antigravity';
  const scope = (w: AgentTankUsageWindow) => JSON.stringify([w.type === 'five_hour' ? 'session' : w.type, w.model,
    w.model && agy ? w.label : '']);
  for (const input of status.windows ?? []) {
    const w = canonicalWindow(input, capturedAt);
    if (!w) continue;
    const id = scope(w);
    if (covered.has(id)) continue;
    const matching = agy ? legacy.filter(row => !consumed.has(row) && namedLegacyPool(row, w)) : [];
    const raw = legacy.find(row => scope(row) === id) ?? (matching.length === 1 ? matching[0] : undefined);
    if (raw) consumed.add(raw);
    mergeLegacyWindowMetadata(w, raw, provider);
    normalized.push(w);
    covered.add(id);
  }
  for (const row of legacy) {
    if (consumed.has(row) || covered.has(scope(row))) continue;
    normalized.push(row);
    covered.add(scope(row));
  }
  return normalized;
}

/** Only an account-level observation can stand in for an account-wide cap. */
export function accountUsageWindows(status: AgentStatusResponse, capturedAt: Date) {
  const windows = normalizeUsageWindows(status, status.accountProvider ?? status.name, capturedAt);
  function pick(types: string[]) {
    const window = windows.find(w => w.model === null && types.includes(w.type));
    return window && window.used_percent !== null ? {
      percent: window.used_percent, resetsAt: window.resets_at ? new Date(window.resets_at) : undefined,
    } : undefined;
  }
  return { session: pick(['session', 'five_hour']), weekly: pick(['weekly']), exhaustedModels: windows.filter(w => w.model && w.used_percent !== null && w.used_percent >= 100).map(w => w.model!) };
}
