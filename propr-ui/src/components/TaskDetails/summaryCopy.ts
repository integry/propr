import { createContext } from 'react';

/** The finished run's extracted summary that the overview above the trace already offers to copy. */
export const OverviewSummaryCopyContext = createContext<string | null>(null);

/** Whether a trace entry is the message that summary was extracted from: it ends with the extracted text. */
export const isOverviewSummarySource = (entry: string, overviewSummary: string | null): boolean =>
  !!overviewSummary && entry.trimEnd().endsWith(overviewSummary);
