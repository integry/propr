import { useState } from 'react';
import type { AgentLoginPrompt, AgentLoginMethod } from './AgentLoginPrompt';

interface Props {
  prompt: AgentLoginPrompt;
  canSend: boolean;
  menuAction: AgentLoginMethod | 'continue' | undefined;
  onChooseMenuAction: (action: AgentLoginMethod | 'continue') => void;
}

function AgentLoginDeviceCode({ code }: { code: string }) {
  const [copyStatus, setCopyStatus] = useState<'copied' | 'failed'>();

  const copyDeviceCode = async () => {
    try {
      await navigator.clipboard.writeText(code);
      setCopyStatus('copied');
    } catch {
      setCopyStatus('failed');
    }
  };
  return (
    <div className="flex flex-wrap items-center gap-2 text-sm text-slate-700">
      <span>Device code:</span>
      <code className="select-all rounded border border-slate-200 bg-slate-50 px-2 py-1 font-mono font-semibold">{code}</code>
      <button type="button" onClick={() => void copyDeviceCode()}
        className="rounded border border-slate-300 px-2 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50">Copy code</button>
      {copyStatus && <span role="status" className="text-xs">{copyStatus === 'copied' ? 'Copied' : 'Select the code to copy it manually.'}</span>}
    </div>
  );
}

const PROVIDER_SIGN_IN = {
  claude: {
    instruction: 'Sign in to Claude in a new tab. If Claude gives you a code, paste it below.',
    linkLabel: 'Open Claude sign-in',
  },
  anthropic: {
    instruction: 'Sign in to Anthropic in a new tab, then paste the full code it gives you, including the part after #.',
    linkLabel: 'Open Anthropic sign-in',
  },
  openrouter: {
    instruction: 'Sign in to OpenRouter in a new tab. Return here after authorizing access.',
    linkLabel: 'Open OpenRouter sign-in',
  },
  'github-device': {
    instruction: 'Sign in to GitHub in a new tab and enter this one-time code there.',
    linkLabel: 'Open GitHub sign-in',
  },
  codex: {
    instruction: 'Sign in to ChatGPT in a new tab and enter this one-time code there.',
    linkLabel: 'Open ChatGPT sign-in',
  },
};
export function AgentLoginGuidedActions({ prompt, canSend, menuAction, onChooseMenuAction }: Props) {

  const device = prompt.kind === 'codex' || prompt.kind === 'github-device';
  return (
    <>
      {(prompt.kind === 'claude' || prompt.kind === 'anthropic' || device || prompt.kind === 'openrouter') && (
        <section className="space-y-2" aria-label="Provider sign-in">
          <p className="text-sm text-slate-700">{PROVIDER_SIGN_IN[prompt.kind].instruction}</p>
          {device && <AgentLoginDeviceCode code={prompt.code} />}
          <a href={prompt.url} target="_blank" rel="noreferrer noopener"
            className="inline-flex rounded-md bg-primary-600 px-3 py-2 text-sm font-medium text-white hover:bg-primary-700">
            {PROVIDER_SIGN_IN[prompt.kind].linkLabel}
            <span className="sr-only"> (opens in a new tab)</span>
          </a>
          {device && (
            <p className="text-xs text-slate-600">Continue only if you started this sign-in yourself. Keep this window open while it completes.</p>
          )}
        </section>
      )}
      {(prompt.kind === 'antigravity' || prompt.kind === 'grok') && (
        <div className="space-y-2">
          <fieldset disabled={!canSend || Boolean(menuAction)} className="space-y-2 text-sm text-slate-700">
            <legend className="mb-2 font-medium text-slate-800">Choose how to sign in</legend>
            {(prompt.kind === 'antigravity' ? (prompt.variant === 'enterprise' ? [
              ['google', 'Continue with Google'],
              ['sso', 'Use enterprise SSO'],
            ] as const : [
              ['google', 'Google OAuth'],
              ['cloud-project', 'Use a Google Cloud project'],
            ] as const) : [
              ['cursor', 'Sign in with Cursor'],
              ['grok', 'Sign in with Grok'],
            ] as const).map(([method, label]) => (
              <label key={method} className="flex items-center gap-2">
                <input type="radio" name="agent-login-method" value={method} checked={prompt.selected === method}
                  onChange={() => onChooseMenuAction(method)} className="accent-primary-600" />
                {label}
              </label>
            ))}
          </fieldset>
          <button type="button" disabled={!canSend || Boolean(menuAction)} onClick={() => onChooseMenuAction('continue')}
            className="rounded-md bg-primary-600 px-3 py-2 text-sm font-medium text-white hover:bg-primary-700 disabled:bg-slate-300">
            {menuAction === 'continue' ? 'Continuing…' : menuAction ? 'Updating selection…' : 'Continue'}
          </button>
        </div>
      )}
    </>
  );
}
