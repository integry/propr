import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import ThinkingLog from './ThinkingLog';
import type { LiveEvent } from './types';

const SUMMARY = [
  '## Result',
  '',
  'Fixed the retry guard in `worker/queue.ts`.',
  '',
  '- Added a [regression test](https://example.com/pr/1)',
  '- Kept **existing** limits',
  '  1. nested item',
  'Trailing line one  ',
  'line two',
].join('\n');

const run = (summary: string): LiveEvent[] => [
  { type: 'thought', content: 'Looking at the queue worker.', timestamp: '2026-10-05T10:00:00Z' },
  { type: 'thought', content: 'Implement the guard in the worker.', timestamp: '2026-10-05T10:01:00Z' },
  { type: 'thought', content: summary, timestamp: '2026-10-05T10:02:00Z' },
];

const copyButton = () => screen.getByRole('button', { name: /copy markdown/i });

describe('ThinkingLog copy summary as Markdown', () => {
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

  it('copies exactly the Markdown backing the summary and announces success', async () => {
    render(<ThinkingLog events={run(SUMMARY)} />);
    expect(screen.getAllByRole('button', { name: /copy markdown/i })).toHaveLength(1);
    await act(async () => { fireEvent.click(copyButton()); });
    expect(writeText).toHaveBeenCalledTimes(1);
    expect(writeText.mock.calls[0][0]).toBe(SUMMARY);
    expect(writeText.mock.calls[0][0]).not.toMatch(/Looking at the queue worker|<\w+/);
    expect(screen.getByRole('status')).toHaveTextContent('Summary copied as Markdown');
    expect(screen.getByRole('button', { name: /copied/i })).toBeInTheDocument();
  });

  it('copies the selected run when a prior run replaces the shown one', async () => {
    const { rerender } = render(<ThinkingLog events={run('Latest run summary')} />);
    rerender(<ThinkingLog events={run('# Prior run\n\n* first\n* second')} />);
    await act(async () => { fireEvent.click(copyButton()); });
    expect(writeText).toHaveBeenCalledWith('# Prior run\n\n* first\n* second');
    expect(writeText).not.toHaveBeenCalledWith('Latest run summary');
  });

  it('offers no copy on reasoning, interim steps, streaming runs or empty summaries', () => {
    const { rerender } = render(<ThinkingLog events={run(SUMMARY)} streaming />);
    expect(screen.queryByRole('button', { name: /copy markdown/i })).not.toBeInTheDocument();

    // A run that closes on a step with no text has an empty summary.
    rerender(<ThinkingLog events={[...run(SUMMARY), { type: 'tool_result', content: '', timestamp: '2026-10-05T10:03:00Z' }]} />);
    expect(screen.getByText('SUMMARY')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /copy markdown/i })).not.toBeInTheDocument();

    rerender(<ThinkingLog events={run(SUMMARY)} />);
    fireEvent.click(screen.getByRole('button', { name: /analysis step/ }));
    // Reasoning and interim action entries are shown, yet only the summary carries the control.
    expect(screen.getByText('Looking at the queue worker.')).toBeVisible();
    expect(screen.getAllByRole('button', { name: /copy markdown/i })).toHaveLength(1);
    const summaryEntry = screen.getByText('SUMMARY').closest('.py-3')!;
    expect(summaryEntry).toContainElement(copyButton());
  });

  it('reports a failed copy accessibly', async () => {
    writeText.mockRejectedValueOnce(new Error('denied'));
    render(<ThinkingLog events={run(SUMMARY)} />);
    await act(async () => { fireEvent.click(copyButton()); });
    expect(screen.getByRole('status')).toHaveTextContent('Could not copy the summary');
    expect(screen.getByRole('button', { name: /copy failed/i })).toBeInTheDocument();
  });

  it('reports failure when the clipboard API is unavailable', async () => {
    Object.defineProperty(navigator, 'clipboard', { value: undefined, configurable: true });
    render(<ThinkingLog events={run(SUMMARY)} />);
    await act(async () => { fireEvent.click(copyButton()); });
    expect(screen.getByRole('status')).toHaveTextContent('Could not copy the summary');
  });
});

describe('ThinkingLog copy summary feedback across runs', () => {
  const original = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
  afterEach(() => {
    if (original) Object.defineProperty(navigator, 'clipboard', original);
    else delete (navigator as { clipboard?: unknown }).clipboard;
  });

  it('drops a copy that settles after another summary replaced the copied one', async () => {
    let resolve!: () => void;
    const pending = new Promise<void>(done => { resolve = done; });
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: vi.fn().mockReturnValue(pending) }, configurable: true });
    const { rerender } = render(<ThinkingLog events={run('Previous run summary')} />);
    fireEvent.click(copyButton());
    rerender(<ThinkingLog events={run('Newly selected summary')} />);
    await act(async () => { resolve(); await pending; });
    expect(copyButton()).toBeInTheDocument();
    expect(screen.getByRole('status')).toBeEmptyDOMElement();
  });
});
