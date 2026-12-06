import { API_BASE_URL, apiFetch, handleApiResponse } from './apiClient';

// Re-export all types from plannerTypes for backwards compatibility
export type {
  GenerationStepData,
  GenerationStep,
  GenerationTrace,
  GenerationStartResponse,
  PlannerAttachment,
  PlannerDraft,
  ContextStats,
  Granularity,
  ContextRepository,
  GranularityEnforcementMetadata,
  SmartFileSelection,
  PreviewStats,
  PreviewResult,
  PendingPreviewResult,
  PreviewOptions,
  PlanGenerationOptions,
  CreateDraftOptions,
  PlanTask,
  ChatMessage,
  DraftContextConfig,
  UltrafixValidationSetting,
  RefinementResult,
  DraftWithPlan,
  RefineResponse,
  FinalizeResponse,
  IssueSummary,
  DraftListItem,
  GetDraftsOptions,
  PaginatedDraftsResponse,
  RepositoryInfo,
  EpicOnComplete
} from './plannerTypes';

import type {
  PlannerDraft,
  PlannerAttachment,
  ContextStats,
  PreviewOptions,
  PreviewResult,
  PendingPreviewResult,
  PlanGenerationOptions,
  GenerationStartResponse,
  CreateDraftOptions,
  DraftWithPlan,
  PlanTask,
  ChatMessage,
  DraftContextConfig,
  UltrafixValidationSetting,
  RefineResponse,
  FinalizeResponse,
  GetDraftsOptions,
  PaginatedDraftsResponse,
  RepositoryInfo,
  EpicOnComplete
} from './plannerTypes';

// Re-export from plannerDraftManagementApi for backwards compatibility
export {
  resetDraftToSetup,
  validateContextRepository,
  abortGeneration,
  abortRefinement,
  reviseDraft,
  pauseDraft,
  resumeDraft
} from './plannerDraftManagementApi';
export type {
  ValidateContextRepositoryResponse,
  ReviseDraftResponse,
  PauseResumeResponse
} from './plannerDraftManagementApi';

export const createDraft = async (repository: string, prompt: string, options?: CreateDraftOptions): Promise<PlannerDraft> => {
  const response = await apiFetch(`${API_BASE_URL}/api/planner/drafts`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ repository, prompt, todoIds: options?.todoIds, mode: options?.mode }),
    credentials: 'include'
  });
  await handleApiResponse(response);
  return response.json();
};

export const getDraft = async (id: string): Promise<PlannerDraft> => {
  const response = await apiFetch(`${API_BASE_URL}/api/planner/drafts/${id}`, { credentials: 'include' });
  await handleApiResponse(response);
  return response.json();
};

export const getContextStats = async (draftId: string, config: { level: string }): Promise<ContextStats> => {
  const response = await apiFetch(`${API_BASE_URL}/api/planner/context/stats`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ draftId, ...config }),
    credentials: 'include'
  });
  await handleApiResponse(response);
  return response.json();
};

export const uploadAttachment = async (draftId: string, file: File): Promise<PlannerAttachment> => {
  const formData = new FormData();
  formData.append('file', file);
  const response = await apiFetch(`${API_BASE_URL}/api/planner/drafts/${draftId}/attachments`, {
    method: 'POST',
    body: formData,
    credentials: 'include'
  });
  await handleApiResponse(response);
  return response.json();
};

export const removeAttachment = async (draftId: string, attachmentId: string): Promise<void> => {
  const response = await apiFetch(`${API_BASE_URL}/api/planner/drafts/${draftId}/attachments/${attachmentId}`, {
    method: 'DELETE',
    credentials: 'include'
  });
  await handleApiResponse(response);
};

export const generatePlan = async (draftId: string, options?: PlanGenerationOptions): Promise<GenerationStartResponse> => {
  const response = await apiFetch(`${API_BASE_URL}/api/planner/generate`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ draftId, ...options }),
    credentials: 'include'
  });
  await handleApiResponse(response);
  return response.json();
};

export const previewContext = async (options: PreviewOptions, signal?: AbortSignal): Promise<PreviewResult | PendingPreviewResult> => {
  const response = await apiFetch(`${API_BASE_URL}/api/planner/preview`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(options),
    credentials: 'include',
    signal
  });
  await handleApiResponse(response);
  return response.json();
};

export const getDraftWithPlan = async (id: string): Promise<DraftWithPlan> => {
  const response = await apiFetch(`${API_BASE_URL}/api/planner/drafts/${id}`, { credentials: 'include' });
  await handleApiResponse(response);
  return response.json();
};

export const updateDraft = async (draftId: string, data: { plan_json?: PlanTask[]; chat_history?: ChatMessage[]; initial_prompt?: string; name?: string; context_config?: DraftContextConfig }): Promise<void> => {
  const response = await apiFetch(`${API_BASE_URL}/api/planner/drafts/${draftId}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
    credentials: 'include'
  });
  await handleApiResponse(response);
};

export const refinePlan = async (draftId: string, currentPlan: PlanTask[], instruction: string, signal?: AbortSignal, generationModel?: string): Promise<RefineResponse> => {
  const response = await apiFetch(`${API_BASE_URL}/api/planner/refine`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    // Send the chosen model when the user overrides it; the server otherwise
    // refines with the model the plan was generated with.
    body: JSON.stringify({ draftId, plan: currentPlan, instruction, ...(generationModel ? { generationModel } : {}) }),
    credentials: 'include',
    signal
  });
  await handleApiResponse(response);
  return response.json();
};

export const finalizePlan = async (draftId: string): Promise<FinalizeResponse> => {
  const response = await apiFetch(`${API_BASE_URL}/api/planner/finalize`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ draftId }),
    credentials: 'include'
  });
  await handleApiResponse(response);
  return response.json();
};

export interface UpdateExecutionSettingsOptions {
  useEpic?: boolean;
  autoMerge?: boolean;
  epicOnComplete?: EpicOnComplete;
  runUltrafix?: boolean;
  ultrafixGoal?: number | null;
  ultrafixMaxCycles?: number | null;
  /** The plan's Ultrafix validation mode; null clears it so the instance setting applies. */
  ultrafixValidation?: UltrafixValidationSetting | null;
  /** The plan spend ceiling in USD; null or 0 clears it. */
  maxPlanCostUsd?: number | null;
}

export interface UpdateExecutionSettingsResponse {
  success: boolean;
  useEpic: boolean;
  autoMerge: boolean;
  epicOnComplete: EpicOnComplete;
  runUltrafix: boolean;
  ultrafixGoal: number | null;
  ultrafixMaxCycles: number | null;
  ultrafixValidation?: UltrafixValidationSetting | null;
  maxPlanCostUsd?: number | null;
}

/**
 * Updates the execution settings for a draft.
 * These settings are persisted in context_config and survive page refreshes.
 */
export const updateExecutionSettings = async (
  draftId: string,
  options: UpdateExecutionSettingsOptions
): Promise<UpdateExecutionSettingsResponse> => {
  const response = await apiFetch(`${API_BASE_URL}/api/planner/drafts/${draftId}/execution-settings`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(options),
    credentials: 'include'
  });
  await handleApiResponse(response);
  return response.json();
};

export const getDrafts = async (options: GetDraftsOptions = {}): Promise<PaginatedDraftsResponse> => {
  const params = new URLSearchParams();
  if (options.page !== undefined) params.append('page', options.page.toString());
  if (options.limit !== undefined) params.append('limit', options.limit.toString());
  if (options.repository && options.repository !== 'all') params.append('repository', options.repository);
  if (options.search && options.search.trim()) params.append('search', options.search.trim());
  if (options.status && options.status !== 'all') params.append('status', options.status);
  if (options.excludeStatuses) params.append('excludeStatuses', options.excludeStatuses);
  const queryString = params.toString();
  const url = queryString ? `${API_BASE_URL}/api/planner/drafts?${queryString}` : `${API_BASE_URL}/api/planner/drafts`;
  const response = await apiFetch(url, { credentials: 'include' });
  await handleApiResponse(response);
  return response.json();
};

export const deleteDraft = async (draftId: string): Promise<void> => {
  const response = await apiFetch(`${API_BASE_URL}/api/planner/drafts/${draftId}`, {
    method: 'DELETE',
    credentials: 'include'
  });
  await handleApiResponse(response);
};

export interface RepositoryCount {
  repo: string;
  count: number;
}

export interface RepositoriesResponse {
  repositories: RepositoryCount[];
  total: number;
}

export const getDraftRepositories = async (): Promise<RepositoriesResponse> => {
  const response = await apiFetch(`${API_BASE_URL}/api/planner/drafts/repositories`, {
    credentials: 'include'
  });
  await handleApiResponse(response);
  return response.json();
};

export const getRepositoryInfo = async (draftId: string): Promise<RepositoryInfo> => {
  const response = await apiFetch(`${API_BASE_URL}/api/planner/drafts/${draftId}/repository-info`, { credentials: 'include' });
  await handleApiResponse(response);
  return response.json();
};

export const getAttachmentUrl = (draftId: string, attachmentId: string): string => {
  return `${API_BASE_URL}/api/planner/drafts/${draftId}/attachments/${attachmentId}`;
};

export const downloadContext = async (options: PreviewOptions): Promise<Blob> => {
  const response = await apiFetch(`${API_BASE_URL}/api/planner/preview/context`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(options),
    credentials: 'include'
  });
  await handleApiResponse(response);
  return response.blob();
};
