import { checkPlannerTextSources, loadSettings, PlannerTextSourceError, resolveConfiguredModel, type TaskDraftConfig } from '@propr/core';
import type { GenerateRequestBody } from './types.js';

/** Check stored uploads after repository authorization and before claiming/starting a run. */
export async function checkGenerationTextInputs(body: GenerateRequestBody, draft: Record<string, unknown>, saved: TaskDraftConfig | null) {
  if (saved?.mode === 'import' || !draft.attachments) return;
  await checkPlannerTextSources(draft.attachments as Parameters<typeof checkPlannerTextSources>[0], {
    modelForDraft: async () => body.generationModel || saved?.generationModel || await resolveConfiguredModel((await loadSettings()).planner_generation_model),
    contextLevel: body.contextLevel ?? saved?.contextLevel,
    prompt: String(draft.initial_prompt ?? ''),
  });
}

export const generationErrorStatus = (error: unknown) => error instanceof PlannerTextSourceError ? 400 : 500;
