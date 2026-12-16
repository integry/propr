import { Fragment, type RefObject } from 'react';

const URL_RE = /(https?:\/\/[^\s<>"']+)/g;

function isClickableTerminalUrl(value: string): boolean {
  try {
    const { hostname } = new URL(value);
    // An agent's localhost callback is on the agent machine, not necessarily
    // this browser. Show it as text, never as a provider or terminal link.
    return Boolean(hostname) && !/^(?:localhost\.?$|.+\.localhost\.?$|127\.|0\.|\[::1\]$|\[::ffff:7f[0-9a-f]{2}:[0-9a-f]{1,4}\]$)/i.test(hostname);
  } catch {
    return false;
  }
}

function trimUrlPunctuation(value: string): { url: string; suffix: string } {
  const match = value.match(/^(.*?)([),.;]+)?$/);
  return { url: match?.[1] || value, suffix: match?.[2] || '' };
}

function LinkifiedOutput({ output }: { output: string }) {
  const parts = output.split(URL_RE);
  return (
    <>
      {parts.map((part, index) => {
        if (!/^https?:\/\//.test(part)) return <Fragment key={index}>{part}</Fragment>;
        const { url, suffix } = trimUrlPunctuation(part);
        if (!isClickableTerminalUrl(url)) return <Fragment key={index}>{part}</Fragment>;
        return (
          <Fragment key={index}>
            <a
              href={url}
              target="_blank"
              rel="noreferrer noopener"
              className="text-teal-300 underline decoration-teal-500 underline-offset-2 hover:text-teal-200"
            >
              {url}
            </a>
            {suffix}
          </Fragment>
        );
      })}
    </>
  );
}

interface DetailsProps {
  open: boolean;
  onToggle: () => void;
  unexpected: boolean;
  outputRef: RefObject<HTMLDivElement | null>;
  output?: string;
  error?: string;
}

export function AgentLoginTerminalDetails({ open, onToggle, unexpected, outputRef, output, error }: DetailsProps) {
  return (
    <div className="space-y-2">
      <button type="button" aria-expanded={open} aria-controls="agent-login-terminal"
        onClick={onToggle}
        className="rounded-sm text-sm font-medium text-slate-700 underline decoration-slate-400 underline-offset-2 hover:text-primary-700">
        {open ? 'Hide terminal details' : 'Show terminal details'}
      </button>
      <div id="agent-login-terminal" hidden={!open} className="space-y-2">
        {open && <>
          {unexpected && (
            <p className="text-sm text-slate-700">This provider sent a terminal prompt. Follow its instructions below.</p>
          )}
          <div ref={outputRef} aria-label="Agent login output" tabIndex={0}
            className="max-h-52 overflow-auto rounded-md bg-slate-950 p-3 font-mono text-xs leading-5 text-slate-200">
            <pre className="whitespace-pre-wrap [overflow-wrap:anywhere] font-inherit">
              {output ? <LinkifiedOutput output={output} /> : 'No terminal output yet.'}
            </pre>
          </div>
          {error && <p className="text-sm text-slate-700 [overflow-wrap:anywhere]">{error}</p>}
        </>}
      </div>
    </div>
  );
}

interface KeysProps {
  canSend: boolean;
  enterKey: string;
  hint: string;
  onSend: (key: string) => void;
}

export function AgentLoginTerminalKeys({ canSend, enterKey, hint, onSend }: KeysProps) {
  return (
    <div className="flex flex-wrap items-center gap-2 text-xs text-slate-600">
      <span>Terminal keys:</span>
      {[
        { label: '↑', value: '\u001b[A', title: 'Up arrow' },
        { label: '↓', value: '\u001b[B', title: 'Down arrow' },
        { label: 'Enter', value: enterKey, title: 'Enter' },
      ].map(key => (
        <button key={key.title} type="button" aria-label={key.title} disabled={!canSend}
          onClick={() => onSend(key.value)}
          className="rounded border border-slate-300 bg-white px-2 py-1 font-mono text-slate-700 hover:bg-slate-50 disabled:opacity-50">
          {key.label}
        </button>
      ))}
      <span>{hint}</span>
    </div>
  );
}
