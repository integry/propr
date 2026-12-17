import type { FormEvent, RefObject } from 'react';
import { ProviderLogo } from '../../components/ui/ProviderLogo';
import type { AgentLoginSession } from '../../api/agentLoginApi';
import type { AgentConfig } from '../../api/proprApi';
import { AgentLoginGuidedActions } from './AgentLoginGuidedActions';
import { AgentLoginTakeoverNotice, type AgentLoginTakeover } from './AgentLoginModalParts';
import { AgentLoginNotices, AgentLoginResponseForm } from './AgentLoginPresentation';
import { AgentLoginTerminalDetails, AgentLoginTerminalKeys } from './AgentLoginTerminalView';
import type { AgentLoginMethod, AgentLoginPrompt } from './AgentLoginPrompt';
import type { getAgentLoginInputView, getAgentLoginStatus } from './agentLoginViewState';

interface DialogViewProps {
  agent: AgentConfig;
  provider?: string;
  sessionStatus?: AgentLoginSession['status'];
  requestPhase?: 'start' | 'poll' | 'send';
  status: ReturnType<typeof getAgentLoginStatus>;
  onClose: () => void;
  canCancel: boolean;
  /** Set when a login for this agent is open elsewhere and can be taken over. */
  takeover?: AgentLoginTakeover;
  canSend: boolean;
  dialogRef: RefObject<HTMLDivElement | null>;
  prompt: AgentLoginPrompt;
  menuAction?: AgentLoginMethod | 'continue';
  menuFallback: boolean;
  onChooseMenuAction: (action: AgentLoginMethod | 'continue') => void;
  showTerminal: boolean;
  onToggleTerminal: () => void;
  outputRef: RefObject<HTMLDivElement | null>;
  output?: string;
  loginError?: string;
  enterKey: string;
  onSendTerminalKey: (key: string) => void;
  inputView: ReturnType<typeof getAgentLoginInputView>;
  inputRef: RefObject<HTMLInputElement | null>;
  input: string;
  onInputChange: (input: string) => void;
  onSubmitInput: (event: FormEvent) => void;
  sending: boolean;
  privateInput: boolean;
  onOpenRouterFallback: () => void;
}

export function AgentLoginDialogView({
  agent, provider, sessionStatus, requestPhase, status, onClose, canCancel, takeover, canSend, dialogRef,
  prompt, menuAction, menuFallback, onChooseMenuAction, showTerminal, onToggleTerminal, outputRef,
  output, loginError, enterKey, onSendTerminalKey, inputView, inputRef, input, onInputChange,
  onSubmitInput, sending, privateInput, onOpenRouterFallback,
}: DialogViewProps) {
  const running = sessionStatus === 'running';
  const { guidedInput, showInput, invalidDomain, needsText } = inputView;
  const terminalDetails = <AgentLoginTerminalDetails open={showTerminal} onToggle={onToggleTerminal}
    unexpected={running && prompt.kind === 'terminal'} outputRef={outputRef} output={output} error={loginError} />;

  return (
    <div
      data-testid="agent-login-backdrop"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-2 sm:p-4"
      onMouseDown={event => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="agent-login-title"
        tabIndex={-1}
        className="flex max-h-[calc(100dvh-1rem)] w-full max-w-lg flex-col overflow-hidden rounded-lg border border-slate-200 bg-white shadow-xl focus:outline-none sm:max-h-[90dvh]"
      >
        <div className="flex shrink-0 items-center justify-between border-b border-slate-200 px-4 py-4 sm:px-5">
          <div className="flex min-w-0 items-center gap-3">
            <ProviderLogo provider={agent.type} className="h-6 w-6 flex-shrink-0 text-gray-700" />
            <div className="min-w-0">
              <h2 id="agent-login-title" className="truncate text-lg font-semibold text-gray-900">
                Log in to {agent.alias}
              </h2>
              {provider && <p className="mt-0.5 truncate text-xs text-slate-600">{provider}</p>}
            </div>
          </div>
          <span role="status" className={`ml-3 shrink-0 whitespace-nowrap rounded-full border px-2.5 py-1 text-xs font-medium ${status.classes}`}>
            {status.label}
          </span>
        </div>

        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-4 py-4 sm:px-5">
          {running && !menuFallback && (
            <AgentLoginGuidedActions
              key={'code' in prompt ? prompt.code : prompt.kind}
              prompt={prompt}
              canSend={canSend}
              menuAction={menuAction}
              onChooseMenuAction={onChooseMenuAction}
            />
          )}
          {takeover && <AgentLoginTakeoverNotice {...takeover} />}
          <AgentLoginNotices status={sessionStatus} requestPhase={requestPhase}
            waitingForProvider={running && prompt.kind === 'waiting'} hasError={Boolean(loginError) && !takeover} />

          {!guidedInput && terminalDetails}

          {running && prompt.kind === 'openrouter' && !showInput && (
            <button type="button" onClick={onOpenRouterFallback}
              className="block rounded-sm text-sm font-medium text-slate-700 underline decoration-slate-400 underline-offset-2 hover:text-primary-700">
              Paste a code or redirect URL instead
            </button>
          )}
          {showInput && (
            <AgentLoginResponseForm
              inputRef={inputRef} value={input} onChange={onInputChange} onSubmit={onSubmitInput}
              canSend={canSend} sending={sending} privateInput={privateInput} promptKind={prompt.kind}
              invalidDomain={invalidDomain} needsText={needsText}
            />
          )}
          {guidedInput && terminalDetails}
          {running && showTerminal && (
            <AgentLoginTerminalKeys enterKey={enterKey} canSend={canSend} hint="Use these for provider and login-method menus."
              onSend={onSendTerminalKey} />
          )}
        </div>

        <div className="flex shrink-0 justify-end border-t border-slate-200 px-4 py-3 sm:px-5">
          <button
            type="button"
            onClick={onClose}
            className="rounded-md border border-gray-300 px-4 py-2 text-sm font-medium text-gray-700 hover:bg-gray-50"
          >
            {sessionStatus === 'succeeded' ? 'Done' : canCancel ? 'Cancel login' : 'Close'}
          </button>
        </div>
      </div>
    </div>
  );
}
