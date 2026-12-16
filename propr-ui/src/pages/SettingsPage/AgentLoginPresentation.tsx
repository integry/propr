import type { FormEvent, RefObject } from 'react';
import type { AgentLoginSession } from '../../api/agentLoginApi';
import type { AgentLoginPrompt } from './AgentLoginPrompt';

interface NoticeProps {
  status?: AgentLoginSession['status'];
  requestPhase?: 'start' | 'poll' | 'send';
  waitingForProvider: boolean;
  hasError: boolean;
}

export function AgentLoginNotices({ status, requestPhase, waitingForProvider, hasError }: NoticeProps) {
  return (
    <>
      {!status && requestPhase !== 'start' && <p className="text-sm text-slate-700">Starting the sign-in session…</p>}
      {status === 'starting' && <p className="text-sm text-slate-700">Preparing the agent for sign-in…</p>}
      {waitingForProvider && <p className="text-sm text-slate-700">Waiting for the provider’s next step…</p>}

      {hasError && (
        <p role="alert" className="rounded-md border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-800">
          {requestPhase === 'start' ? 'Couldn’t start sign-in. Close this window and open Log in to try again.'
            : requestPhase === 'poll' ? 'Can’t check the sign-in status right now. ProPR will try again.'
              : requestPhase === 'send' ? 'Couldn’t send your response. Check the provider prompt before sending it again.'
                : 'The agent reported an error. Open terminal details for more information.'}
        </p>
      )}
      {status === 'failed' && !hasError && <p className="text-sm text-slate-700">The agent stopped before sign-in completed.</p>}
      {status === 'timed_out' && <p className="text-sm text-slate-700">This session expired. Close this window and open Log in to try again.</p>}
      {status === 'cancelled' && <p className="text-sm text-slate-700">This sign-in session was cancelled.</p>}
      {status === 'succeeded' && <p className="text-sm text-slate-700">Sign-in completed for this agent.</p>}
    </>
  );
}

interface ResponseFormProps {
  inputRef: RefObject<HTMLInputElement | null>;
  value: string;
  onChange: (value: string) => void;
  onSubmit: (event: FormEvent) => void;
  canSend: boolean;
  sending: boolean;
  privateInput: boolean;
  promptKind: AgentLoginPrompt['kind'];
  invalidDomain: boolean;
  needsText: boolean;
}

function responseLabels(kind: AgentLoginPrompt['kind'], privateInput: boolean) {
  switch (kind) {
    case 'claude':
    case 'anthropic':
      return { label: 'Confirmation code', placeholder: 'Paste the code from the provider', submit: 'Submit code' };
    case 'openrouter':
      return { label: 'Authorization code or redirect URL', placeholder: 'Paste the code or redirect URL', submit: 'Submit response' };
    case 'github-copilot':
      return { label: 'GitHub Enterprise domain (optional)', placeholder: 'company.ghe.com', submit: 'Continue' };
    default:
      return { label: privateInput ? 'API key' : 'Login response or confirmation code', placeholder: 'Type or paste your response', submit: 'Send' };
  }
}

export function AgentLoginResponseForm({
  inputRef, value, onChange, onSubmit, canSend, sending, privateInput, promptKind, invalidDomain, needsText,
}: ResponseFormProps) {
  const { label, placeholder, submit } = responseLabels(promptKind, privateInput);
  const copilotDomain = promptKind === 'github-copilot';
  return (
    <form onSubmit={onSubmit} className="space-y-1">
      <label htmlFor="agent-login-input" className="block text-sm font-medium text-slate-800">
        {label}
      </label>
      <div className="flex gap-2">
        <input ref={inputRef} id="agent-login-input" value={value} onChange={event => onChange(event.target.value)}
          type={privateInput ? 'password' : 'text'} autoComplete="off" spellCheck={false} autoCapitalize="none"
          aria-invalid={invalidDomain || undefined} aria-describedby={copilotDomain ? 'agent-login-domain-hint' : undefined}
          disabled={!canSend} placeholder={placeholder}
          className="min-w-0 flex-1 rounded-md border border-slate-300 px-3 py-2 font-mono text-sm focus:border-primary-500 focus:outline-none focus:ring-1 focus:ring-primary-500 disabled:bg-slate-100" />
        <button type="submit" disabled={!canSend || invalidDomain || (needsText && !value.trim())}
          className="rounded-md bg-primary-600 px-3 py-2 text-sm font-medium text-white hover:bg-primary-700 disabled:cursor-not-allowed disabled:bg-slate-300">
          {sending ? 'Sending…' : copilotDomain && !value.trim() ? 'Continue with GitHub.com' : submit}
        </button>
      </div>
      {copilotDomain && (
        <p id="agent-login-domain-hint" className={invalidDomain ? 'text-xs text-red-700' : 'text-xs text-slate-600'}>
          {invalidDomain ? 'Enter a company.ghe.com domain, or use terminal details for a custom server.'
            : 'Leave this blank to sign in on github.com.'}
        </p>
      )}
    </form>
  );
}
