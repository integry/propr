import { USAGE_TIPS_SETTINGS_CHANGED } from './usageTipsApi';
import type {
  AgentConfig,
  MonitoredRepo,
  RepoBranchesResponse,
  RepoConfigResponse,
  RepoWorkflowsResponse,
  SystemSettings,
} from './proprTypes';
import type { SyntheticAgentConfig } from '@propr/shared';
import { API_BASE_URL, apiFetch, handleApiResponse } from './apiClient';

async function getJson<T>(path: string): Promise<T> {
  const response = await apiFetch(`${API_BASE_URL}${path}`, { credentials: 'include' });
  await handleApiResponse(response);
  return response.json();
}

async function postJson<T>(path: string, body: Record<string, unknown>): Promise<T> {
  const response = await apiFetch(`${API_BASE_URL}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    credentials: 'include',
  });
  await handleApiResponse(response);
  return response.json();
}

export interface RepoConfigUpdateResponse extends RepoConfigResponse {
  success: boolean;
  /** Revision of the saved list from `X-ProPR-Config-Revision`, for the next save's expectedRevision. */
  revision?: string;
}

export interface RepoConfigSnapshot extends RepoConfigResponse {
  /** Revision of the stored list from `X-ProPR-Config-Revision`; absent on servers that do not send it. */
  revision?: string;
}

/** A repository save was refused because the stored list changed after this page loaded it. */
export class StaleConfigRevisionError extends Error {
  readonly status = 409;
  readonly code = 'STALE_REVISION';

  constructor(message = 'Repository configuration changed. Read it again and repeat the change.') {
    super(message);
    this.name = 'StaleConfigRevisionError';
  }
}

export interface GithubReposResponse {
  repos: string[];
}

export interface FollowupKeywordsResponse {
  followup_keywords: string[];
}

export interface FollowupIgnoreKeywordsResponse {
  followup_ignore_keywords: string[];
}

export interface PrLabelResponse {
  pr_label: string;
}

export interface AiPrimaryTagResponse {
  ai_primary_tag: string;
}

export interface PrimaryProcessingLabelsResponse {
  primary_processing_labels: string[];
}

type ConfigWriteResponse<T> = T & { success: boolean };

export const getRepoConfig = async (): Promise<RepoConfigSnapshot> => {
  const response = await apiFetch(`${API_BASE_URL}/api/config/repos`, { credentials: 'include' });
  await handleApiResponse(response);
  const data = await response.json() as RepoConfigResponse;
  const revision = response.headers.get('X-ProPR-Config-Revision');
  return revision ? { ...data, revision } : data;
};
export const updateRepoConfig = async (
  repos: MonitoredRepo[],
  { expectedRevision }: { expectedRevision: string | null }
): Promise<RepoConfigUpdateResponse> => {
  if (!expectedRevision?.trim()) {
    throw new Error('Cannot save without the repository configuration revision. Reload this page and repeat the change.');
  }
  const response = await apiFetch(`${API_BASE_URL}/api/config/repos`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      repos_to_monitor: repos,
      expectedRevision
    }),
    credentials: 'include'
  });
  if (response.status === 409) {
    const code = await response.clone().json().then((body: { code?: unknown }) => body?.code, () => undefined);
    if (code === 'STALE_REVISION') throw new StaleConfigRevisionError();
  }
  await handleApiResponse(response);
  const data = await response.json() as RepoConfigUpdateResponse;
  const revision = response.headers.get('X-ProPR-Config-Revision');
  return revision ? { ...data, revision } : data;
};
export const getAvailableGithubRepos = (): Promise<GithubReposResponse> => getJson('/api/github/repos');
export const getRepoBranches = (owner: string, repo: string): Promise<RepoBranchesResponse> =>
  getJson(`/api/github/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/branches`);
export const getRepoWorkflows = (owner: string, repo: string): Promise<RepoWorkflowsResponse> =>
  getJson(`/api/github/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/workflows`);
export const getSettings = (): Promise<SystemSettings> => getJson('/api/config/settings');

export interface ConfigUpdateResponse {
  success: boolean;
  settings?: Record<string, unknown>;
  warnings?: string[];
}

export const updateSettings = async (
  settings: Record<string, unknown>,
  options: { expectedRevision?: string } = {}
): Promise<ConfigUpdateResponse> => {
  const result = await postJson<ConfigUpdateResponse>('/api/config/settings', {
    settings,
    ...(options.expectedRevision ? { expectedRevision: options.expectedRevision } : {})
  });
  if ('usage_tips_enabled' in settings) {
    window.dispatchEvent(new Event(USAGE_TIPS_SETTINGS_CHANGED));
  }
  return result;
};
export const getFollowupKeywords = (): Promise<FollowupKeywordsResponse> => getJson('/api/config/followup-keywords');
export const updateFollowupKeywords = (keywords: string[]): Promise<ConfigWriteResponse<FollowupKeywordsResponse>> =>
  postJson('/api/config/followup-keywords', { followup_keywords: keywords });
export const getFollowupIgnoreKeywords = (): Promise<FollowupIgnoreKeywordsResponse> => getJson('/api/config/followup-ignore-keywords');
export const updateFollowupIgnoreKeywords = (keywords: string[]): Promise<ConfigWriteResponse<FollowupIgnoreKeywordsResponse>> =>
  postJson('/api/config/followup-ignore-keywords', { followup_ignore_keywords: keywords });
export const getPrLabel = (): Promise<PrLabelResponse> => getJson('/api/config/pr-label');
export const updatePrLabel = (prLabel: string): Promise<ConfigWriteResponse<PrLabelResponse>> =>
  postJson('/api/config/pr-label', { pr_label: prLabel });
export const getAiPrimaryTag = (): Promise<AiPrimaryTagResponse> => getJson('/api/config/ai-primary-tag');
export const updateAiPrimaryTag = (aiPrimaryTag: string): Promise<ConfigWriteResponse<AiPrimaryTagResponse>> =>
  postJson('/api/config/ai-primary-tag', { ai_primary_tag: aiPrimaryTag });
export const getPrimaryProcessingLabels = (): Promise<PrimaryProcessingLabelsResponse> => getJson('/api/config/primary-processing-labels');
export const updatePrimaryProcessingLabels = (primaryLabels: string[]): Promise<ConfigWriteResponse<PrimaryProcessingLabelsResponse>> =>
  postJson('/api/config/primary-processing-labels', { primary_processing_labels: primaryLabels });

/** Configured vs in-effect CLI version of one enabled agent. */
export interface AgentCliVersionState {
  agentId: string;
  alias: string;
  type: string;
  configuredVersion: string | null;
  /** The CLI version runs use right now; null when no image is in use yet. */
  effectiveVersion: string | null;
  /** Verified CLI for catalog compatibility on this agent's local Docker runtime. */
  localCatalogVersion?: string;
  /** Version proof usable for Claude review sizing, absent for operator-mutable image tags. */
  reviewCliVersion?: string;
  status: 'ready' | 'preparing' | 'failed';
  error?: string;
  /** The next automatic attempt: a backoff retry or the end of a circuit cooldown. */
  nextRetryAt?: string;
  /** A failed preparation recovers without an operator (false only for disk pressure). */
  automaticRetry?: boolean;
}

export interface SaveAgentsResponse {
  success: boolean;
  agents: AgentConfig[];
  cliVersionStates?: AgentCliVersionState[];
  warnings?: string[];
}

export interface AgentsResponse {
  agents: AgentConfig[];
  cliVersionStates?: AgentCliVersionState[];
}

export const getAgents = (): Promise<AgentsResponse> => getJson('/api/config/agents');
export const saveAgents = (agents: AgentConfig[]): Promise<SaveAgentsResponse> =>
  postJson('/api/config/agents', { agents });

export interface SyntheticAgentsResponse {
  synthetic_agents: SyntheticAgentConfig[];
}

export interface SaveSyntheticAgentsResponse extends SyntheticAgentsResponse {
  success: boolean;
  warnings?: string[];
}

export const getSyntheticAgents = (): Promise<SyntheticAgentsResponse> =>
  getJson('/api/config/synthetic-agents');

export const saveSyntheticAgents = (
  syntheticAgents: SyntheticAgentConfig[],
): Promise<SaveSyntheticAgentsResponse> =>
  postJson('/api/config/synthetic-agents', { synthetic_agents: syntheticAgents });
export const getOpenCodeModels = (agentId?: string): Promise<{ models: string[] }> => {
  const params = agentId ? `?agentId=${encodeURIComponent(agentId)}` : '';
  return getJson(`/api/agents/opencode/models${params}`);
};
