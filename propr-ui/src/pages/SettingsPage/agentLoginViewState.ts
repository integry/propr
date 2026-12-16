import type { AgentLoginOptions } from '@propr/shared';
import type { AgentLoginSession } from '../../api/agentLoginApi';
import { readCopilotDomain, type AgentLoginPrompt } from './AgentLoginPrompt';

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

export function getAgentLoginStatus(status: AgentLoginSession['status'] | undefined, failedToStart: boolean) {
  if (status) return LOGIN_STATUS[status];
  return failedToStart ? LOGIN_STATUS.failed : STARTING_STATUS;
}

export function loginCredentialIdentity(session?: AgentLoginSession, options?: AgentLoginOptions) {
  const privateInput = Boolean(session?.apiKey || options?.apiKey);
  return { privateInput, piProvider: privateInput ? undefined : session?.provider || options?.provider };
}

interface TerminalVisibility {
  terminalPreference?: boolean;
  sessionStatus?: AgentLoginSession['status'];
  promptKind: AgentLoginPrompt['kind'];
  menuFallback: boolean;
}

export function isAgentLoginTerminalVisible({ terminalPreference, sessionStatus, promptKind, menuFallback }: TerminalVisibility) {
  if (terminalPreference !== undefined) return terminalPreference;
  if (sessionStatus === 'running') return promptKind === 'terminal' || menuFallback;
  return sessionStatus === 'failed' && promptKind === 'terminal';
}

interface InputView {
  promptKind: AgentLoginPrompt['kind'];
  input: string;
  running: boolean;
  showTerminal: boolean;
  openRouterFallback: boolean;
}

export function getAgentLoginInputView({ promptKind, input, running, showTerminal, openRouterFallback }: InputView) {
  const guidedCode = promptKind === 'claude' || promptKind === 'anthropic';
  const copilotDomain = promptKind === 'github-copilot';
  const normalizeDomain = copilotDomain && !showTerminal;
  const normalizedDomain = normalizeDomain ? readCopilotDomain(input) : input;
  const invalidDomain = normalizedDomain === undefined;
  const guidedInput = guidedCode || promptKind === 'openrouter' || copilotDomain;
  const needsText = guidedInput && !copilotDomain && !showTerminal;
  const showGuidedInput = guidedInput && (promptKind !== 'openrouter' || openRouterFallback);
  return {
    guidedInput, needsText, invalidDomain,
    showInput: running && (showTerminal || showGuidedInput),
    valueToSend: normalizedDomain ?? '',
  };
}
