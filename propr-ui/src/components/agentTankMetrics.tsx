import React from 'react';
import { agentTankWindowKey, type AgentTankUsageWindow } from '@propr/shared';
import type { AgentUsageData } from '../api/revertApi';
import { formatDateTime } from '../utils/dateFormat';
import { getModelDisplayName } from '../utils/modelDisplay';
import { stripRemainingSuffix } from '../utils/usageMetricLabels';

// Visible provider labels keyed by ProPR-facing provider key.
const PROVIDER_DISPLAY_NAMES: Record<string, string> = {
  antigravity: 'Antigravity',
  claude: 'Claude', codex: 'Codex', gemini: 'Gemini', grok: 'Grok',
  opencode: 'OpenCode',
};

// Order providers appear in the status list. Codex must appear before Antigravity.
// Unknown providers retain their original relative order after these.
const PROVIDER_ORDER = ['claude', 'gemini', 'codex', 'antigravity', 'grok', 'opencode'];

export function getProviderDisplayName(name: string): string {
  const label = PROVIDER_DISPLAY_NAMES[name.toLowerCase()];
  return typeof label === 'string' ? label : name.charAt(0).toUpperCase() + name.slice(1);
}

export function accountDisplayName(agent: AgentUsageData): string {
  return agent.accountProvider && agent.accountProvider !== agent.name ? agent.name : getProviderDisplayName(agent.name);
}

export function accountStatusLabel(agent: AgentUsageData): string | undefined {
  if (agent.identityUnverified) return 'Account unverified';
  if (agent.accountState === 'unknown') return 'Not measured';
  if (agent.accountState === 'error' && !agent.windows?.length) return 'Unavailable';
  return undefined;
}

export function getProviderRank(name: string): number {
  const idx = PROVIDER_ORDER.indexOf(name.toLowerCase());
  return idx === -1 ? PROVIDER_ORDER.length : idx;
}

// Antigravity quota windows arrive as "<pool> · <window> Limit" (after the
// "Remaining" suffix is stripped). At the sidebar's label width the pool name
// alone fills the row, so "Claude and GPT · Weekly Limit" and "Claude and GPT ·
// Five Hour Limit" both truncated to "Claude and …". The pool becomes a
// sub-header over its windows instead, and each row names only its window —
// as short as Claude's and Codex's "Session" / "Weekly". The full name stays in
// the tooltip.
const ANTIGRAVITY_WINDOW_LABELS: Record<string, string> = {
  weekly: 'Weekly',
  'five hour': '5h',
};

function parseAntigravityQuotaWindow(fullName: string): { group: string; label: string } | null {
  const match = fullName.match(/^(.+?)\s*·\s*(.+?)\s+Limit$/i);
  if (!match) return null;
  const windowName = match[2].trim();
  return {
    group: match[1].trim(),
    label: ANTIGRAVITY_WINDOW_LABELS[windowName.toLowerCase()] ?? windowName,
  };
}

// Map Antigravity thinking-level suffixes to compact bold badges.
const ANTIGRAVITY_LEVEL_BADGES: Record<string, string> = {
  medium: 'M',
  high: 'H',
  low: 'L',
};

// Shorten an Antigravity model name for display while keeping the full name for tooltips.
// `(Medium)` -> bold `M`, `(High)` -> bold `H`, `(Low)` -> bold `L`, `(Thinking)` removed.
function formatAntigravityModelLabel(fullName: string): { display: React.ReactNode; plain: string } {
  const withoutThinking = fullName.replace(/\s*\(Thinking\)/gi, '').trim();
  const levelMatch = withoutThinking.match(/\s*\((Medium|High|Low)\)/i);

  if (levelMatch) {
    const badge = ANTIGRAVITY_LEVEL_BADGES[levelMatch[1].toLowerCase()];
    const base = withoutThinking.replace(levelMatch[0], '').trim();
    return {
      display: (
        <>
          {base} <strong className="font-bold">{badge}</strong>
        </>
      ),
      plain: `${base} ${badge}`,
    };
  }

  return { display: withoutThinking, plain: withoutThinking };
}

// Quota consumed past half the budget is worth noticing, past four fifths is
// worth acting on.
const USAGE_WARNING_PERCENT = 50;
const USAGE_CRITICAL_PERCENT = 80;

// Normal consumption uses the workspace accent; warning and critical
// thresholds remain distinct even in the folded sidebar.
export function getStatusColor(percent: number): string {
  if (percent > USAGE_CRITICAL_PERCENT) return 'bg-red-400';
  if (percent > USAGE_WARNING_PERCENT) return 'bg-orange-300';
  return 'bg-teal-600';
}

// Text follows the same thresholds as the bar, but at a darker step: these are
// small numerals, so they need readable contrast rather than the bar's pastel.
export function getTextColor(percent: number): string {
  if (percent > USAGE_CRITICAL_PERCENT) return 'text-red-600';
  if (percent > USAGE_WARNING_PERCENT) return 'text-orange-700';
  return 'text-slate-600';
}

// Only round the readout: the bar, warning thresholds and history use the
// measured value. Subtracting a remaining quota from 100 can otherwise expose
// binary floating-point tails (e.g. 10.980000000000004%).
export function formatUsagePercent(percent: number): string {
  const rounded = Math.round(percent * 100) / 100;
  if (rounded === 0 && percent > 0) return '<0.01%';
  if (rounded === 100 && percent < 100) return '>99.99%';
  return `${rounded}%`;
}

export interface UsageMetric {
  label: string;
  // Optional rich display (e.g. bold thinking-level badge). Falls back to `label`.
  displayLabel?: React.ReactNode;
  // Optional explicit tooltip text (e.g. full Antigravity model name).
  title?: string;
  // Optional pool the metric belongs to (e.g. Antigravity's "Claude and GPT"),
  // rendered as a sub-header above its consecutive rows.
  group?: string;
  percent: number;
  resetsIn?: string;
  resetsAt?: string;
  stale?: boolean;
  // Agent Tank history series key (`session`, `weeklyAll`, `fiveHour`,
  // `model:<quota>`), so the row can look up its own usage line.
  historyKey?: string;
  // Quota cycle (`session`, `five_hour`, `weekly`, `daily`), which sets how
  // long one period of that line is.
  cycle?: string;
}

// Antigravity reports its cycles under CLI names; history uses window types.
const ANTIGRAVITY_CYCLES: Record<string, string> = {
  weekly: 'weekly',
  fiveHour: 'five_hour',
  sessionAgy: 'session',
  daily: 'daily',
};

const ANTIGRAVITY_CYCLE_LABELS: Record<string, string> = {
  weekly: 'Weekly',
  fiveHour: '5h',
};

// A grouped Antigravity quota names its pool explicitly. Agent Tank qualifies a
// shared limit as "<pool> · Weekly Limit", but a pool tracked on its own - the
// separate Gemini 4 Argon quota - arrives as "Gemini 4 Argon Weekly Limit" with
// `group` set, which the "·" pattern cannot split.
function groupedAntigravityQuota(
  model: { model: string; group?: string; cycle?: string },
  quotaName: string,
): { group: string; label: string } | null {
  if (!model.group) return null;
  const rest = quotaName.toLowerCase().startsWith(model.group.toLowerCase())
    ? quotaName.slice(model.group.length).replace(/^\s*·?\s*/, '').replace(/\s+Limit$/i, '').trim()
    : '';
  if (!rest || /^(weekly|five hour|5h)$/i.test(rest)) {
    const label = (model.cycle && ANTIGRAVITY_CYCLE_LABELS[model.cycle])
      ?? (rest ? (ANTIGRAVITY_WINDOW_LABELS[rest.toLowerCase()] ?? rest) : null);
    if (label) return { group: model.group, label };
  }
  return null;
}

// Canonical windows carry verbose provider labels, even when the pool is
// already a heading. Shorten recognized cycles only; custom quotas with the
// same cycle can have different meanings. Keep the original label for history,
// accessibility and the reset tooltip.
function windowDisplayLabel(label: string, group?: string): string | undefined {
  let name = stripRemainingSuffix(label);
  if (group && name.toLowerCase().startsWith(group.toLowerCase())) {
    name = name.slice(group.length).replace(/^\s*·?\s*/, '');
  }
  if (/^current session$/i.test(name)) return 'Session';
  if (/^(5h|five hour)( limit)?$/i.test(name)) return '5h';
  if (/^(weekly( limit)?|current week)$/i.test(name)
    || name.toLowerCase() === `current week (${group ?? 'all models'})`.toLowerCase()) return 'Weekly';
  return undefined;
}

function windowPresentation(provider: string, window: AgentTankUsageWindow, label: string) {
  const group = window.model && window.model !== label
    ? window.model
    : parseAntigravityQuotaWindow(stripRemainingSuffix(label))?.group;
  const displayLabel = windowDisplayLabel(label, group);
  // Claude's Fable allowance is a peer of Weekly, not a pool of windows.
  // Keep the full label and series identity for resets, history and accessibility.
  if (provider === 'claude' && window.type === 'weekly'
    && window.model?.toLowerCase() === 'fable' && displayLabel === 'Weekly') {
    return { group: undefined, displayLabel: 'Fable' };
  }
  return { group, displayLabel };
}

function canonicalMetrics(agent: AgentUsageData): UsageMetric[] {
  const metrics: UsageMetric[] = [];
  if (agent.windows?.length) {
    const provider = agent.accountProvider ?? agent.name;
    for (const window of agent.windows) {
      const percent = window.used_percent ?? (window.remaining_percent === null ? null : 100 - window.remaining_percent);
      if (typeof percent !== 'number' || !Number.isFinite(percent) || percent < 0 || percent > 100) continue;
      const label = window.label || window.type;
      const resetTime = formatDateTime(window.resets_at);
      metrics.push({
        label, ...windowPresentation(provider, window, label),
        percent, cycle: window.type, historyKey: agentTankWindowKey(provider, window),
        ...(agent.accountState === 'stale' || agent.accountState === 'error' ? { stale: true } : {}),
        ...(window.resets_at && resetTime ? { resetsAt: window.resets_at, title: `${stripRemainingSuffix(label)} · Resets at ${resetTime}` } : {}),
      });
    }
  }
  return metrics;
}

// Extract all usage metrics from agent data
export function getAllMetrics(agent: AgentUsageData): UsageMetric[] {
  const metrics: UsageMetric[] = [];
  if (accountStatusLabel(agent)) return metrics;
  if (agent.windows?.length) {
    const canonical = canonicalMetrics(agent);
    if (canonical.length || agent.accountProvider) return canonical;
  }
  return legacyMetrics(agent);
}

function legacyMetrics(agent: AgentUsageData): UsageMetric[] {
  const metrics: UsageMetric[] = [];
  if (!agent.usage) return metrics;

  // Claude metrics
  if (agent.usage.session) {
    metrics.push({
      label: 'Session',
      percent: agent.usage.session.percent,
      resetsIn: agent.usage.session.resetsIn,
      historyKey: 'session',
      cycle: 'session'
    });
  }
  if (agent.usage.weeklyAll) {
    metrics.push({
      label: 'Weekly',
      percent: agent.usage.weeklyAll.percent,
      resetsIn: agent.usage.weeklyAll.resetsIn,
      historyKey: 'weeklyAll',
      cycle: 'weekly'
    });
  }
  if (agent.usage.weeklySonnet) {
    metrics.push({
      label: 'Sonnet',
      percent: agent.usage.weeklySonnet.percent,
      resetsIn: agent.usage.weeklySonnet.resetsIn,
      historyKey: 'weeklySonnet',
      cycle: 'weekly'
    });
  }
  if (agent.usage.weeklyFable) {
    metrics.push({
      label: 'Fable',
      percent: agent.usage.weeklyFable.percent,
      resetsIn: agent.usage.weeklyFable.resetsIn,
      historyKey: 'weeklyFable',
      cycle: 'weekly'
    });
  }
  // Gemini / Antigravity models
  if (agent.usage.models) {
    const isAntigravity = ['antigravity', 'agy'].includes((agent.accountProvider ?? agent.name).toLowerCase());
    for (const model of agent.usage.models) {
      const history = {
        historyKey: `model:${model.model}`,
        cycle: (model.cycle && ANTIGRAVITY_CYCLES[model.cycle]) ?? 'session',
      };
      if (isAntigravity) {
        // Quota windows already carry product labels, not model IDs. Preserve
        // their spelling (e.g. "Claude and GPT") before formatting model IDs.
        const quotaName = stripRemainingSuffix(model.model);
        const quotaWindow = parseAntigravityQuotaWindow(quotaName) ?? groupedAntigravityQuota(model, quotaName);
        if (quotaWindow) {
          metrics.push({
            label: quotaWindow.label,
            group: quotaWindow.group,
            title: quotaName,
            percent: model.percentUsed,
            resetsIn: model.resetsIn,
            ...history
          });
          continue;
        }
        // Keep the full model name (incl. "Gemini" prefix and thinking level) for the tooltip,
        // but shorten the visible label.
        const fullName = stripRemainingSuffix(getModelDisplayName(model.model));
        const { display, plain } = formatAntigravityModelLabel(fullName);
        metrics.push({
          label: plain,
          displayLabel: display,
          title: fullName,
          percent: model.percentUsed,
          resetsIn: model.resetsIn,
          ...history
        });
      } else {
        metrics.push({
          label: stripRemainingSuffix(getModelDisplayName(model.model, { compactGemini: true })),
          percent: model.percentUsed,
          resetsIn: model.resetsIn,
          ...history
        });
      }
    }
  }

  // Codex metrics - fiveHour (session) first, then weekly
  if (agent.usage.fiveHour) {
    metrics.push({
      label: 'Session',
      percent: agent.usage.fiveHour.percentUsed,
      resetsIn: agent.usage.fiveHour.resetsIn,
      historyKey: 'fiveHour',
      cycle: 'five_hour'
    });
  }
  // Codex weekly uses percentUsed, not percent
  if (agent.usage.weekly && !agent.usage.weeklyAll) {
    const weeklyData = agent.usage.weekly as { percentUsed?: number; percent?: number; resetsIn?: string };
    metrics.push({
      label: 'Weekly',
      percent: weeklyData.percentUsed ?? weeklyData.percent ?? 0,
      resetsIn: weeklyData.resetsIn,
      historyKey: 'weekly',
      cycle: 'weekly'
    });
  }

  // Grok and OpenCode Go monthly quota
  if (agent.usage.monthly) {
    metrics.push({
      label: 'Monthly',
      percent: agent.usage.monthly.percentUsed,
      resetsIn: agent.usage.monthly.resetsIn,
      historyKey: 'monthly',
      cycle: 'monthly'
    });
  }

  return metrics;
}

// Get primary metric for collapsed view
export function getPrimaryMetric(agent: AgentUsageData): UsageMetric | null {
  const metrics = getAllMetrics(agent);
  return metrics.length > 0 ? metrics[0] : null;
}

// Rows with an explicit tooltip (Antigravity, whose visible label is shortened)
// must still report their reset countdown — the same "Resets in ..." suffix every
// other provider's rows get — so the two are composed rather than one replacing
// the other. Agent Tank omits the countdown for quotas it has no window for.
export function getMetricTooltip(metric: UsageMetric): string {
  const resets = metric.resetsIn ? `Resets in ${metric.resetsIn}` : null;
  if (metric.title) return resets ? `${metric.title} · ${resets}` : metric.title;
  const label = stripRemainingSuffix(metric.label);
  return metric.displayLabel && resets ? `${label} · ${resets}` : resets ?? label;
}
