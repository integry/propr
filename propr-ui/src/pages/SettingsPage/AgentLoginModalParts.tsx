import React, { useMemo } from 'react';

const URL_RE = /(https?:\/\/[^\s<>"']+)/g;

function trimUrlPunctuation(value: string): { url: string; suffix: string } {
  const match = value.match(/^(.*?)([),.;]+)?$/);
  return { url: match?.[1] || value, suffix: match?.[2] || '' };
}

export function LinkifiedOutput({ output }: { output: string }) {
  const parts = useMemo(() => output.split(URL_RE), [output]);
  return (
    <>
      {parts.map((part, index) => {
        if (!/^https?:\/\//.test(part)) return <React.Fragment key={index}>{part}</React.Fragment>;
        const { url, suffix } = trimUrlPunctuation(part);
        return (
          <React.Fragment key={index}>
            <a
              href={url}
              target="_blank"
              rel="noreferrer noopener"
              className="text-cyan-300 underline decoration-cyan-500 underline-offset-2 hover:text-cyan-200"
            >
              {url}
            </a>
            {suffix}
          </React.Fragment>
        );
      })}
    </>
  );
}

interface LoginNoticesProps {
  loginError?: string;
  /** The login is open elsewhere and this dialog has no session of its own. */
  canTakeOver: boolean;
  takingOver: boolean;
  onTakeOver: () => void;
  succeeded: boolean;
}

export function LoginNotices({ loginError, canTakeOver, takingOver, onTakeOver, succeeded }: LoginNoticesProps) {
  return (
    <>
      {loginError && canTakeOver && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900" role="alert">
          <span>{loginError}</span>
          <button
            type="button"
            onClick={onTakeOver}
            disabled={takingOver}
            className="rounded-md border border-amber-300 bg-white px-3 py-1 text-sm font-medium text-amber-900 hover:bg-amber-100 disabled:opacity-60"
          >
            {takingOver ? 'Taking over…' : 'Take over'}
          </button>
        </div>
      )}

      {loginError && !canTakeOver && (
        <div className="rounded-md border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">
          {loginError}
        </div>
      )}

      {succeeded && (
        <div className="rounded-md border border-green-200 bg-green-50 px-3 py-2 text-sm text-green-700">
          Login completed. New jobs can now use these credentials.
        </div>
      )}
    </>
  );
}

interface TerminalKeysProps {
  enterKey: string;
  disabled: boolean;
  hint: string;
  onSend: (value: string) => void;
}

export function TerminalKeys({ enterKey, disabled, hint, onSend }: TerminalKeysProps) {
  return (
    <div className="flex items-center gap-2 text-xs text-gray-500">
      <span>Terminal keys:</span>
      {[
        { label: '↑', value: '\u001b[A', title: 'Up arrow' },
        { label: '↓', value: '\u001b[B', title: 'Down arrow' },
        { label: 'Enter', value: enterKey, title: 'Enter' },
      ].map(key => (
        <button
          key={key.title}
          type="button"
          aria-label={key.title}
          onClick={() => onSend(key.value)}
          disabled={disabled}
          className="rounded border border-gray-300 bg-white px-2 py-1 font-mono text-gray-700 hover:bg-gray-50 disabled:cursor-not-allowed disabled:bg-gray-100 disabled:text-gray-400"
        >
          {key.label}
        </button>
      ))}
      <span className="ml-1">{hint}</span>
    </div>
  );
}
