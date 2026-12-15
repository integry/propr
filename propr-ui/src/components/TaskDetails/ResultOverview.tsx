import React from 'react';
import CopySummaryMarkdown from './CopySummaryMarkdown';

const SummaryOfChanges: React.FC<{
  summaryContent?: string;
  renderMarkdown: (text: string) => React.ReactNode;
  copyable?: boolean;
}> = ({ summaryContent, renderMarkdown, copyable }) => {
  if (!summaryContent) return null;

  return (
    <div className="bg-slate-50 border-l-4 border-teal-600 px-4 py-3 overflow-hidden">
      <div className="text-[11px] uppercase font-bold text-teal-700 tracking-widest mb-2">
        Summary of Changes
      </div>
      <div className="text-[13px] text-gray-700 leading-relaxed prose prose-sm max-w-none break-words overflow-hidden prose-li:marker:text-teal-600">
        {renderMarkdown(summaryContent)}
      </div>
      {/* Keyed by the summary, so feedback from copying one summary never shows against another. */}
      {copyable && !!summaryContent.trim() && <CopySummaryMarkdown key={summaryContent} markdown={summaryContent} />}
    </div>
  );
};

interface ResultOverviewProps {
  extractedSummary?: string | null;
  renderMarkdown: (text: string) => React.ReactNode;
  /** The selected run has finished, so its extracted summary is final and may be copied as Markdown. */
  copyable?: boolean;
}

const ResultOverview: React.FC<ResultOverviewProps> = ({ extractedSummary, renderMarkdown, copyable = false }) => {
  if (!extractedSummary) return null;
  return (
    <div data-testid="task-summary" className="bg-white border-b border-slate-200 min-w-0 overflow-hidden">
      <div className="p-4 min-w-0">
        <SummaryOfChanges summaryContent={extractedSummary} renderMarkdown={renderMarkdown} copyable={copyable} />
      </div>
    </div>
  );
};

export default ResultOverview;
