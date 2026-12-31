import type { Knex } from 'knex';
import { lockPlanRow } from './planStartAdmission.js';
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
  // Pre-upgrade cancellation history is not an active execution. Aborts
  // performed after upgrade preserve their exact marker transactionally.
  const draft = await database('task_drafts').where({ draft_id: draftId }).first('status', 'generation_trace', 'refinement_result');
  const metadata = draft?.status === 'generating' ? draft.generation_trace
    : draft?.status === 'refining' ? draft.refinement_result : undefined;
  const runId = object(metadata)?.runId;
  return typeof runId === 'string' && !!runId && !await stopped(database, draftId, runId);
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

/** A receipt for an exact execution survives draft
 * edits, resets, later runs and MCP receipt replay. */
async function insertStop(database: Knex, draftId: string, runId: string, confirmedBy?: string): Promise<void> {
  await database('mcp_records').insert({ kind: STOP, id: runId,
    value: JSON.stringify({ draftId, runId, stoppedAt: Date.now(), confirmedBy }) }).onConflict(['kind', 'id']).ignore();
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

const executing = new Set<string>();

/** Owner attestation is a separate action from cancellation. Require the
 * active draft claim to be closed first, and never override a local callback
 * that could still launch work. Read the marker even after a draft reset. */
export async function recoverPlannerStop(database: Knex, draftId: string, userId: string, confirmedRunId?: string) {
  return database.transaction(async trx => {
    const row = await trx('mcp_records').where({ kind: ACTIVE, id: draftId }).forUpdate().first('value');
    const active = object(row?.value);
    const draft = await lockPlanRow(trx, draftId, ['user_id', 'status']);
    if (!draft || draft.user_id !== userId || active?.draftId !== draftId) return;
    const { runId, operation } = active;
    if (typeof runId !== 'string' || !runId || typeof operation !== 'string') return;
    if (!['generation', 'peer_review', 'refinement'].includes(operation)) return;
    if (confirmedRunId === undefined) return { runId, operation, stopped: await stopped(trx, draftId, runId) };
    if (confirmedRunId !== runId || executing.has(runId) || ['generating', 'refining'].includes(String(draft.status))) return;
    await insertStop(trx, draftId, runId, userId);
    if (await stopped(trx, draftId, runId)) return { runId, operation, stopped: true };
  });
}

/** The planner entry points own the entire callback and receipt. Failure
 * with no launched or only verifiably ended calls can settle; uncertainty
 * stays held even when the planner catches a provider error. */
export function withPlannerOperationCompletion<T>(database: Knex, draftId: string, runId: string, operation: () => Promise<T>): Promise<T> {
  return withPlannerRuntimeEvidence(draftId, runId, async () => {
    executing.add(runId);
    try { return await operation(); }
    finally {
      executing.delete(runId);
      if (sealPlannerRuntimeEvidence(draftId, runId)) await recordPlannerStop(database, draftId, runId);
    }
  });
}
