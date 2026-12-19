import type { AgentLoginOptions, AgentType } from '@propr/shared';
import { API_BASE_URL, apiFetch, handleApiResponse } from './apiClient';

export type AgentLoginSessionStatus =
  | 'starting'
  | 'running'
  | 'succeeded'
  | 'failed'
  | 'cancelled'
  | 'timed_out';

export interface AgentLoginSession {
  id: string;
  agentId: string;
  agentType: AgentType;
  /** Provider a Pi login signs in to. */
  provider?: string;
  /** Whether a Pi login saves an API key instead of an account sign-in. */
  apiKey?: boolean;
  status: AgentLoginSessionStatus;
  output: string;
  createdAt: string;
  updatedAt: string;
  expiresAt: string;
  exitCode?: number;
  error?: string;
}

function sessionUrl(agentId: string, sessionId?: string): string {
  const base = `${API_BASE_URL}/api/agents/${encodeURIComponent(agentId)}/login-sessions`;
  return sessionId ? `${base}/${encodeURIComponent(sessionId)}` : base;
}

/** A login for the agent is already open elsewhere; starting again with `takeOver` cancels it. */
export class AgentLoginActiveError extends Error {
  readonly code = 'login_active';
  constructor(message: string, readonly startedAt?: string, readonly takeoverToken?: string) {
    super(message);
    this.name = 'AgentLoginActiveError';
  }
}

async function handleAgentLoginResponse(response: Response): Promise<void> {
  if (!response.ok && response.status !== 401) {
    let data: { error?: string; code?: string; startedAt?: string; takeoverToken?: string } | undefined;
    try {
      data = await response.clone().json() as { error?: string; code?: string; startedAt?: string; takeoverToken?: string };
    } catch { /* Preserve the shared HTTP fallback for malformed responses. */ }
    if (response.status === 409 && data?.code === 'login_active') throw new AgentLoginActiveError(data.error ?? 'A login for this agent is already open', data.startedAt, data.takeoverToken);
    if (data?.error) throw new Error(data.error);
  }
  await handleApiResponse(response);
}

export async function startAgentLogin(
  agentId: string,
  options?: AgentLoginOptions & { takeoverToken?: string },
): Promise<AgentLoginSession> {
  const hasOptions = Boolean(options?.provider || options?.apiKey || options?.takeoverToken);
  const response = await apiFetch(sessionUrl(agentId), {
    method: 'POST',
    ...(hasOptions && {
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ...(options?.provider && { provider: options.provider }),
        ...(options?.apiKey && { apiKey: true }),
        ...(options?.takeoverToken && { takeOver: true, takeoverToken: options.takeoverToken }),
      }),
    }),
    credentials: 'include',
  });
  await handleAgentLoginResponse(response);
  return response.json();
}

export async function getAgentLogin(
  agentId: string,
  sessionId: string,
): Promise<AgentLoginSession> {
  const response = await apiFetch(sessionUrl(agentId, sessionId), {
    credentials: 'include',
  });
  await handleAgentLoginResponse(response);
  return response.json();
}

export async function sendAgentLoginInput(
  agentId: string,
  sessionId: string,
  input: string,
): Promise<AgentLoginSession> {
  const response = await apiFetch(`${sessionUrl(agentId, sessionId)}/input`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ input }),
    credentials: 'include',
  });
  await handleAgentLoginResponse(response);
  return response.json();
}

export async function cancelAgentLogin(
  agentId: string,
  sessionId: string,
): Promise<AgentLoginSession> {
  const response = await apiFetch(sessionUrl(agentId, sessionId), {
    method: 'DELETE',
    credentials: 'include',
  });
  await handleAgentLoginResponse(response);
  return response.json();
}
