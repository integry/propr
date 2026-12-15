import type { ComponentProps } from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import ResultOverview from './ResultOverview';
import ThinkingLog from './ThinkingLog';
import { renderMarkdown } from './renderMarkdown';
import type { LiveEvent } from './types';

const SUMMARY = [
  '- Restricted withdrawal labels to [intent labels](https://example.com/labels)',
  '- Added `isIntentLabel` in `src/jobs/withdrawalLabels.ts`',
  '',
  '### Tests',
  '1. `npm test` passes  ',
  'with the new cases',
].join('\n');

// Only the summary props matter here; the cast keeps this test independent of the overview's other props.
const base = { renderMarkdown } as ComponentProps<typeof ResultOverview>;

const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
};

describe('ResultOverview copy summary as Markdown', () => {
  let writeText: ReturnType<typeof vi.fn>;
  const original = Object.getOwnPropertyDescriptor(navigator, 'clipboard');

  beforeEach(() => {
    writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
  });

  afterEach(() => {
    if (original) Object.defineProperty(navigator, 'clipboard', original);
    else delete (navigator as { clipboard?: unknown }).clipboard;
  });

  it('copies exactly the extracted Markdown it renders once the run has finished', async () => {
    const render$ = vi.fn(renderMarkdown);
    render(<ResultOverview {...base} extractedSummary={SUMMARY} renderMarkdown={render$} copyable />);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /copy markdown/i })); });
    expect(writeText).toHaveBeenCalledTimes(1);
    expect(writeText.mock.calls[0][0]).toBe(SUMMARY);
    expect(writeText.mock.calls[0][0]).toBe(render$.mock.calls[0][0]);
    expect(screen.getByRole('status')).toHaveTextContent('Summary copied as Markdown');
  });

  it('offers no copy for an unfinished run or an empty summary', () => {
    const { rerender } = render(<ResultOverview {...base} extractedSummary={SUMMARY} />);
    expect(screen.getByTestId('task-summary')).toHaveTextContent('Restricted withdrawal labels');
    expect(screen.queryByRole('button', { name: /copy markdown/i })).not.toBeInTheDocument();
    rerender(<ResultOverview {...base} extractedSummary={'  \n'} copyable />);
    expect(screen.queryByRole('button', { name: /copy markdown/i })).not.toBeInTheDocument();
  });

  it('never reports a pending copy of the previous summary against the new one', async () => {
    const pending = deferred();
    writeText.mockReturnValueOnce(pending.promise);
    const { rerender } = render(<ResultOverview {...base} extractedSummary="Previous run summary" copyable />);
    fireEvent.click(screen.getByRole('button', { name: /copy markdown/i }));
    rerender(<ResultOverview {...base} extractedSummary={SUMMARY} copyable />);
    await act(async () => { pending.resolve(); await pending.promise; });
    expect(screen.getByRole('button', { name: /copy markdown/i })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /copied/i })).not.toBeInTheDocument();
    expect(screen.getByRole('status')).toBeEmptyDOMElement();
  });

  it('leaves one copy action: the trace defers to the overview for the message it was extracted from', () => {
    const closing = `Implemented the guard.\n\n## Summary of Changes\n\n${SUMMARY}\n`;
    const events: LiveEvent[] = [{ type: 'thought', content: closing, timestamp: '2026-10-05T10:02:00Z' }];
    const { rerender } = render(<ThinkingLog events={events} overviewSummary={SUMMARY} />);
    expect(screen.getByText('SUMMARY')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /copy markdown/i })).not.toBeInTheDocument();
    // A closing message the overview did not extract keeps its own copy.
    rerender(<ThinkingLog events={[...events, { type: 'thought', content: 'Pushed the branch.', timestamp: '2026-10-05T10:03:00Z' }]} overviewSummary={SUMMARY} />);
    expect(screen.getAllByRole('button', { name: /copy markdown/i })).toHaveLength(1);
  });
});
