import React, { useState, useEffect } from 'react';
import { ChevronDown, ChevronRight, Gauge, RefreshCw } from 'lucide-react';
import { getAgentTankUsage, AgentTankUsageResponse, AgentUsageData } from '../api/revertApi';
import { ProviderLogo } from './ui/ProviderLogo';
import {
  getAllMetrics,
  accountDisplayName,
  accountStatusLabel,
  getProviderRank,
  type UsageMetric,
} from './agentTankMetrics';
import { SIDEBAR_ICON_STROKE_WIDTH, SIDEBAR_ICON_STROKE_CLASS } from './icons/sidebarIconStroke';
import { useAgentUsageAccountRevision } from '../hooks/useAgentUsageAccountRevision';
import { useLiveResource } from '../hooks/useLiveResource';
import { useManualUsageRefresh } from './agentTankManualRefresh';
import { usageReset, type UsageReset } from './usageHistory/usageReset';
import { UsageMetricHistoryTrigger } from './usageHistory/UsageMetricHistoryOverlay';
import { noteAgentTankUsageEnabled } from './usageHistory/useUsageMetricHistory';
import { describeFreshness, useMinuteClock, type UsageFreshness } from './agentTankUsageFreshness';
import { UsageLoadingPlaceholder } from './AgentTankUsagePlaceholder';
import { useRememberUsageShown } from './agentTankUsageShown';
import { AgentRowStatus, UsageGauge } from './AgentTankRowStatus';
import { rowQuotaErrorDetail } from './agentTankQuotaError';
import { usageSummary, usageSummaryTitle } from './agentTankSummaryItems';
import { UsageSummaryItems } from './AgentTankUsageSummary';

// Which provider rows are expanded is a preference, not session state: someone
// watching Claude's weekly quotas wants the same rows open after a reload.
export const EXPANDED_AGENTS_STORAGE_KEY = 'agent-tank-expanded-agents';

// Storage access throws in private browsing, sandboxed iframes and non-browser
// renderers, and the stored value can be anything a previous version (or a
// user) left behind — so both directions fall back to the default expansion
// rather than taking the widget down with them. `null` means no preference has
// been saved yet, which is what lets the default differ by layout.
function loadExpandedAgents(): Set<string> | null {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return null;
    const stored = window.localStorage.getItem(EXPANDED_AGENTS_STORAGE_KEY);
    if (!stored) return null;
    const parsed = JSON.parse(stored);
    if (!Array.isArray(parsed)) return null;
    return new Set(parsed.filter((name): name is string => typeof name === 'string'));
  } catch {
    return null;
  }
}

function saveExpandedAgents(expanded: Set<string>): void {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return;
    window.localStorage.setItem(EXPANDED_AGENTS_STORAGE_KEY, JSON.stringify([...expanded]));
  } catch {
    // Persistence is a convenience; a storage failure must not break toggling.
  }
}

// Until someone toggles a provider, a lone provider starts open (there is
// nothing else to scan past), and so does every provider on a surface opened
// only to read the numbers (the mobile Usage sheet). Once a preference is
// saved it is shared with the sidebar.
function defaultExpansion(agents: AgentUsageData[], expandAll: boolean): Set<string> {
  return expandAll || agents.length === 1
    ? new Set(agents.map(agent => agent.name))
    : new Set();
}

const MetricRow: React.FC<{ metric: UsageMetric; reset: UsageReset }> = ({ metric, reset }) => (
  <div className="flex min-h-5 min-w-0 items-center gap-1.5 touch:min-h-11">
    <span
      className="min-w-0 flex-1 text-[11px] leading-snug text-slate-600 [overflow-wrap:anywhere]"
    >
      {metric.displayLabel ?? metric.label}
    </span>
    <UsageGauge percent={metric.percent} elapsedPercent={reset.elapsedPercent} />
  </div>
);

const RowChevron: React.FC<{ expanded: boolean }> = ({ expanded }) => {
  const Icon = expanded ? ChevronDown : ChevronRight;
  return <Icon className={`${SIDEBAR_ICON_STROKE_CLASS} w-3 h-3 text-slate-500`} strokeWidth={SIDEBAR_ICON_STROKE_WIDTH} />;
};

// Why an expanded row's quota could not be fetched.
const RowQuotaError: React.FC<{ expanded: boolean; detail?: string }> = ({ expanded, detail }) => expanded && detail ? (
  <p className="mt-1 pl-[22px] text-[10px] leading-snug text-red-600/90" data-testid="usage-row-error">
    {detail}
  </p>
) : null;

interface AgentRowProps {
  agent: AgentUsageData;
  now: number;
  measuredAt?: string;
  /** A failed refresh retained this sample; do not present its reset as current. */
  usageReadFailed?: boolean;
  expanded: boolean;
  onToggle: () => void;
  // Compact sidebar rows stay collapsed: no chevron and no toggle, so a click
  // can't change a saved expansion the row would not show anyway.
  collapsible?: boolean;
  // Set when the row is the last known measurement rather than a current one:
  // the row is greyed and this text explains it on hover.
  staleTitle?: string;
  // Set when this specific stale row's quota probe failed (from `UsageFreshness.rowFailure`).
  // Pass `null` when freshness resolved no failure for this row.
  staleFailure?: string | null;
}

function accountProvider(agent: AgentUsageData): string {
  return agent.accountProvider ?? agent.name;
}

function providerHeaderClass(expandable: boolean, fullTrack: boolean): string {
  const base = 'relative flex min-w-0 items-center gap-1';
  if (!expandable) return base;
  const interaction = 'cursor-pointer rounded touch:min-h-11 hover:bg-slate-900/5 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-slate-400';
  return `${base} ${interaction}${fullTrack ? ' pb-3' : ''}`;
}

// Button semantics for a row header that toggles its accordion; a row that
// cannot expand gets none, so it is not focusable or announced as a button.
function rowToggleProps(expandable: boolean, expanded: boolean, onToggle: () => void): React.HTMLAttributes<HTMLDivElement> {
  if (!expandable) return {};
  return {
    onClick: onToggle,
    role: 'button',
    tabIndex: 0,
    'aria-expanded': expanded,
    onKeyDown: event => {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        onToggle();
      }
    },
  };
}

function usageTreeRows(metrics: UsageMetric[]) {
  // Grouped metrics get a sub-header row each time their pool changes; their
  // rows are indented one step under it.
  const children: Array<{ group?: string; metric?: UsageMetric }> = [];
  metrics.forEach((metric, idx) => {
    if (metric.group && metric.group !== metrics[idx - 1]?.group) {
      children.push({ group: metric.group });
    }
    children.push({ metric });
  });
  return children;
}

function observedMetrics(agent: AgentUsageData, staleTitle?: string, lastReadFailed?: boolean): UsageMetric[] {
  const metrics = getAllMetrics(agent);
  const lastKnown = staleTitle || lastReadFailed || agent.accountState === 'stale' || agent.accountState === 'error';
  return lastKnown ? metrics.map(metric => ({ ...metric, stale: true })) : metrics;
}

export const AgentRow: React.FC<AgentRowProps> = ({
  agent, now, measuredAt, usageReadFailed, expanded, onToggle, collapsible = true, staleTitle: stale, staleFailure,
}) => {
  const metrics = observedMetrics(agent, stale, usageReadFailed);
  const primaryMetric = metrics[0];
  const resetFor = (metric: UsageMetric) => usageReset(metric, agent.lastUpdated ?? measuredAt, now);
  const quotaErrorDetail = rowQuotaErrorDetail(agent, stale, staleFailure);
  // Only metrics or a distinct error explanation make this an accordion
  // parent. A provider with just a status label is a leaf.
  const expandable = collapsible && (metrics.length > 0 || Boolean(quotaErrorDetail));
  const fullTrack = expandable && !expanded && !agent.error && !quotaErrorDetail && agent.authError !== 'expired';
  const children = usageTreeRows(metrics);

  if (!primaryMetric && !agent.error && !accountStatusLabel(agent)) return null;

  const displayName = accountDisplayName(agent);
  const rowTitle = quotaErrorDetail ?? stale;

  return (
    <div
      className={`min-w-0 py-1 ${stale && !quotaErrorDetail ? 'opacity-50 grayscale' : ''}`}
      data-stale={stale ? 'true' : undefined}
      title={rowTitle}
    >
      <div
        className={providerHeaderClass(expandable, fullTrack)}
        {...rowToggleProps(expandable, expanded, onToggle)}
      >
        <div className="flex min-w-0 flex-1 items-center gap-1.5 text-slate-800">
          {/* Fixed-size chevron slot keeps provider icons and labels on the same
              vertical axis. */}
          <span className="flex h-3.5 w-3.5 flex-none items-center justify-center">
            {expandable && <RowChevron expanded={expanded} />}
          </span>
          <ProviderLogo provider={accountProvider(agent)} className="w-3.5 h-3.5 flex-none" />
          <span className="min-w-0 truncate text-xs font-medium leading-none" title={displayName}>{displayName}</span>
        </div>
        <AgentRowStatus
          agent={agent}
          primaryMetric={primaryMetric}
          elapsedPercent={primaryMetric && resetFor(primaryMetric).elapsedPercent}
          expanded={expanded}
          fullWidth={fullTrack}
          quotaErrorDetail={quotaErrorDetail}
        />
      </div>

      <RowQuotaError expanded={expanded} detail={quotaErrorDetail} />

      {/* Expanded details. The threading rail is drawn as one segment per
          child, each anchored to its own relative row: full-height (top-0
          bottom-0) for every child except the last, whose segment is h-1/2
          (top half only). The segments abut into one continuous line that
          terminates at exactly the vertical center of the final child — by
          construction, independent of row count or row height, so it can
          neither stop short nor overshoot into the space below. The rail
          stays centered under the 14px chevron slot (7px), while the metric
          text is padded to 33px so it lands on the 40px axis of the parent
          label (chevron 14 + gap 6 + icon 14 + gap 6), matching standard
          tree-view text-under-text alignment. */}
      {expanded && metrics.length > 0 && !quotaErrorDetail && (
        <div className="ml-[7px] mt-0.5 min-w-0">
          {children.map((child, idx) => {
            const reset = child.metric && resetFor(child.metric);
            return (
              <div key={idx} className={`relative min-w-0 ${child.metric?.group ? 'pl-[41px]' : 'pl-[33px]'}`}>
                <span
                  aria-hidden="true"
                  className={`absolute left-0 top-0 w-px bg-gray-200 ${
                    idx === children.length - 1 ? 'h-1/2' : 'bottom-0'
                  }`}
                />
                {child.metric && reset ? (
                  // Hovering or tapping a metric opens its last two periods of history.
                  <UsageMetricHistoryTrigger agent={agent.name} metric={child.metric} reset={reset}>
                    <MetricRow metric={child.metric} reset={reset} />
                  </UsageMetricHistoryTrigger>
                ) : (
                  <div className="flex min-h-5 min-w-0 items-center">
                    <span className="min-w-0 text-[11px] font-medium text-slate-700 [overflow-wrap:anywhere]" title={child.group}>
                      {child.group}
                    </span>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
};

// "as of 12m ago" beside the heading while a row is a last known measurement.
const StaleNote: React.FC<{ freshness: UsageFreshness }> = ({ freshness }) => freshness.note ? (
  <span
    className="min-w-0 truncate text-[11px] font-normal normal-case tracking-normal text-slate-500"
    title={freshness.issue}
    data-testid="usage-stale-note"
  >
    {freshness.note}
  </span>
) : null;

// The panel's rows, or what it waits for when usage was never measured.
const UsagePanelBody: React.FC<{ freshness: UsageFreshness; scrollable: boolean; children: React.ReactNode }> = ({
  freshness, scrollable, children,
}) => freshness.waiting ? (
  <p className="text-[11px] leading-snug text-slate-500" title={freshness.issue} data-testid="usage-waiting">
    {freshness.waitingText}
  </p>
) : (
  <div className={scrollable
    ? 'agent-tank-scrollport max-h-56 min-w-0 max-w-full overflow-x-hidden overflow-y-auto'
    : 'agent-tank-scrollport min-w-0 max-w-full space-y-0'}>
    {children}
  </div>
);

// The rows to show, sorted, and how current they are. A probe that has never
// measured anything (bundled mode) still shows the block, saying what it waits
// for; rows the latest probe did not measure come from their last measurement.
// Nothing configured to measure hides it (`freshness` is null).
function projectUsage(data: AgentTankUsageResponse | null, now: number): {
  agents: AgentUsageData[];
  freshness: UsageFreshness | null;
} {
  if (!data?.enabled) return { agents: [], freshness: null };
  const agents = Object.values(data.agents ?? {})
    .filter(a => a.usage || a.error || a.accountState || a.windows?.length)
    .sort((a, b) => getProviderRank(accountProvider(a)) - getProviderRank(accountProvider(b)));
  const freshness = describeFreshness(data, agents, now);
  return { agents, freshness: agents.length > 0 || freshness.waiting ? freshness : null };
}

interface AgentTankSidebarProps {
  allowManualRefresh?: boolean;
  className?: string;
  scrollable?: boolean;
  // `summary` folds the widget into one drill-down row ("Claude 25% · Codex 7%")
  // that calls `onOpenDetails` — for menus, where a block of progress bars
  // would push every entry below it off screen.
  // `rows` shows the sidebar panel's heading and one collapsed row per
  // provider (name, primary bar and percentage, or its error), when the window
  // is too short for the navigation and the full panel. Saved expansions are
  // ignored, not cleared, so the full panel returns with them.
  layout?: 'panel' | 'summary' | 'rows';
  onOpenDetails?: () => void;
  // Open every provider until a preference is saved.
  expandAll?: boolean;
}

const AgentTankSidebar: React.FC<AgentTankSidebarProps> = ({
  allowManualRefresh = true,
  className = '',
  scrollable = false,
  layout = 'panel',
  onOpenDetails,
  expandAll = false,
}) => {
  const accountRevision = useAgentUsageAccountRevision();
  const [savedExpansion, setSavedExpansion] = useState<Set<string> | null>(() => loadExpandedAgents());

  const { data: usage, error: usageError, isLoading: loading, refreshNow } = useLiveResource<AgentTankUsageResponse>({
    read: signal => getAgentTankUsage({ signal }),
    // A receipt predating an account switch may still be on the wire.
    // Use push-triggered, cancellable reads instead of unordered snapshots.
    scopeKey: `agent-tank-usage:${accountRevision}`,
    interest: { usage: true },
  });
  // A failed read keeps the last good numbers; with nothing read yet the widget
  // stays out of the sidebar rather than showing an empty frame.
  const data = usage ?? (usageError ? { enabled: false } : null);
  const { refreshing, refreshNotice, handleManualRefresh } = useManualUsageRefresh(accountRevision, usage, refreshNow);
  // Enabled usage means history is back too, after an earlier read found it off.
  useEffect(() => {
    if (usage?.enabled) noteAgentTankUsageEnabled();
  }, [usage]);
  // "as of 12m ago" has to age while no new measurement arrives.
  const now = useMinuteClock(usage);

  const { agents, freshness } = projectUsage(data, now);
  useRememberUsageShown(!loading && data !== null, freshness !== null);

  // While the first read is in flight, hold the block's place when it was
  // shown last time; the read (or a pushed socket snapshot) replaces it.
  if (loading && !data) return <UsageLoadingPlaceholder layout={layout} className={className} />;
  if (!freshness) return null;
  const { waiting, waitingText } = freshness;

  const expandedAgents = savedExpansion ?? defaultExpansion(agents, expandAll);
  const toggleAgent = (agentName: string) => {
    const next = new Set(expandedAgents);
    if (next.has(agentName)) {
      next.delete(agentName);
    } else {
      next.add(agentName);
    }
    saveExpandedAgents(next);
    setSavedExpansion(next);
  };

  const refreshButton = allowManualRefresh && (
    <button
      type="button"
      onClick={() => { void handleManualRefresh(); }}
      disabled={refreshing}
      className="-my-1 -mr-1 flex items-center justify-center rounded-md p-1 text-slate-500 hover:bg-slate-100 hover:text-slate-800 touch:h-11 touch:w-11 focus-visible:outline focus-visible:outline-2 focus-visible:outline-slate-400 disabled:opacity-50"
      title="Refresh usage"
      aria-label="Refresh usage"
    >
      <RefreshCw className={`${SIDEBAR_ICON_STROKE_CLASS} w-3 h-3 ${refreshing ? 'animate-spin' : ''}`} strokeWidth={SIDEBAR_ICON_STROKE_WIDTH} aria-hidden="true" />
    </button>
  );
  const agentRows = agents.map(agent => (
    <AgentRow
      key={agent.name}
      agent={agent}
      now={now}
      measuredAt={usage?.measuredAt?.[agent.name]}
      usageReadFailed={Boolean(usageError)}
      expanded={expandedAgents.has(agent.name)}
      onToggle={() => toggleAgent(agent.name)}
      staleTitle={freshness.rowTitle(agent.name)}
      staleFailure={freshness.rowFailure(agent.name) ?? null}
    />
  ));

  const summary = usageSummary(agents, freshness);
  const summaryItems = <UsageSummaryItems items={summary} waitingText={waiting ? waitingText : undefined} />;
  const summaryTitle = usageSummaryTitle(summary, freshness);

  if (layout === 'rows') {
    return (
      <div className={`px-4 pt-2 pb-1 ${className}`} data-testid="usage-rows">
        <div className="mb-1 flex items-center justify-between gap-2">
          <span className="flex min-w-0 items-baseline gap-1.5">
            <span className="flex-none text-xs font-semibold text-slate-800">Usage</span>
            <StaleNote freshness={freshness} />
          </span>
          {refreshButton}
        </div>
        {refreshNotice && <p role="status" className="mb-1 text-[11px] text-slate-500">{refreshNotice}</p>}
        <UsagePanelBody freshness={freshness} scrollable={false}>
          {agents.map(agent => (
            <AgentRow
              key={agent.name}
              agent={agent}
              now={now}
              measuredAt={usage?.measuredAt?.[agent.name]}
              usageReadFailed={Boolean(usageError)}
              expanded={false}
              onToggle={() => undefined}
              collapsible={false}
              staleTitle={freshness.rowTitle(agent.name)}
              staleFailure={freshness.rowFailure(agent.name) ?? null}
            />
          ))}
        </UsagePanelBody>
      </div>
    );
  }

  if (layout === 'summary') {
    return (
      <button
        type="button"
        onClick={onOpenDetails}
        aria-haspopup="dialog"
        className={`flex min-h-11 w-full items-center gap-3 px-4 py-2.5 text-left text-sm text-slate-700 transition-colors hover:bg-slate-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary-500 ${className}`}
      >
        <Gauge className="h-5 w-5 flex-none text-slate-500" aria-hidden="true" />
        <span className="flex-none font-medium">API &amp; quota usage</span>
        <span className="ml-auto min-w-0 truncate text-right text-xs font-medium text-slate-500" data-testid="usage-summary" title={summaryTitle}>
          {summaryItems}
        </span>
        <ChevronRight className="h-4 w-4 flex-none text-slate-400" aria-hidden="true" />
      </button>
    );
  }

  return (
    // Layout supplies the sidebar divider; the sheet already has its own.
    <div className={`px-4 pt-3 pb-2 ${className}`}>
      <div className="mb-2 flex items-center justify-between gap-2">
        <span className="flex min-w-0 items-baseline gap-1.5">
          <span className="flex-none text-xs font-semibold text-slate-800">
            Usage
          </span>
          <StaleNote freshness={freshness} />
        </span>
        {refreshButton}
      </div>
      {refreshNotice && <p role="status" className="mb-1 text-[11px] text-slate-500">{refreshNotice}</p>}
      <UsagePanelBody freshness={freshness} scrollable={scrollable}>{agentRows}</UsagePanelBody>
    </div>
  );
};

export { AgentTankSidebar as AgentTankUsage };
export default AgentTankSidebar;
