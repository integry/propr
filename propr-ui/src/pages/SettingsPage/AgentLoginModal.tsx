import { notifyAgentUsageAccountChanged } from '../../api/agentUsageEvents';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { AgentConfig } from '../../api/proprApi';
import {
  cancelAgentLogin,
  getAgentLogin,
  sendAgentLoginInput,
  startAgentLogin,
  type AgentLoginSession,
} from '../../api/agentLoginApi';
import type { AgentLoginOptions } from '@propr/shared';
import PiLoginOptionsDialog from './PiLoginOptionsDialog';
import { AgentLoginDialogView } from './AgentLoginDialogView';
import { getAgentLoginInputView, getAgentLoginStatus, isAgentLoginTerminalVisible, loginCredentialIdentity } from './agentLoginViewState';
import { readAgentLoginPrompt, type AgentLoginMethod } from './AgentLoginPrompt';

const POLL_INTERVAL_MS = 750;
const ACTIVE_STATUSES = new Set(['starting', 'running']);
const CARRIAGE_RETURN_PROVIDERS = new Set(['antigravity', 'grok']);
const FOCUSABLE_SELECTOR = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(',');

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


const AgentLoginSessionModal: React.FC<AgentLoginSessionModalProps> = ({ agent, onClose, loginOptions, onPiLoginSucceeded }) => {
  const [session, setSession] = useState<AgentLoginSession>();
  const [input, setInput] = useState('');
  const [requestError, setRequestError] = useState<{ phase: 'start' | 'poll' | 'send'; message: string }>();
  const [terminalPreference, setTerminalPreference] = useState<boolean>();
  const [openRouterFallback, setOpenRouterFallback] = useState(false);
  const [allowPublicGitHubDevice, setAllowPublicGitHubDevice] = useState(false);
  const [menuAction, setMenuAction] = useState<AgentLoginMethod | 'continue'>();
  const [menuFallback, setMenuFallback] = useState(false);
  const [sending, setSending] = useState(false);
  const inputGenerationRef = useRef(0);
  const inputPendingRef = useRef(false);
  const sessionRef = useRef<AgentLoginSession | undefined>(undefined);
  const startPromiseRef = useRef<Promise<AgentLoginSession> | undefined>(undefined);
  const startAgentIdRef = useRef<string | undefined>(undefined);
  const cancelTimerRef = useRef<{ id: number; agentId: string } | undefined>(undefined);
  const cancelledSessionIdsRef = useRef(new Set<string>());
  const closingRef = useRef(false);
  const outputRef = useRef<HTMLDivElement>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const { id: sessionId, status: sessionStatus, output, error: sessionError } = session ?? {};
  const status = getAgentLoginStatus(sessionStatus, requestError?.phase === 'start');
  const { privateInput, piProvider } = loginCredentialIdentity(session, loginOptions);
  const prompt = useMemo(
    () => readAgentLoginPrompt(agent.type, output ?? '', piProvider, allowPublicGitHubDevice),
    [agent.type, output, piProvider, allowPublicGitHubDevice],
  );
  const running = sessionStatus === 'running';
  const canSend = running && !sending;
  const showTerminal = isAgentLoginTerminalVisible({ terminalPreference, sessionStatus, promptKind: prompt.kind, menuFallback });
  const loginError = requestError?.message || sessionError;
  const inputView = getAgentLoginInputView({ promptKind: prompt.kind, input, running, showTerminal, openRouterFallback });
  // Antigravity and Grok raw terminals treat LF as Ctrl+J and expect CR for Enter.
  const enterKey = CARRIAGE_RETURN_PROVIDERS.has(agent.type) ? '\r' : '\n';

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
    if (sessionStatus !== 'succeeded' || !sessionId || lastReportedSuccess.current === sessionId) return;
    lastReportedSuccess.current = sessionId;
    if (agent.type !== 'pi') { notifyAgentUsageAccountChanged(); return; }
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
    if (cancelTimerRef.current?.agentId === agent.id) {
      window.clearTimeout(cancelTimerRef.current.id);
      cancelTimerRef.current = undefined;
    }
    const agentChanged = startAgentIdRef.current !== undefined
      && startAgentIdRef.current !== agent.id;
    if (agentChanged) {
      startPromiseRef.current = undefined;
      sessionRef.current = undefined;
      setSession(undefined);
      setInput('');
      inputGenerationRef.current++;
      inputPendingRef.current = false;
      setSending(false);
      setRequestError(undefined);
      setTerminalPreference(undefined);
      setOpenRouterFallback(false);
      setAllowPublicGitHubDevice(false);
      setMenuAction(undefined);
      setMenuFallback(false);
      closingRef.current = false;
    }
    startAgentIdRef.current = agent.id;

    let disposed = false;
    startPromiseRef.current ??= loginOptions ? startAgentLogin(agent.id, loginOptions) : startAgentLogin(agent.id);
    const startPromise = startPromiseRef.current;
    void startPromise
      .then(next => {
        sessionRef.current = next;
        if (!disposed) {
          setSession(next);
          setRequestError(undefined);
        }
      })
      .catch(error => {
        if (!disposed) setRequestError({ phase: 'start', message: (error as Error).message || 'Could not start agent login' });
      });
    return () => {
      disposed = true;
      // React StrictMode immediately re-runs effects in development. Deferring
      // cancellation lets that second setup clear this timer, while a real
      // dialog unmount still cleans up the remote session.
      const timerId = window.setTimeout(() => {
        void startPromise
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
      cancelTimerRef.current = { id: timerId, agentId: agent.id };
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
      const generation = inputGenerationRef.current;
      const overlappedInput = inputPendingRef.current;
      // A GET started before/during a terminal input can return a stale menu
      // after the POST's newer reply. Never act on that obsolete selection.
      const currentPoll = () => !disposed && !overlappedInput
        && inputGenerationRef.current === generation && !inputPendingRef.current;
      try {
        const next = await getAgentLogin(agent.id, sessionId);
        if (currentPoll()) {
          setSession(next);
          keepPolling = isActive(next);
          setRequestError(previous => previous?.phase === 'poll' || !keepPolling ? undefined : previous);
        }
      } catch (error) {
        if (currentPoll()) {
          setRequestError({ phase: 'poll', message: (error as Error).message || 'Could not refresh login status' });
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
  }, [output, showTerminal]);

  useEffect(() => {
    // Don't steal focus if the user started tabbing while the prompt loaded.
    if (inputView.showInput && document.activeElement === dialogRef.current) inputRef.current?.focus();
  }, [inputView.showInput]);

  useEffect(() => {
    dialogRef.current?.focus();
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        void close();
        return;
      }
      if (event.key !== 'Tab' || !dialogRef.current) return;
      const focusable = [...dialogRef.current.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)]
        .filter(element => !element.hasAttribute('disabled'));
      if (focusable.length === 0) {
        event.preventDefault();
        dialogRef.current.focus();
        return;
      }
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (!dialogRef.current.contains(document.activeElement)) {
        event.preventDefault();
        (event.shiftKey ? last : first).focus();
      } else if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };
    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [close]);

  const currentMenuMethod = running && 'selected' in prompt ? prompt.selected : undefined;
  useEffect(() => {
    if (!menuAction) return;
    if (!currentMenuMethod || currentMenuMethod === menuAction) {
      setMenuAction(undefined);
      setMenuFallback(false);
      return;
    }

    // Do not assume a key press selected the option or advanced the provider.
    // If the terminal never confirms the change, hand control back to the user.
    const timeout = window.setTimeout(() => {
      setMenuAction(undefined);
      setMenuFallback(true);
      setTerminalPreference(true);
    }, 3500);
    return () => window.clearTimeout(timeout);
  }, [menuAction, currentMenuMethod]);

  const sendTerminalInput = async (value: string, clearTextInput = false) => {
    if (!canSend || !session || inputPendingRef.current) return false;
    const generation = ++inputGenerationRef.current;
    inputPendingRef.current = true;
    setSending(true);
    setRequestError(undefined);
    try {
      const next = await sendAgentLoginInput(agent.id, session.id, value);
      if (closingRef.current || inputGenerationRef.current !== generation) return false;
      setSession(next);
      if (clearTextInput) setInput('');
      return true;
    } catch (error) {
      if (!closingRef.current && inputGenerationRef.current === generation) {
        setRequestError({ phase: 'send', message: (error as Error).message || 'Could not send login response' });
      }
      return false;
    } finally {
      if (inputGenerationRef.current === generation) {
        inputPendingRef.current = false;
        setSending(false);
      }
    }
  };

  const chooseMenuAction = async (action: AgentLoginMethod | 'continue') => {
    if (!canSend || menuAction || !currentMenuMethod || currentMenuMethod === action) return;
    setMenuAction(action);
    const key = action === 'continue' ? enterKey : (action === 'sso' || action === 'cloud-project' || action === 'grok') ? '\u001b[B' : '\u001b[A';
    if (!await sendTerminalInput(key) && startAgentIdRef.current === agent.id) setMenuAction(undefined);
  };

  const submitInput = (event: React.FormEvent) => {
    event.preventDefault();
    if (inputView.invalidDomain || (inputView.needsText && !input.trim())) return;
    if (prompt.kind === 'github-copilot') {
      const domain = inputView.valueToSend;
      setAllowPublicGitHubDevice(!showTerminal && (domain === '' || domain === 'github.com'));
    }
    void sendTerminalInput(`${inputView.valueToSend}${enterKey}`, true);
  };

  return (
    <AgentLoginDialogView
      agent={agent}
      provider={session?.provider}
      status={status}
      sessionStatus={sessionStatus}
      requestPhase={requestError?.phase}
      canCancel={isActive(session) || (!session && !requestError)}
      onClose={() => { void close(); }}
      dialogRef={dialogRef}
      prompt={prompt}
      menuAction={menuAction}
      menuFallback={menuFallback}
      canSend={canSend}
      onChooseMenuAction={action => { void chooseMenuAction(action); }}
      showTerminal={showTerminal}
      onToggleTerminal={() => setTerminalPreference(!showTerminal)}
      outputRef={outputRef}
      output={output}
      loginError={loginError}
      enterKey={enterKey}
      onSendTerminalKey={key => { void sendTerminalInput(key); }}
      inputView={inputView}
      inputRef={inputRef}
      input={input}
      onInputChange={setInput}
      onSubmitInput={submitInput}
      sending={sending}
      privateInput={privateInput}
      onOpenRouterFallback={() => {
        setOpenRouterFallback(true);
        requestAnimationFrame(() => inputRef.current?.focus());
      }}
    />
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
  return <AgentLoginSessionModal agent={agent} onClose={onClose} loginOptions={loginOptions} onPiLoginSucceeded={onPiLoginSucceeded} />;
};

export default AgentLoginModal;
