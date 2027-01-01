import type { Request, Response } from 'express';
import type { Knex } from 'knex';
import { Redis } from 'ioredis';
import { buildPlannerAbortSignalKey, preservePlannerRunOnAbort, recoverPlannerStop } from '@propr/core';
import { checkDbAndAuth, sendCheckError } from './plannerHelpers/index.js';

export interface AbortRedisClient {
  del(key: string): Promise<unknown>;
  setex(key: string, seconds: number, value: string): Promise<unknown>;
  quit(): Promise<unknown>;
  disconnect(): void;
}

export type AbortRedisFactory = () => AbortRedisClient;

export interface PlannerAbortHandlerDependencies {
  clearAbortSignal: (draftId: string, runId?: string) => Promise<void>;
  setAbortSignal: (draftId: string, runId?: string) => Promise<void>;
}

function createAbortRedis(): AbortRedisClient {
  return new Redis({
    host: process.env.REDIS_HOST || 'redis',
    port: parseInt(process.env.REDIS_PORT || '6379', 10)
  });
}

async function closeAbortRedis(redis: AbortRedisClient): Promise<void> {
  try {
    await redis.quit();
  } catch (error) {
    console.error('Failed to close planner abort Redis connection gracefully:', error);
    try { redis.disconnect(); } catch (disconnectError) {
      console.error('Failed to disconnect planner abort Redis connection:', disconnectError);
    }
  }
}

async function withAbortRedis(operation: (redis: AbortRedisClient) => Promise<unknown>, factory: AbortRedisFactory): Promise<void> {
  const redis = factory();
  try {
    await operation(redis);
  } finally {
    await closeAbortRedis(redis);
  }
}

export async function clearAbortSignal(
  draftId: string,
  runIdOrFactory?: string | AbortRedisFactory,
  factory: AbortRedisFactory = createAbortRedis,
): Promise<void> {
  const runId = typeof runIdOrFactory === 'string' ? runIdOrFactory : undefined;
  const redisFactory = typeof runIdOrFactory === 'function' ? runIdOrFactory : factory;
  await withAbortRedis(redis => redis.del(buildPlannerAbortSignalKey(draftId, runId)), redisFactory);
}

export async function setAbortSignal(
  draftId: string,
  runIdOrFactory?: string | AbortRedisFactory,
  factory: AbortRedisFactory = createAbortRedis,
): Promise<void> {
  const runId = typeof runIdOrFactory === 'string' ? runIdOrFactory : undefined;
  const redisFactory = typeof runIdOrFactory === 'function' ? runIdOrFactory : factory;
  await withAbortRedis(redis => redis.setex(buildPlannerAbortSignalKey(draftId, runId), 300, '1'), redisFactory);
}

interface ConditionalAbortDraftOptions {
  db: Knex;
  draft: Record<string, unknown>;
  userId: string;
  activeStatus: 'generating' | 'refining';
  updates: Record<string, unknown>;
}

async function conditionallyAbortDraft({ db, draft, userId, activeStatus, updates }: ConditionalAbortDraftOptions): Promise<number> {
  return db.transaction(async trx => {
    const metadataColumn = activeStatus === 'generating' ? 'generation_trace' : 'refinement_result';
    let query = trx('task_drafts').where({
      draft_id: draft.draft_id,
      user_id: userId,
      status: activeStatus,
    });
    query = draft[metadataColumn] == null
      ? query.whereNull(metadataColumn)
      : query.where(metadataColumn, draft[metadataColumn]);
    query = draft.updated_at == null
      ? query.whereNull('updated_at')
      : query.where('updated_at', draft.updated_at);
    const updated = Number(await query.update(updates));
    const runId = parseActiveRunId(draft, activeStatus);
    if (updated === 1 && runId) {
      await preservePlannerRunOnAbort(trx, {
        draftId: String(draft.draft_id), runId, operation: activeStatus === 'generating' ? 'generation' : 'refinement',
      });
    }
    return updated;
  });
}

function parseActiveRunId(draft: Record<string, unknown>, activeStatus: 'generating' | 'refining'): string | undefined {
  const rawMetadata = activeStatus === 'generating' ? draft.generation_trace : draft.refinement_result;
  try {
    const metadata = typeof rawMetadata === 'string' ? JSON.parse(rawMetadata) : rawMetadata;
    const runId = (metadata as { runId?: unknown } | null)?.runId;
    return typeof runId === 'string' && runId.length > 0 ? runId : undefined;
  } catch {
    return undefined;
  }
}

async function transitionDraftOrReconcileSignal(
  options: ConditionalAbortDraftOptions,
  signals: PlannerAbortHandlerDependencies,
  runId: string | undefined,
): Promise<number> {
  const draftId = String(options.draft.draft_id);
  let draft = options.draft;

  while (true) {
    let updatedRows: number;
    try {
      updatedRows = await conditionallyAbortDraft({ ...options, draft });
    } catch (error) {
      await signals.clearAbortSignal(draftId, runId);
      throw error;
    }
    if (updatedRows === 1) return updatedRows;

    // A draft-wide marker could abort a replacement run, so it cannot survive a
    // stale snapshot. Run-scoped markers are safe to retain after completion or
    // replacement because no other run observes them.
    if (!runId) {
      await signals.clearAbortSignal(draftId);
      return 0;
    }

    let currentDraft: Record<string, unknown> | undefined;
    try {
      currentDraft = await options.db('task_drafts')
        .where({ draft_id: draftId, user_id: options.userId })
        .first();
    } catch (error) {
      await signals.clearAbortSignal(draftId, runId);
      throw error;
    }
    if (
      !currentDraft
      || currentDraft.status !== options.activeStatus
      || parseActiveRunId(currentDraft, options.activeStatus) !== runId
    ) {
      return 0;
    }
    draft = currentDraft;
  }
}

async function handleStopRecovery(db: Knex, req: Request, res: Response): Promise<void> {
  const { action, draftId, expectedRunId } = req.body;
  if (typeof draftId !== 'string' || (action !== 'inspect-stop' && action !== 'confirm-stopped')) {
    res.status(400).json({ error: 'Invalid planner recovery request' });
    return;
  }
  if (action === 'confirm-stopped' && (typeof expectedRunId !== 'string' || !expectedRunId.trim())) {
    res.status(400).json({ error: 'An exact expectedRunId is required to confirm stop' });
    return;
  }
  const result = await recoverPlannerStop(db, draftId, req.user!.id, action === 'confirm-stopped' ? expectedRunId : undefined);
  if (!result) {
    res.status(409).json({ error: 'No matching planner operation available for recovery. Abort active work first.' });
    return;
  }
  res.json(result);
}

export function createAbortGenerationHandler(db: Knex, dependencies: Partial<PlannerAbortHandlerDependencies> = {}) {
  const signals = { clearAbortSignal, setAbortSignal, ...dependencies };
  return async function abortGeneration(req: Request, res: Response): Promise<void> {
    const check = checkDbAndAuth(db, req.user?.id);
    if (!check.valid) { sendCheckError(res, check); return; }

    const { draftId } = req.body ?? {};
    if (!draftId) { res.status(400).json({ error: 'draftId is required' }); return; }

    try {
      if (req.body.action !== undefined) return await handleStopRecovery(db, req, res);
      const draft = await db('task_drafts').where({ draft_id: draftId, user_id: req.user!.id }).first();
      if (!draft) { res.status(404).json({ error: 'Draft not found' }); return; }
      if (draft.status !== 'generating') {
        res.status(400).json({ error: 'Can only abort drafts that are currently generating' });
        return;
      }

      const runId = parseActiveRunId(draft, 'generating');
      if (req.body.expectedRunId !== undefined && req.body.expectedRunId !== runId) {
        res.status(409).json({ error: 'Planner run changed before cancellation. Current run was preserved.' });
        return;
      }
      await signals.setAbortSignal(draftId, runId);
      const updatedRows = await transitionDraftOrReconcileSignal({
        db,
        draft,
        userId: req.user!.id,
        activeStatus: 'generating',
        updates: {
          status: 'draft',
          generation_trace: JSON.stringify({
            runId,
            steps: [],
            error: 'Generation aborted by user',
            abortedAt: new Date().toISOString()
          }),
          updated_at: db.fn.now()
        }
      }, signals, runId);
      if (updatedRows !== 1) {
        res.status(409).json({ error: 'Draft state changed before generation could be aborted. Current state was preserved.' });
        return;
      }

      console.log(`[abort] Plan generation aborted for draft ${draftId}`);
      res.json({ success: true, message: 'Generation aborted' });
    } catch (error) {
      console.error('Abort generation error:', error);
      res.status(500).json({ error: 'Failed to abort generation' });
    }
  };
}

export function createAbortRefinementHandler(db: Knex, dependencies: Partial<PlannerAbortHandlerDependencies> = {}) {
  const signals = { clearAbortSignal, setAbortSignal, ...dependencies };
  return async function abortRefinement(req: Request, res: Response): Promise<void> {
    const check = checkDbAndAuth(db, req.user?.id);
    if (!check.valid) { sendCheckError(res, check); return; }

    const { draftId } = req.body ?? {};
    if (!draftId) { res.status(400).json({ error: 'draftId is required' }); return; }

    try {
      const draft = await db('task_drafts').where({ draft_id: draftId, user_id: req.user!.id }).first();
      if (!draft) { res.status(404).json({ error: 'Draft not found' }); return; }
      if (draft.status !== 'refining') {
        res.status(400).json({ error: 'Can only abort drafts that are currently refining' });
        return;
      }

      const runId = parseActiveRunId(draft, 'refining');
      if (req.body.expectedRunId !== undefined && req.body.expectedRunId !== runId) {
        res.status(409).json({ error: 'Planner run changed before cancellation. Current run was preserved.' });
        return;
      }
      await signals.setAbortSignal(draftId, runId);
      const updatedRows = await transitionDraftOrReconcileSignal({
        db,
        draft,
        userId: req.user!.id,
        activeStatus: 'refining',
        updates: {
          status: 'review',
          refinement_result: JSON.stringify({
            runId,
            action: 'cancelled',
            summary: 'Refinement cancelled by user',
            timestamp: new Date().toISOString()
          }),
          updated_at: db.fn.now()
        }
      }, signals, runId);
      if (updatedRows !== 1) {
        res.status(409).json({ error: 'Draft state changed before refinement could be aborted. Current state was preserved.' });
        return;
      }

      console.log(`[abort] Plan refinement aborted for draft ${draftId}`);
      res.json({ success: true, message: 'Refinement aborted' });
    } catch (error) {
      console.error('Abort refinement error:', error);
      res.status(500).json({ error: 'Failed to abort refinement' });
    }
  };
}
