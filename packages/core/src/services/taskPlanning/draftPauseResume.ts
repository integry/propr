async function resumeEpicQueue(draftId: string): Promise<void> {
  try {
    const { startEpicQueueHead } = await import('./epicExecutionQueue.js');
    await startEpicQueueHead(draftId);
  } catch (error) {
    logger.warn({ draftId, error: (error as Error).message }, 'Failed to resume epic queue');
  }
}

/**
 * Draft pause/resume management.
 * Allows pausing plan execution so the next task doesn't start until resumed.
 */

import { db } from '../../db/connection.js';
import logger from '../../utils/logger.js';
import {
  PLAN_PAUSE_REASON_SPEND_CEILING, PLAN_SPEND_CEILING_REACHED, parsePlanPauseDetails, planSpendCeilingMessage, readPlanSpendCeilingStatus,
  type PlanSpendCeilingDeps, type PlanSpendPauseDetails,
} from './planSpendCeiling.js';

export interface PauseResumeResult {
  success: boolean;
  paused: boolean;
  pausedAt: string | null;
  /** Why the plan is paused: `spend_ceiling`, or null for a manual pause (and when not paused). */
  pauseReason?: string | null;
  /** For a `spend_ceiling` pause, the spend and the ceiling when the plan was paused. */
  pauseDetails?: PlanSpendPauseDetails | null;
  error?: string;
  /** `PLAN_SPEND_CEILING_REACHED` when a resume is refused because spend is still at or above the ceiling. */
  code?: string;
}

/**
 * Pauses a draft's execution. When paused, the next pending issue
 * will not be automatically triggered after the current one completes.
 *
 * @param draftId - The ID of the draft to pause
 * @returns Result indicating success and current pause state
 */
export async function pauseDraft(draftId: string): Promise<PauseResumeResult> {
  if (!db) {
    logger.warn({ draftId }, 'Database not available, cannot pause draft');
    return { success: false, paused: false, pausedAt: null, error: 'Database not available' };
  }

  try {
    const draft = await db('task_drafts')
      .where({ draft_id: draftId })
      .select('status', 'paused')
      .first();

    if (!draft) {
      return { success: false, paused: false, pausedAt: null, error: 'Draft not found' };
    }

    // Only allow pausing drafts that are in an executable state
    const executableStatuses = ['executed', 'pr_created'];
    if (!executableStatuses.includes(draft.status)) {
      return {
        success: false,
        paused: draft.paused || false,
        pausedAt: null,
        error: `Cannot pause draft with status '${draft.status}'. Only executed or pr_created drafts can be paused.`
      };
    }

    if (draft.paused) {
      // Already paused
      const existingDraft = await db('task_drafts')
        .where({ draft_id: draftId })
        .select('paused_at', 'pause_reason', 'pause_details')
        .first();
      return { success: true, paused: true, pausedAt: existingDraft?.paused_at || null, ...pauseReasonOf(existingDraft) };
    }

    const pausedAt = new Date().toISOString();
    await db('task_drafts')
      .where({ draft_id: draftId })
      .update({
        paused: true,
        paused_at: pausedAt,
        // A manual pause has no recorded reason.
        pause_reason: null,
        pause_details: null,
        updated_at: db.fn.now()
      });

    logger.info({ draftId, pausedAt }, 'Draft execution paused');
    return { success: true, paused: true, pausedAt, pauseReason: null, pauseDetails: null };
  } catch (error) {
    const err = error as Error;
    logger.error({ draftId, error: err.message }, 'Failed to pause draft');
    return { success: false, paused: false, pausedAt: null, error: err.message };
  }
}

/**
 * Resumes a paused draft's execution. After resuming, the next pending
 * issue can be triggered.
 *
 * @param draftId - The ID of the draft to resume
 * @returns Result indicating success and current pause state
 */
export async function resumeDraft(draftId: string, deps: PlanSpendCeilingDeps = {}): Promise<PauseResumeResult> {
  if (!db) {
    logger.warn({ draftId }, 'Database not available, cannot resume draft');
    return { success: false, paused: true, pausedAt: null, error: 'Database not available' };
  }

  try {
    const draft = await db('task_drafts')
      .where({ draft_id: draftId })
      .select('paused', 'paused_at', 'pause_reason', 'pause_details')
      .first();

    if (!draft) {
      return { success: false, paused: false, pausedAt: null, error: 'Draft not found' };
    }

    const refusal = draft.paused ? await spendCeilingResumeRefusal(draftId, draft, deps) : null;
    if (refusal) return refusal;

    if (!draft.paused) {
      await resumeEpicQueue(draftId);
      // Already not paused
      return { success: true, paused: false, pausedAt: null };
    }

    await db('task_drafts')
      .where({ draft_id: draftId })
      .update({
        paused: false,
        paused_at: null,
        pause_reason: null,
        pause_details: null,
        updated_at: db.fn.now()
      });

    await resumeEpicQueue(draftId);
    logger.info({ draftId, previousPausedAt: draft.paused_at }, 'Draft execution resumed');
    return { success: true, paused: false, pausedAt: null };
  } catch (error) {
    const err = error as Error;
    logger.error({ draftId, error: err.message }, 'Failed to resume draft');
    return { success: false, paused: true, pausedAt: null, error: err.message };
  }
}

function pauseReasonOf(row: { pause_reason?: unknown; pause_details?: unknown } | undefined): Pick<PauseResumeResult, 'pauseReason' | 'pauseDetails'> {
  const pauseReason = typeof row?.pause_reason === 'string' ? row.pause_reason : null;
  return { pauseReason, pauseDetails: pauseReason === PLAN_PAUSE_REASON_SPEND_CEILING ? parsePlanPauseDetails(row?.pause_details) : null };
}

/**
 * A plan paused by its spend ceiling stays paused while its spend is still at or above the
 * ceiling that applies now: the caller raises or clears the ceiling first. A manual pause
 * always resumes (its next dispatch checks the ceiling again).
 */
async function spendCeilingResumeRefusal(draftId: string, draft: { paused_at?: string | null; pause_reason?: unknown; pause_details?: unknown },
  deps: PlanSpendCeilingDeps): Promise<PauseResumeResult | null> {
  if (draft.pause_reason !== PLAN_PAUSE_REASON_SPEND_CEILING) return null;
  const status = await readPlanSpendCeilingStatus(draftId, deps);
  if (!status?.reached) return null;
  return { success: false, paused: true, pausedAt: draft.paused_at || null, ...pauseReasonOf(draft),
    error: planSpendCeilingMessage(status.spentUsd, status.ceilingUsd), code: PLAN_SPEND_CEILING_REACHED };
}

/**
 * Checks if a draft is currently paused.
 *
 * @param draftId - The ID of the draft to check
 * @returns True if the draft is paused, false otherwise
 */
export async function isDraftPaused(draftId: string): Promise<boolean> {
  if (!db) {
    logger.warn({ draftId }, 'Database not available, cannot check draft pause state');
    return false;
  }

  try {
    const draft = await db('task_drafts')
      .where({ draft_id: draftId })
      .select('paused')
      .first();

    return draft?.paused || false;
  } catch (error) {
    const err = error as Error;
    logger.error({ draftId, error: err.message }, 'Failed to check draft pause state');
    return false;
  }
}

/**
 * Gets the pause state of a draft including the paused_at timestamp.
 *
 * @param draftId - The ID of the draft to check
 * @returns Object with paused state and timestamp
 */
export async function getDraftPauseState(draftId: string): Promise<{ paused: boolean; pausedAt: string | null } & Pick<PauseResumeResult, 'pauseReason' | 'pauseDetails'>> {
  if (!db) {
    return { paused: false, pausedAt: null };
  }

  try {
    const draft = await db('task_drafts')
      .where({ draft_id: draftId })
      .select('paused', 'paused_at', 'pause_reason', 'pause_details')
      .first();

    return {
      paused: Boolean(draft?.paused),
      pausedAt: draft?.paused_at || null,
      ...(draft?.paused ? pauseReasonOf(draft) : { pauseReason: null, pauseDetails: null })
    };
  } catch (error) {
    const err = error as Error;
    logger.error({ draftId, error: err.message }, 'Failed to get draft pause state');
    return { paused: false, pausedAt: null };
  }
}
