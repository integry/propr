import React, { useEffect, useRef, useState } from 'react';
import { Check, Copy } from 'lucide-react';

type CopyState = 'idle' | 'copied' | 'failed';

const FEEDBACK_MS = 2_000;

/**
 * Copies the Markdown source of a finished run's summary — exactly the text the entry renders,
 * never the trace around it or the generated HTML. Sits below the summary so it never covers the
 * text, and stays out of a text selection that runs across the entry.
 */
const CopySummaryMarkdown: React.FC<{ markdown: string }> = ({ markdown }) => {
  const [state, setState] = useState<CopyState>('idle');
  useEffect(() => {
    if (state === 'idle') return;
    const timer = window.setTimeout(() => setState('idle'), FEEDBACK_MS);
    return () => window.clearTimeout(timer);
  }, [state]);
  // Each attempt reports only while it is the newest one for the summary still shown: a write that
  // settles after another run's summary replaced this one must not claim that summary was copied.
  const attempt = useRef(0);
  useEffect(() => {
    setState('idle');
    return () => { attempt.current += 1; };
  }, [markdown]);

  const copy = async () => {
    const id = ++attempt.current;
    let outcome: CopyState;
    try {
      if (!navigator.clipboard?.writeText) throw new Error('Clipboard unavailable');
      await navigator.clipboard.writeText(markdown);
      outcome = 'copied';
    } catch {
      outcome = 'failed';
    }
    if (attempt.current === id) setState(outcome);
  };

  const label = state === 'copied' ? 'Copied' : state === 'failed' ? 'Copy failed' : 'Copy Markdown';
  return (
    <div className="mt-2 flex select-none items-center gap-2">
      <button
        type="button"
        onClick={() => void copy()}
        title="Copy summary as Markdown"
        data-testid="copy-summary-markdown"
        className={`touch-hit inline-flex h-6 items-center gap-1 rounded border px-1.5 text-[11px] font-medium transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-teal-500 ${
          state === 'failed'
            ? 'border-red-200 text-red-700 hover:bg-red-50'
            : 'border-slate-200 text-slate-500 hover:bg-slate-50 hover:text-slate-800'
        }`}
      >
        {state === 'copied'
          ? <Check className="h-3 w-3 text-emerald-600" aria-hidden="true" />
          : <Copy className="h-3 w-3" aria-hidden="true" />}
        <span>{label}</span>
      </button>
      <span role="status" aria-live="polite" className="sr-only">
        {state === 'copied' ? 'Summary copied as Markdown' : state === 'failed' ? 'Could not copy the summary. Check clipboard access and try again.' : ''}
      </span>
    </div>
  );
};

export default CopySummaryMarkdown;
