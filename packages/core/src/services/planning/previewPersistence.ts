import type { Knex } from 'knex';
import { assertDraftPublicationEditable, DraftPublicationError } from '../taskExecutionPublication.js';
import type { TaskDraft } from './planningTypes.js';

type PreviewDraft = TaskDraft & { user_id: string; status: string | null };

/** Read the latest editable preview context under the same plan lock as publication.
 * Call within a transaction, and never write from a pre-preparation snapshot. */
export async function lockEditableContextPreviewDraft(trx: Knex, draftId: string, userId: string): Promise<{
  draft: PreviewDraft; config: Record<string, unknown>;
}> {
  await assertDraftPublicationEditable(trx, draftId, userId, {});
  const draft = await trx<PreviewDraft>('task_drafts').where({ draft_id: draftId }).first();
  if (!draft) throw new DraftPublicationError(404, 'Draft not found');
  if (draft.status && ['generating', 'refining', 'executing'].includes(draft.status)) {
    throw new DraftPublicationError(409, 'Another operation is already running for this draft');
  }
  let parsed: unknown;
  try { parsed = typeof draft.context_config === 'string' ? JSON.parse(draft.context_config) : draft.context_config; }
  catch { throw new DraftPublicationError(409, 'The saved preview configuration is unreadable. Please refresh the plan.'); }
  if (parsed != null && (typeof parsed !== 'object' || Array.isArray(parsed))) {
    throw new DraftPublicationError(409, 'The saved preview configuration is unreadable. Please refresh the plan.');
  }
  return { draft, config: (parsed ?? {}) as Record<string, unknown> };
}
