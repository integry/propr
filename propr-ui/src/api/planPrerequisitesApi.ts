import { API_BASE_URL, apiFetch, handleApiResponse } from './apiClient';
import type { DraftListItem, OnPrerequisitesLanded, PlanDeferredExecutionSettings, PlanPrerequisite, PlanWaitingStart } from './plannerTypes';

/** Replaces the plan's prerequisites (the plans that must land before it starts); returns them as stored. */
export const updatePlanPrerequisites = async (draftId: string, planIds: string[]): Promise<PlanPrerequisite[]> => {
  const response = await apiFetch(`${API_BASE_URL}/api/planner/drafts/${draftId}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ dependsOnPlans: planIds }),
    credentials: 'include',
  });
  await handleApiResponse(response);
  const body = await response.json() as { dependsOnPlans?: PlanPrerequisite[] };
  return body.dependsOnPlans ?? [];
};

/** Cancels the plan's waiting start; the plan is as it was before the start was requested. */
export const cancelPlanWaitingStart = async (draftId: string): Promise<{ cancelled: boolean; waitingStart: PlanWaitingStart | null }> => {
  const response = await apiFetch(`${API_BASE_URL}/api/planner/drafts/${draftId}/pending-start`, {
    method: 'DELETE',
    credentials: 'include',
  });
  await handleApiResponse(response);
  return response.json();
};

/** The user's plans a prerequisite can be chosen from (most recently updated first). */
export const listPrerequisiteCandidates = async (): Promise<DraftListItem[]> => {
  const response = await apiFetch(`${API_BASE_URL}/api/planner/drafts?limit=100`, { credentials: 'include' });
  await handleApiResponse(response);
  const body = await response.json() as { drafts?: DraftListItem[] };
  return body.drafts ?? [];
};

/**
 * Saves what happens when the plan's last prerequisite lands (and the settings a `generate_and_start` plan starts
 * with); returns the setting and the settings as stored. A refusal (no prerequisites, no execution settings) throws.
 */
export const updatePlanDeferredGeneration = async (draftId: string, change: {
  onPrerequisitesLanded: OnPrerequisitesLanded; executionSettings?: PlanDeferredExecutionSettings;
}): Promise<{ onPrerequisitesLanded: OnPrerequisitesLanded; executionSettings: PlanDeferredExecutionSettings | null }> => {
  const response = await apiFetch(`${API_BASE_URL}/api/planner/drafts/${draftId}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(change),
    credentials: 'include',
  });
  await handleApiResponse(response);
  const body = await response.json() as { onPrerequisitesLanded?: OnPrerequisitesLanded; executionSettings?: PlanDeferredExecutionSettings | null };
  return { onPrerequisitesLanded: body.onPrerequisitesLanded ?? 'none', executionSettings: body.executionSettings ?? null };
};
