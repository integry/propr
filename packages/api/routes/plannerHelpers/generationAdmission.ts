import type { Knex } from 'knex';
import { assertDraftPublicationEditable, DraftPublicationError, parseExistingContextConfig, parseGenerationTrace } from '@propr/core';
import type { ContextRepositoryInput, GenerateRequestBody } from './types.js';
import { resolveEffectiveContextRepositories } from './repositoryAuthorization.js';
import { claimDraftOperation } from './operationGuard.js';
import { updateDraftContextConfig } from './utils.js';

interface PreparedGeneration {
  draftId: string;
  userId: string;
  repository: string;
  importing: boolean;
  verifiedRepositories: ContextRepositoryInput[];
  config: GenerateRequestBody;
  explicitBaseBranch: boolean;
  generationTrace: string;
}

/** A generation may have spent time preparing a worktree while publication won the row.
 * Do not change any stored configuration until publication evidence and the fresh
 * configuration have been checked, and the generation claim has been acquired. */
export async function claimPreparedGeneration(db: Knex, input: PreparedGeneration): Promise<boolean> {
  const { draftId, userId, repository, importing, verifiedRepositories, config, explicitBaseBranch, generationTrace } = input;
  const runId = parseGenerationTrace(generationTrace).runId;
  if (!runId) throw new Error('Planner generation requires a run identity');
  return db.transaction(async trx => {
    await assertDraftPublicationEditable(trx, draftId, userId, {});
    const current = await trx('task_drafts').where({ draft_id: draftId }).first('repository', 'context_config');
    const currentConfig = parseExistingContextConfig(current.context_config);
    const effectiveRepositories = resolveEffectiveContextRepositories(current.context_config, importing ? [] : config.contextRepositories);
    // Fresh settings must not broaden the repository scope previously verified
    // against the caller's grant, or change which preparation path was used.
    if (repository !== current.repository || (currentConfig?.mode === 'import') !== importing ||
        JSON.stringify(effectiveRepositories) !== JSON.stringify(verifiedRepositories)) {
      throw new DraftPublicationError(409, 'The plan repository configuration changed while generation was preparing. Please retry.', 'PLAN_GENERATION_CONFIGURATION_CHANGED');
    }
    if (!(await claimDraftOperation(trx, draftId, 'generating', { runId, updates: { generation_trace: generationTrace } }))) return false;
    // An inferred import default must not replace a branch saved during preparation.
    const merged = importing && !explicitBaseBranch && currentConfig?.baseBranch ? { ...config, baseBranch: undefined } : config;
    await updateDraftContextConfig(trx, draftId, current, merged);
    return true;
  });
}
