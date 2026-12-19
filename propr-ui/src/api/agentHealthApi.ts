import { API_BASE_URL, apiFetch, handleApiResponse, shareInFlightApiRead } from './apiClient';

export interface AgentHealthResult {
  agentId: string;
  accountIdentifier?: string;
  status: 'ready' | 'error' | 'disabled' | 'preparing';
  model?: string;
  error?: string;
  errorCode?: 'auth_required' | 'rate_limit' | 'unknown' | 'preparation_failed' | 'runtime_unavailable';
  /** Configuration evidence for Dot only; configured does not mean a client is connected. */
  dotSetupStatus?: 'worker_not_configured' | 'repository_not_configured' | 'configured' | 'unavailable';
  /** Independent, read-only Dot setup evidence, not a connection claim. */
  dotSetupChecks?: {
    mcpHttps: 'verified' | 'not_configured' | 'unknown';
    workerRegistration: 'verified' | 'not_configured' | 'unknown';
    workerPolling: 'verified' | 'not_verified' | 'unknown';
  };
  /** Dedicated worker OAuth setup; does not report whether a particular chat is active. */
  dotWorkerSetup?: {
    endpointUrl?: string;
    oauthAuthorization: 'authorized' | 'not_authorized' | 'disabled' | 'unknown';
    oauthPolling?: 'recent' | 'not_seen' | 'unknown';
    lastOAuthPollAt?: string | null;
  };
  /** Explicit health recheck only; a read-only, capped snapshot with no work identifiers. */
  dotPendingWork?: { status: 'unavailable' } | {
    status: 'checked';
    entries: {
      kind: 'execute' | 'analyze' | 'plan' | 'merge' | 'review';
      enqueuedAt: string;
      eligibility: 'eligible' | 'not_claimable' | 'unknown';
    }[];
    hasMore: boolean;
  };
  /** Remote agent runtime (`sprites`, `fly-machines`) the check reported on; absent for Docker. */
  runtime?: string;
  /** What a remote run uses, e.g. "Sprites, claude CLI 2.1.330". */
  detail?: string;
  /** Provider credential status from Pi's store or no-refresh CLI check. */
  credentials?: {
    status: 'ready' | 'not_ready' | 'invalid';
    provider?: string;
    /** Provider checked by Pi in the agent runtime. */
    checkedProvider?: string;
    reason?: string;
    /** Pi credential readiness by provider. */
    providerStatuses?: Record<string, 'ready' | 'not_ready' | 'invalid'>;
  };
}

export function checkAgentHealth(agentId: string, configurationKey = agentId, fresh = false): Promise<AgentHealthResult> {
  // Both responsive layouts and StrictMode can mount the same configuration.
  // Share concurrent probes within the current authenticated instance scope.
  return shareInFlightApiRead(`agent-health:${configurationKey}:${fresh}`, async signal => {
    const response = await apiFetch(`${API_BASE_URL}/api/agents/${encodeURIComponent(agentId)}/health${fresh ? '?fresh=true' : ''}`, {
      method: 'POST',
      credentials: 'include',
      signal,
    });
    await handleApiResponse(response);
    return response.json();
  });
}
