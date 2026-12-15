import React, { useCallback, useEffect, useRef, useState } from 'react';
import type { AgentConfig } from '../../api/proprApi';
import {
  AgentLoginActiveError,
  cancelAgentLogin,
  getAgentLogin,
  sendAgentLoginInput,
  startAgentLogin,
  type AgentLoginSession,
} from '../../api/agentLoginApi';
import { ProviderLogo } from '../../components/ui/ProviderLogo';
import type { AgentLoginOptions } from '@propr/shared';
import PiLoginOptionsDialog from './PiLoginOptionsDialog';
import { LinkifiedOutput, LoginNotices, TerminalKeys } from './AgentLoginModalParts';
import { useDialogFocusTrap } from './useDialogFocusTrap';

const POLL_INTERVAL_MS = 750;
const ACTIVE_STATUSES = new Set(['starting', 'running']);
interface AgentLoginModalProps {
  agent: AgentConfig;
  onClose: () => void;
  onPiLoginSucceeded?: () => void;
}

interface AgentLoginSessionModalProps extends AgentLoginModalProps {
  loginOptions?: AgentLoginOptions;
}

function isActive(session?: AgentLoginSession): boolean {
  return Boolean(session && ACTIVE_STATUSES.has(session.status));
}

const STARTING_STATUS = { label: 'Starting', classes: 'border-amber-200 bg-amber-50 text-amber-700' };
const FAILED_STATUS_CLASSES = 'border-red-200 bg-red-50 text-red-700';
const LOGIN_STATUS: Record<AgentLoginSession['status'], typeof STARTING_STATUS> = {
  starting: STARTING_STATUS,
  running: { label: 'Waiting for login', classes: STARTING_STATUS.classes },
  succeeded: { label: 'Authenticated', classes: 'border-green-200 bg-green-50 text-green-700' },
  failed: { label: 'Failed', classes: FAILED_STATUS_CLASSES },
  cancelled: { label: 'Cancelled', classes: 'border-gray-200 bg-gray-50 text-gray-600' },
  timed_out: { label: 'Timed out', classes: FAILED_STATUS_CLASSES },
};

function loginSubtitle(agent: AgentConfig, session?: AgentLoginSession): string {
  const target = `Credentials are saved to ${agent.configPath}`;
  return session?.provider ? `${session.provider} · ${target}` : target;
}

const AgentLoginSessionModal: React.FC<AgentLoginSessionModalProps> = ({ agent, onClose, loginOptions, onPiLoginSucceeded }) => {
  const [session, setSession] = useState<AgentLoginSession>();
  const status = (session && LOGIN_STATUS[session.status]) || STARTING_STATUS;
  const [input, setInput] = useState('');
  const [requestError, setRequestError] = useState<string>();
  /** A login for this agent is open elsewhere: offer to take it over. */
  const [takeoverToken, setTakeoverToken] = useState<string>();
  const openElsewhere = Boolean(takeoverToken);
  const [takingOver, setTakingOver] = useState(false);
  const [sending, setSending] = useState(false);
  const sessionRef = useRef<AgentLoginSession | undefined>(undefined);
  const startPromiseRef = useRef<Promise<AgentLoginSession> | undefined>(undefined);
  const mountedRef = useRef(false);
  const cancelTimerRef = useRef<number | undefined>(undefined);
  const cancelledSessionIdsRef = useRef(new Set<string>());
  const closingRef = useRef(false);
  const outputRef = useRef<HTMLDivElement>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const { id: sessionId, status: sessionStatus, output, error: sessionError } = session ?? {};
  const loginError = requestError || sessionError;
  const canTakeOver = openElsewhere && !session;
  const canSend = sessionStatus === 'running' && !sending;
  // Antigravity and Grok raw terminals treat LF as Ctrl+J and expect CR for Enter.
  const enterKey = agent.type === 'antigravity' || agent.type === 'grok' ? '\r' : '\n';

  // Terminal output accumulates, so an earlier menu stays visible after the OAuth link arrives.
  const terminalKeysHint = agent.type === 'antigravity' && sessionStatus === 'running' && output
    && output.lastIndexOf('Select login method:') > output.lastIndexOf('https://')
    ? 'Google OAuth is selected by default. Click the Enter button to continue.'
    : 'Use these for provider and login-method menus.';

  const takeOver = useCallback(async () => {
    if (!takeoverToken || closingRef.current) return;
    setTakingOver(true);
    // Register the replacement before awaiting it, so even a pending login is
    // cancelled if this dialog closes or switches agents.
    const request = startAgentLogin(agent.id, { ...loginOptions, takeoverToken });
    startPromiseRef.current = request;
    const current = () => mountedRef.current && !closingRef.current && startPromiseRef.current === request;
    try {
      const next = await request;
      if (!current()) return;
      sessionRef.current = next;
      setSession(next);
      setTakeoverToken(undefined);
      setRequestError(undefined);
    } catch (error) {
      if (!current()) return;
      setTakeoverToken(error instanceof AgentLoginActiveError ? error.takeoverToken : undefined);
      setRequestError((error as Error).message || 'Could not take the login over');
    } finally {
      if (current()) setTakingOver(false);
    }
  }, [agent.id, loginOptions, takeoverToken]);

  const close = useCallback(async () => {
    if (closingRef.current) return;
    closingRef.current = true;
    const current = sessionRef.current;
    if (current && isActive(current)) {
      try {
        sessionRef.current = await cancelAgentLogin(agent.id, current.id);
        cancelledSessionIdsRef.current.add(current.id);
      } catch {
        // The session may have completed between the last poll and dismissal.
      }
    }
    onClose();
  }, [agent.id, onClose]);

  const lastReportedSuccess = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (agent.type !== 'pi' || sessionStatus !== 'succeeded' || !sessionId || lastReportedSuccess.current === sessionId) return;
    lastReportedSuccess.current = sessionId;
    const provider = session?.provider ?? loginOptions?.provider;
    if (provider) {
      try { localStorage.setItem(`pi-last-login:${agent.id}`, provider); } catch { /* Storage can be disabled. */ }
    }
    onPiLoginSucceeded?.();
  }, [agent.id, agent.type, sessionId, sessionStatus, session?.provider, loginOptions?.provider, onPiLoginSucceeded]);

  useEffect(() => {
    sessionRef.current = session;
  }, [session]);

  useEffect(() => {
    const cancelledSessionIds = cancelledSessionIdsRef.current;
    mountedRef.current = true;
    if (cancelTimerRef.current !== undefined) window.clearTimeout(cancelTimerRef.current);
    let disposed = false;
    startPromiseRef.current ??= loginOptions ? startAgentLogin(agent.id, loginOptions) : startAgentLogin(agent.id);
    const startPromise = startPromiseRef.current;
    void startPromise
      .then(next => {
        if (!disposed && !closingRef.current) {
          sessionRef.current = next;
          setSession(next);
          setRequestError(undefined);
        }
      })
      .catch(error => {
        if (disposed) return;
        setTakeoverToken(error instanceof AgentLoginActiveError ? error.takeoverToken : undefined);
        setRequestError((error as Error).message || 'Could not start agent login');
      });
    return () => {
      disposed = true;
      mountedRef.current = false;
      const latestRequest = startPromiseRef.current ?? startPromise;
      // React StrictMode immediately re-runs effects in development. Deferring
      // cancellation lets that second setup clear this timer, while a real
      // dialog unmount still cleans up the remote session.
      const timerId = window.setTimeout(() => {
        void latestRequest
          .then(current => {
            const latest = sessionRef.current;
            const alreadyFinished = latest?.id === current.id && !isActive(latest);
            if (
              !isActive(current)
              || alreadyFinished
              || cancelledSessionIds.has(current.id)
            ) {
              return undefined;
            }
            return cancelAgentLogin(agent.id, current.id).then(cancelled => {
              cancelledSessionIds.add(current.id);
              return cancelled;
            });
          })
          .catch(() => undefined);
      }, 0);
      cancelTimerRef.current = timerId;
    };
    // Options are chosen once, before this modal mounts.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [agent.id]);

  useEffect(() => {
    if (!sessionId || !sessionStatus || !ACTIVE_STATUSES.has(sessionStatus)) return;
    let disposed = false;
    let timer: number | undefined;
    const poll = async () => {
      let keepPolling = true;
      try {
        const next = await getAgentLogin(agent.id, sessionId);
        if (!disposed) {
          setSession(next);
          setRequestError(undefined);
          keepPolling = isActive(next);
        }
      } catch (error) {
        if (!disposed) {
          setRequestError((error as Error).message || 'Could not refresh login status');
        }
      }
      if (!disposed && keepPolling) {
        timer = window.setTimeout(() => void poll(), POLL_INTERVAL_MS);
      }
    };
    timer = window.setTimeout(() => void poll(), POLL_INTERVAL_MS);
    return () => {
      disposed = true;
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [agent.id, sessionId, sessionStatus]);

  useEffect(() => {
    if (outputRef.current) {
      outputRef.current.scrollTop = outputRef.current.scrollHeight;
    }
  }, [output]);

  useEffect(() => {
    if (sessionStatus === 'running') inputRef.current?.focus();
  }, [sessionStatus]);

  useDialogFocusTrap(dialogRef, close);

  const sendTerminalInput = async (value: string, clearTextInput = false) => {
    if (!session || session.status !== 'running') return;
    setSending(true);
    setRequestError(undefined);
    try {
      const next = await sendAgentLoginInput(agent.id, session.id, value);
      setSession(next);
      if (clearTextInput) setInput('');
    } catch (error) {
      setRequestError((error as Error).message || 'Could not send login response');
    } finally {
      setSending(false);
    }
  };

  const submitInput = (event: React.FormEvent) => {
    event.preventDefault();
    void sendTerminalInput(`${input}${enterKey}`, true);
  };

  return (
    <div
      data-testid="agent-login-backdrop"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
      onMouseDown={event => {
        if (event.target === event.currentTarget) void close();
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="agent-login-title"
        tabIndex={-1}
        className="flex max-h-[90vh] w-full max-w-2xl flex-col overflow-hidden rounded-lg bg-white shadow-xl"
      >
        <div className="flex items-center justify-between border-b border-gray-200 px-5 py-4">
          <div className="flex min-w-0 items-center gap-3">
            <ProviderLogo provider={agent.type} className="h-6 w-6 flex-shrink-0 text-gray-700" />
            <div className="min-w-0">
              <h2 id="agent-login-title" className="truncate text-lg font-semibold text-gray-900">
                Log in to {agent.alias}
              </h2>
              <p className="truncate text-xs text-gray-500">
                {loginSubtitle(agent, session)}
              </p>
            </div>
          </div>
          <span className={`ml-3 shrink-0 whitespace-nowrap rounded-full border px-2.5 py-1 text-xs font-medium ${status.classes}`}>
            {status.label}
          </span>
        </div>

        <div className="flex min-h-0 flex-1 flex-col gap-3 p-5">
          <p className="text-sm text-gray-600">
            Follow the agent’s instructions below. Open any authorization link in a new tab, then paste a requested confirmation code or response here.
          </p>

          <div
            ref={outputRef}
            aria-label="Agent login output"
            className="min-h-52 flex-1 overflow-auto rounded-md bg-slate-950 p-4 font-mono text-xs leading-5 text-slate-200"
          >
            <pre className="whitespace-pre-wrap break-words font-inherit">
              {output ? <LinkifiedOutput output={output} /> : canTakeOver ? 'This login is open elsewhere.' : 'Starting the login…'}
            </pre>
          </div>

          <LoginNotices
            loginError={loginError}
            canTakeOver={canTakeOver}
            takingOver={takingOver}
            onTakeOver={() => { void takeOver(); }}
            succeeded={sessionStatus === 'succeeded'}
          />

          <form onSubmit={submitInput} className="flex gap-2">
            <label htmlFor="agent-login-input" className="sr-only">Login response or confirmation code</label>
            <input
              ref={inputRef}
              id="agent-login-input"
              value={input}
              onChange={event => setInput(event.target.value)}
              disabled={!canSend}
              autoComplete="off"
              spellCheck={false}
              placeholder="Confirmation code, response, or blank for Enter"
              className="min-w-0 flex-1 rounded-md border border-gray-300 px-3 py-2 font-mono text-sm focus:border-primary-500 focus:outline-none focus:ring-1 focus:ring-primary-500 disabled:bg-gray-100"
            />
            <button
              type="submit"
              disabled={!canSend}
              className="rounded-md bg-primary-600 px-4 py-2 text-sm font-medium text-white hover:bg-primary-700 disabled:cursor-not-allowed disabled:bg-gray-300"
            >
              {sending ? 'Sending…' : 'Send'}
            </button>
          </form>

          <TerminalKeys
            enterKey={enterKey}
            disabled={!canSend}
            hint={terminalKeysHint}
            onSend={value => void sendTerminalInput(value)}
          />
        </div>

        <div className="flex justify-end border-t border-gray-200 px-5 py-3">
          <button
            type="button"
            onClick={() => void close()}
            className="rounded-md border border-gray-300 px-4 py-2 text-sm font-medium text-gray-700 hover:bg-gray-50"
          >
            {isActive(session) ? 'Cancel login' : 'Close'}
          </button>
        </div>
      </div>
    </div>
  );
};

/**
 * Pi signs in to one provider per login, so its provider and method are chosen
 * before the login container starts. Other agents start immediately.
 */
const AgentLoginModal: React.FC<AgentLoginModalProps> = ({ agent, onClose, onPiLoginSucceeded }) => {
  // Options belong to the agent they were chosen for.
  const [chosen, setChosen] = useState<{ agentId: string; options: AgentLoginOptions }>();
  const loginOptions = chosen?.agentId === agent.id ? chosen.options : undefined;
  if (agent.type === 'pi' && !loginOptions) {
    return (
      <PiLoginOptionsDialog
        key={agent.id}
        agent={agent}
        onStart={options => setChosen({ agentId: agent.id, options })}
        onClose={onClose}
      />
    );
  }
  return <AgentLoginSessionModal key={agent.id} agent={agent} onClose={onClose} loginOptions={loginOptions} onPiLoginSucceeded={onPiLoginSucceeded} />;
};

export default AgentLoginModal;
