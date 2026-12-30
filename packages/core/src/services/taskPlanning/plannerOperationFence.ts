import type { Knex } from 'knex';
import { sealPlannerRuntimeEvidence, withPlannerRuntimeEvidence } from '../../agents/runtime/plannerRuntimeEvidence.js';

type PlannerOperation = 'generation' | 'refinement' | 'peer_review';
const ACTIVE = 'planner_operation';
const STOP = 'planner_stop';

function object(raw: unknown): Record<string, unknown> | undefined {
  try {
    const value = typeof raw === 'string' ? JSON.parse(raw) : raw;
    return value && typeof value === 'object' && !Array.isArray(value) ? value : undefined;
  } catch { return undefined; }
}

async function stopped(database: Knex, draftId: string, runId: unknown): Promise<boolean> {
  if (typeof runId !== 'string' || !runId) return false;
  const receipt = await database('mcp_records').where({ kind: STOP, id: runId }).first('value');
  const proof = object(receipt?.value);
  return proof?.draftId === draftId && proof?.runId === runId;
}

/** All planner entry points share this durable fence. Status changes, a
 * successful Abort request, a stale timestamp and an absent queue item do
 * not establish that the previous model run has stopped. */
export async function hasOutstandingPlannerOperation(database: Knex, draftId: string): Promise<boolean> {
  const marker = await database('mcp_records').where({ kind: ACTIVE, id: draftId }).first('value');
  if (marker && marker.value !== 'null') {
    const active = object(marker.value);
    return !active || active.draftId !== draftId || !await stopped(database, draftId, active.runId);
  }
  // Existing cancelled/active runs from before this fence was introduced
  // already carried run identities and may have a separate stop receipt.
  // Never turn those into new executions just because their row was reset.
  const draft = await database('task_drafts').where({ draft_id: draftId }).first('status', 'generation_trace', 'refinement_result');
  if (!draft) return false;
  const generation = object(draft.generation_trace), refinement = object(draft.refinement_result);
  const candidates = [
    ...(draft.status === 'generating' || generation?.abortedAt ? [generation?.runId] : []),
    ...(draft.status === 'refining' || refinement?.action === 'cancelled' ? [refinement?.runId] : []),
  ].filter((runId): runId is string => typeof runId === 'string' && runId.length > 0);
  for (const runId of candidates) if (!await stopped(database, draftId, runId)) return true;
  return false;
}

/** Within the same transaction as the caller's exact draft-state CAS. The
 * sentinel obtains the SQLite writer lock before checking the previous
 * marker; a failed claim leaves no new outstanding execution. */
export async function claimPlannerOperation(
  transaction: Knex, input: { draftId: string; runId: string; operation: PlannerOperation },
  claimDraft: () => Promise<boolean>,
): Promise<boolean> {
  const { draftId, runId, operation } = input;
  if (!runId) throw new Error('Planner operation requires a run identity');
  await transaction('mcp_records').insert({ kind: ACTIVE, id: draftId, value: 'null' }).onConflict(['kind', 'id']).ignore();
  // Lock an existing marker, too, including on SQL engines with row locks.
  await transaction('mcp_records').where({ kind: ACTIVE, id: draftId }).update({ value: transaction.ref('value') });
  if (await hasOutstandingPlannerOperation(transaction, draftId)) return false;
  if (!await claimDraft()) return false;
  await transaction('mcp_records').where({ kind: ACTIVE, id: draftId }).update({
    value: JSON.stringify({ draftId, runId, operation }),
  });
  return true;
}

/** Legacy runs can be aborted after upgrade. Preserve their identity in
 * the shared marker in the abort CAS transaction, so a later reset cannot
 * erase the only evidence that their execution might still be running. */
export async function preservePlannerRunOnAbort(
  transaction: Knex, input: { draftId: string; runId: string; operation: PlannerOperation },
): Promise<void> {
  const { draftId, runId, operation } = input;
  const previous = await transaction('mcp_records').where({ kind: ACTIVE, id: draftId }).first('value');
  const marker = object(previous?.value);
  if (marker?.draftId === draftId && marker.runId === runId) return;
  if (previous && previous.value !== 'null' && (!marker || marker.draftId !== draftId || !await stopped(transaction, draftId, marker.runId))) {
    throw new Error('Another planner run has not confirmed stop');
  }
  await transaction('mcp_records').insert({ kind: ACTIVE, id: draftId, value: JSON.stringify({ draftId, runId, operation }) })
    .onConflict(['kind', 'id']).merge(['value']);
}

/** Only the exact execution's exit records stop. Its receipt survives draft
 * edits, resets, later runs and MCP receipt replay. */
async function insertStop(database: Knex, draftId: string, runId: string): Promise<void> {
  await database('mcp_records').insert({ kind: STOP, id: runId,
    value: JSON.stringify({ draftId, runId, stoppedAt: Date.now() }) }).onConflict(['kind', 'id']).ignore();
}

export async function recordPlannerStop(database: Knex, draftId: string, runId: string): Promise<void> {
  try {
    await insertStop(database, draftId, runId);
  } catch (error) {
    // Missing evidence deliberately retains the fence; a later request must
    // not interpret a failed receipt as a stopped execution.
    console.error('[planner] Could not persist execution stop', { draftId, runId, error });
  }
}

/** The exact generation's terminal CAS may commit its run-scoped verified
 * runtime stop receipt before the final event/outer finally is interrupted.
 * An advisory reviewer or a fallback can return while its provider's stop is
 * unknown: the result/status alone is never stop proof. */
export async function recordCompletedGenerationStop(transaction: Knex, draftId: string, runId: string): Promise<void> {
  const marker = await transaction('mcp_records').where({ kind: ACTIVE, id: draftId }).first('value');
  if (!marker || marker.value === 'null') return;
  const active = object(marker.value);
  if (active?.draftId !== draftId || active.runId !== runId || active.operation !== 'generation') {
    throw new Error('Generation completion does not own the active planner operation');
  }
  const receipt = await transaction('mcp_records').where({ kind: STOP, id: runId }).first('value');
  if (receipt && !await stopped(transaction, draftId, runId)) throw new Error('Generation completion stop receipt could not be verified');
  if (!sealPlannerRuntimeEvidence(draftId, runId, true)) return;
  await insertStop(transaction, draftId, runId);
  // Neither a conflicting receipt nor a failed insert may release this
  // operation. Throwing rolls the terminal draft update back with the receipt.
  if (!await stopped(transaction, draftId, runId)) throw new Error('Generation completion stop receipt could not be verified');
}

/** The planner entry points own the entire callback and receipt. Failure
 * with no launched or only verifiably ended calls can settle; uncertainty
 * stays held even when the planner catches a provider error. */
export function withPlannerOperationCompletion<T>(database: Knex, draftId: string, runId: string, operation: () => Promise<T>): Promise<T> {
  return withPlannerRuntimeEvidence(draftId, runId, async () => {
    try { return await operation(); }
    finally {
      if (sealPlannerRuntimeEvidence(draftId, runId)) await recordPlannerStop(database, draftId, runId);
    }
  });
}
