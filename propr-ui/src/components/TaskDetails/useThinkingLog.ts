import { useState, useEffect, useMemo } from 'react';
import { LiveDetails, LiveEvent, HistoryItem } from './types';
import { formatRelativeTime } from './utils';
import { readableThoughtContent, readableThoughts } from './thoughtContent';
import { executionStarts } from './executionHistory';
import { prepareCheckpointEvents } from './checkpointLog';
import { formatReviewPromptOverview } from './reviewPromptOverview';

interface ThinkingLogEvent extends LiveEvent {
  relativeTime?: string | null;
}

const isSummaryCandidate = (event: LiveEvent) =>
  !event.isSubagentSummary && !event.internalReasoning && !event.rawFallback;

// Lift only the most recent summary, not the action text above it or the raw log.
const splitRunSummary = (liveEvents: LiveEvent[], lift: boolean, completed: boolean): { summary: string | null; trace: LiveEvent[] } => {
  const events = liveEvents.filter(event => event.type === 'thought');
  for (let index = events.length - 1; index >= 0; index--) {
    const event = events[index];
    if (lift && !isSummaryCandidate(event)) continue;
    const content = event.content ?? '';
    const heading = /(?:^|\n)(?:#{1,3}\s*Summary of Changes|<h2[^>]*>Summary of Changes<\/h2>)/i.exec(content);
    if (!heading) continue;
    const summary = content.slice(heading.index + heading[0].length).trim();
    if (!summary) continue;
    const lead = content.slice(0, heading.index).trimEnd();
    return {
      summary,
      trace: lift ? [...events.slice(0, index), ...(lead ? [{ ...event, content: lead }] : []), ...events.slice(index + 1)] : events,
    };
  }
  if (lift && completed) {
    // An unheaded thought that precedes a later tool interaction is a trace step, not a result.
    let firstClosingIndex = liveEvents.length;
    while (firstClosingIndex > 0 && liveEvents[firstClosingIndex - 1].type === 'thought') firstClosingIndex--;
    const closingThoughts = liveEvents.length - firstClosingIndex;
    const prepared = prepareCheckpointEvents(events, undefined);
    for (let index = prepared.length - 1; index >= prepared.length - closingThoughts; index--) {
      const event = prepared[index];
      const summary = event.content?.trim();
      if (!event.checkpoint && isSummaryCandidate(event) && summary && !formatReviewPromptOverview(summary)) return {
        summary,
        trace: [...events.slice(0, index), ...events.slice(index + 1)],
      };
    }
  }
  return { summary: null, trace: events };
};

export const useThinkingLog = (liveDetails: LiveDetails, history: HistoryItem[], liftRunSummary = false) => {
  const [lastThought, setLastThought] = useState<string | null>(null);
  const [eventsCollapsed, setEventsCollapsed] = useState<boolean>(true);

  // Raw wire payloads and redaction placeholders never reach the human-readable log.
  const completed = history[history.length - 1]?.state?.toUpperCase() === 'COMPLETED';
  const { summary: extractedSummary, trace: thinkingLogEvents } = useMemo(() =>
    splitRunSummary(readableThoughts(liveDetails.events), liftRunSummary, completed),
  [liveDetails.events, liftRunSummary, completed]);

  const executionStartTime = useMemo(() => {
    const starts = new Set(executionStarts(history));
    return history.find(item => item.timestamp && (starts.has(item) || item.metadata?.syntheticRouting))?.timestamp;
  }, [history]);

  const thinkingLogWithTimestamps: ThinkingLogEvent[] = useMemo(() => {
    if (!executionStartTime) return thinkingLogEvents;
    const startTime = Date.parse(executionStartTime);
    return thinkingLogEvents.map(event => {
      const elapsed = event.timestamp ? Date.parse(event.timestamp) - startTime : NaN;
      return { ...event, relativeTime: Number.isFinite(elapsed) ? formatRelativeTime(elapsed) : null };
    });
  }, [thinkingLogEvents, executionStartTime]);

  useEffect(() => {
    if (liveDetails.events.length > 0) {
      const lastThoughtEvent = [...liveDetails.events].reverse().find(e => e.type === 'thought');
      setLastThought(readableThoughtContent(lastThoughtEvent?.content));
    } else {
      setLastThought(null);
    }
  }, [liveDetails]);

  const toggleEventsCollapse = () => setEventsCollapsed(!eventsCollapsed);
  const collapseEvents = () => setEventsCollapsed(true);

  return {
    thinkingLogWithTimestamps,
    lastThought,
    eventsCollapsed,
    toggleEventsCollapse,
    collapseEvents,
    extractedSummary
  };
};
