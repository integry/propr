import type { Response } from 'express';
import type { Knex } from 'knex';
import { assertDraftPublicationEditable, DraftPublicationError } from '@propr/core';
import type { FlatRequest } from '../requestTypes.js';
import { validateUUID } from './validation.js';
import { checkDbAndAuth, sendCheckError, verifyDraftOwnership } from './plannerHelpers/index.js';
import { parseDraftJsonFields } from './plannerDraftHelpers.js';

/** Back to Setup discards only an unpublished Review plan, not unresolved publication evidence. */
export function createResetDraftToSetupHandler(db: Knex) {
  return async function resetDraftToSetup(req: FlatRequest, res: Response): Promise<void> {
    const check = checkDbAndAuth(db, req.user?.id);
    if (!check.valid) { sendCheckError(res, check); return; }
    const idValidation = validateUUID(req.params.id, 'Draft ID');
    if (!idValidation.valid) { res.status(400).json({ error: idValidation.error }); return; }
    const draftId = req.params.id;
    const userId = req.user!.id;
    const wrongStatus = () => new DraftPublicationError(400, 'Can only reset drafts that are in review status');
    try {
      const updated = await db.transaction(async trx => {
        const ownership = await verifyDraftOwnership(trx, draftId, userId, ['status']);
        if (!ownership.authorized) throw new DraftPublicationError(ownership.status!, ownership.error!);
        if (ownership.draft!.status !== 'review') throw wrongStatus();
        // This takes the same row lock as finalize/edit, so no publication can be
        // admitted between the evidence check and the reset. Keep the status CAS
        // for changes between the initial ownership read and that lock.
        await assertDraftPublicationEditable(trx, draftId, userId, {});
        const count = await trx('task_drafts').where({ draft_id: draftId, status: 'review' }).update({
          status: 'draft', plan_json: null, chat_history: null, updated_at: trx.fn.now(),
        });
        if (!count) throw wrongStatus();
        return trx('task_drafts').where({ draft_id: draftId }).first();
      });
      const parsedDraft = parseDraftJsonFields(updated) as Record<string, unknown> & { task_title?: string };
      parsedDraft.task_title = updated.name;
      res.json(parsedDraft);
    } catch (error) {
      if (error instanceof DraftPublicationError) {
        res.status(error.status).json({ error: error.message, ...(error.code ? { code: error.code } : {}) }); return;
      }
      console.error('Reset draft to setup error:', error);
      res.status(500).json({ error: 'Failed to reset draft' });
    }
  };
}
