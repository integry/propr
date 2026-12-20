import React from 'react';
import { RunStateLabel } from './TaskHeader';
import { isTerminalRunStatus } from './useFollowupHandoff';
import CopySummaryMarkdown from './CopySummaryMarkdown';

interface ResultOverviewProps {
  extractedSummary?: string | null;
  renderMarkdown: (text: string) => React.ReactNode;
  run?: { number: number; count: number };
  state: React.ComponentProps<typeof RunStateLabel>;
  warning?: React.ReactNode;
  className?: string;
}

/** Start with the selected run's outcome. History and the detailed trace follow. */
const ResultOverview: React.FC<ResultOverviewProps> = ({ extractedSummary, renderMarkdown, run, state, warning, className }) => {
  if (!extractedSummary && !warning && !run) return null;
  return (
    <section aria-label="Selected run overview" className={`min-w-0 border-b border-slate-200 bg-slate-50/60 px-4 py-3 ${className ?? ''}`}>
      <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
        <h2 className="text-sm font-semibold text-slate-900">{run ? `Run ${run.number} of ${run.count}` : 'Run overview'}</h2>
        <span className="text-xs text-slate-600"><RunStateLabel {...state} /></span>
      </div>
      {extractedSummary && (
        <div data-testid="task-summary" className="prose prose-sm mt-2 max-w-[90ch] break-words text-slate-700">
          {renderMarkdown(extractedSummary)}
          {!state.isActive && isTerminalRunStatus(state.status) && !!extractedSummary.trim() && (
            <CopySummaryMarkdown key={String(run?.number ?? 0) + ':' + extractedSummary} markdown={extractedSummary} />
          )}
        </div>
      )}
      {warning}
    </section>
  );
};

export default ResultOverview;
