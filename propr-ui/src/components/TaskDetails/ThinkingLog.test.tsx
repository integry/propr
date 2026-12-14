import { render, renderHook, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import ThinkingLog from './ThinkingLog';
import { useThinkingLog } from './useThinkingLog';

describe('ThinkingLog without steps', () => {
  it('says so instead of leaving the trace blank', () => {
    render(<ThinkingLog events={[]} emptyMessage="No execution logs recorded — task completed directly." />);
    expect(screen.getByTestId('thinking-log-empty')).toHaveTextContent('No execution logs recorded — task completed directly.');
  });

  it('renders nothing when no empty message is given', () => {
    const { container } = render(<ThinkingLog events={[]} />);
    expect(container).toBeEmptyDOMElement();
  });
});

describe('ThinkingLog summary', () => {
  it('anchors the trace to a real execution start and clamps a skewed summary to zero', () => {
    const { result } = renderHook(() => useThinkingLog({
      events: [
        { type: 'thought', content: 'Checking the test results.', timestamp: '2026-10-05T10:01:05Z' },
        { type: 'thought', content: 'The checks passed.', timestamp: '2026-10-05T10:00:26Z' },
      ],
      todos: [], currentTask: null,
    }, [
      { state: 'CLAUDE_EXECUTION', timestamp: '2026-10-05T10:00:01Z', metadata: { event: 'repository.validation' } },
      { state: 'CLAUDE_EXECUTION_STARTED', timestamp: '2026-10-05T10:01:00Z' },
    ]));
    expect(result.current.thinkingLogWithTimestamps.map(event => event.relativeTime)).toEqual(['5s', '0s']);
    render(<ThinkingLog events={result.current.thinkingLogWithTimestamps} />);
    expect(screen.getByText('SUMMARY').parentElement?.parentElement).toHaveTextContent('0s');
  });

  const events = [
    { type: 'thought' as const, content: 'Applying the oauthFlow edits:', timestamp: '2026-10-05T10:00:00Z' },
    { type: 'thought' as const, content: 'Worker side is done. Now the app: viewing the remaining proxy call sites.', timestamp: '2026-10-05T10:01:00Z' },
    { type: 'thought' as const, content: 'Running the app typecheck to see what still needs updating:', timestamp: '2026-10-05T10:02:00Z' },
    { type: 'thought' as const, content: 'The proxy now works without signing in. Final results: 160/160 tests pass.', timestamp: '2026-10-05T10:03:00Z' },
  ];

  it("shows a finished run's closing message as the summary, not a mid-run step that says it is done", () => {
    render(<ThinkingLog events={events} />);
    expect(screen.getAllByText('SUMMARY')).toHaveLength(1);
    expect(screen.getByText(/The proxy now works without signing in/)).toBeVisible();
    expect(screen.queryByText(/Worker side is done/)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /3 analysis steps/ })).toHaveAttribute('aria-expanded', 'false');
  });

  it('lifts the completed assistant closing message without promoting the prior action', () => {
    const live = { events, todos: [], currentTask: null };
    const { result } = renderHook(() => useThinkingLog(live, [{ state: 'COMPLETED' }], true));
    expect(result.current.extractedSummary).toBe(events[3].content);
    expect(result.current.thinkingLogWithTimestamps).toHaveLength(3);
    render(<ThinkingLog events={result.current.thinkingLogWithTimestamps} disableSummaryInference />);
    expect(screen.queryByText('SUMMARY')).not.toBeInTheDocument();
    expect(live.events).toHaveLength(4);
  });

  it('preserves the action before an explicit heading and leaves the original hook behavior for other screens', () => {
    const live = { events: [{ type: 'thought' as const, content: 'Applied the edits.\n## Summary of Changes\nDone.', timestamp: '2026-10-05T10:00:00Z' }], todos: [], currentTask: null };
    const { result } = renderHook(() => ({
      task: useThinkingLog(live, [{ state: 'COMPLETED' }], true),
      other: useThinkingLog(live, [{ state: 'COMPLETED' }]),
    }));
    expect(result.current.task.extractedSummary).toBe('Done.');
    expect(result.current.task.thinkingLogWithTimestamps[0].content).toBe('Applied the edits.');
    expect(result.current.other.thinkingLogWithTimestamps[0].content).toBe(live.events[0].content);
  });

  it('keeps provider reasoning, fallback output and subagent summaries in the trace', () => {
    const final = { type: 'thought' as const, content: 'The requested checks passed.' };
    const diagnostics = [
      { type: 'thought' as const, content: 'Later reasoning.', internalReasoning: true },
      { type: 'thought' as const, content: '## Summary of Changes\nProvider fallback.', rawFallback: true },
      { type: 'thought' as const, content: '## Summary of Changes\nSubagent report.', isSubagentSummary: true },
    ];
    const { result } = renderHook(() => ({
      completed: useThinkingLog({ events: [final, ...diagnostics], todos: [], currentTask: null }, [{ state: 'COMPLETED' }], true),
      onlyDiagnostics: useThinkingLog({ events: diagnostics, todos: [], currentTask: null }, [{ state: 'COMPLETED' }], true),
    }));
    expect(result.current.completed.extractedSummary).toBe(final.content);
    expect(result.current.completed.thinkingLogWithTimestamps).toEqual(diagnostics);
    expect(result.current.onlyDiagnostics.extractedSummary).toBeNull();
    render(<ThinkingLog events={result.current.onlyDiagnostics.thinkingLogWithTimestamps} disableSummaryInference />);
    expect(screen.queryByText('SUMMARY')).not.toBeInTheDocument();
  });

  it('keeps an unheaded progress message in the trace when a tool runs after it', () => {
    const progress = { type: 'thought' as const, content: 'Checking the handlers now.' };
    const tool = { type: 'tool_use' as const, toolName: 'Read' };
    const { result } = renderHook(() => useThinkingLog({
      events: [progress, tool], todos: [], currentTask: null,
    }, [{ state: 'COMPLETED' }], true));
    expect(result.current.extractedSummary).toBeNull();
    expect(result.current.thinkingLogWithTimestamps).toEqual([progress]);
  });

  it('names no summary while the run is still streaming', () => {
    render(<ThinkingLog events={events} streaming />);
    expect(screen.queryByText('SUMMARY')).not.toBeInTheDocument();
  });
});

describe('ThinkingLog layout', () => {
  it('stacks each entry in one column on a phone and keeps the gutter column from sm up', () => {
    render(<ThinkingLog events={[{ type: 'thought', content: 'Implement the retry guard', timestamp: '2026-10-05T10:00:00Z' }]} streaming />);
    const gutter = screen.getByText('ACTION').parentElement!.parentElement!;
    expect(gutter).toHaveClass('sm:w-[100px]', 'sm:flex-col');
    expect(gutter).not.toHaveClass('w-[100px]');
    expect(gutter.parentElement).toHaveClass('flex-col', 'sm:flex-row');
  });
});
