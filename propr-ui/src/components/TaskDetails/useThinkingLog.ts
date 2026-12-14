import { useState, useEffect, useMemo } from 'react';
import { LiveDetails, LiveEvent, HistoryItem } from './types';
import { formatRelativeTime } from './utils';
import { readableThoughtContent, readableThoughts } from './thoughtContent';
import { executionStarts } from './executionHistory';

interface ThinkingLogEvent extends LiveEvent {
  relativeTime?: string | null;
}

// Lift only the most recent summary, not the action text above it or the raw log.
const splitRunSummary = (events: LiveEvent[]): { summary: string | null; trace: LiveEvent[] } => {
  for (let index = events.length - 1; index >= 0; index--) {
    const event = events[index];
    const content = event.content ?? '';
    const heading = /(?:^|\n)(?:#{1,3}\s*Summary of Changes|<h2[^>]*>Summary of Changes<\/h2>)/i.exec(content);
    if (!heading) continue;
    const summary = content.slice(heading.index + heading[0].length).trim();
    if (!summary) continue;
    const lead = content.slice(0, heading.index).trimEnd();
    return {
      summary,
      trace: [...events.slice(0, index), ...(lead ? [{ ...event, content: lead }] : []), ...events.slice(index + 1)],
    };
  }
  return { summary: null, trace: events };
};

export const useThinkingLog = (liveDetails: LiveDetails, history: HistoryItem[]) => {
  const [lastThought, setLastThought] = useState<string | null>(null);
  const [eventsCollapsed, setEventsCollapsed] = useState<boolean>(true);

  // Raw wire payloads and redaction placeholders never reach the human-readable log.
  const { summary: extractedSummary, trace: thinkingLogEvents } = useMemo(() =>
    splitRunSummary(readableThoughts(liveDetails.events.filter(e => e.type === 'thought'))), [liveDetails.events]);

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
