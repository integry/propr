import type { Response } from 'express';
import type { FlatRequest } from '../requestTypes.js';
import { cancelPendingPlanStart, db, gateWaitingPlanStart, getEpicExecutionQueue, readPlanWaitingState, summarizeEpicQueue, type PlanStartRequest } from '@propr/core';
import { parseProjectSlug } from '@propr/shared';
import { parseContextConfig, parseImplementationSettingsOverrides, resolveImplementationSettings } from './planIssueRouteUtils.js';
import { EpicQueueRequestError, enqueueRemainingBehindRunning } from './planIssueEpicQueue.js';
import { createImplementIssueHandler, sendImplementIssueError, type PlanIssueDeps } from './planIssueHandlers.js';
import { verifyDraftOwnership } from './plannerHelpers/auth.js';
import { restStartPreflight } from './planPreflightGate.js';
/** Reports which issues the plan's sequential execution queue still owns, so the UI can mark them queued. */
export function createGetExecutionQueueHandler(deps: PlanIssueDeps) {
  return async function getExecutionQueue(req: FlatRequest, res: Response): Promise<void> {
    try {
      const ownership = await deps.verifyOwnership(req.params.id, req.user!.id, ['user_id']);
      if (!ownership.authorized) { res.status(ownership.status!).json({ error: ownership.error }); return; }
      res.json({ queue: summarizeEpicQueue(await getEpicExecutionQueue(req.params.id)) });
    } catch (error) {
      console.error('Get execution queue error:', error);
      res.status(500).json({ error: 'Failed to fetch execution queue' });
    }
  };
}

/** The execution-queue start body the route accepts; stored as-is for a waiting start. */
type QueueStartBody = Record<string, unknown>;

/**
 * The execution-queue start itself: queues the remaining pending issues behind the running ones. The
 * route and the automatic start of a waiting plan both call it with the same body.
 */
export async function runQueueRemainingStart(params: {
  draftId: string; repository: string; contextConfig: unknown; body: QueueStartBody; actor: string;
}): Promise<Record<string, unknown>> {
  const { draftId, repository, body } = params;
  const { settings, error } = parseImplementationSettingsOverrides(body);
  if (error) throw new EpicQueueRequestError(error);
  const contextConfig = parseContextConfig(params.contextConfig);
  // An active execution is extended on its own terms; the request's toggles cannot redefine it.
  const active = await getEpicExecutionQueue(draftId);
  const { useEpic, autoMerge } = active?.status === 'active'
    ? { useEpic: active.useEpic, autoMerge: active.autoMerge }
    : resolveImplementationSettings(settings, contextConfig);
  const preflight = restStartPreflight({ draftId, repository, mode: useEpic ? 'sequential' : 'auto-merge', body });
  const result = await enqueueRemainingBehindRunning({ draftId, repository, useEpic, autoMerge, contextConfig, preflight: preflight.run });
  return preflight.finish({ ...result, queue: summarizeEpicQueue(await getEpicExecutionQueue(draftId)) }, params.actor) as Promise<Record<string, unknown>>;
}

/**
 * Runs a REST start a waiting plan stored (the implement route or the execution-queue start), on
 * behalf of the user who asked, once its prerequisites have landed. Throws when the start is refused.
 */
export async function runStoredQueueStart(draftId: string, request: PlanStartRequest): Promise<void> {
  const { route, issueNumber, ...body } = request.args as QueueStartBody & { route?: unknown; issueNumber?: unknown };
  if (route === 'implement') return runStoredImplementStart(draftId, Number(issueNumber), body, request);
  const draft = await db('task_drafts').where({ draft_id: draftId }).first('user_id', 'repository', 'context_config') as
    { user_id?: string; repository?: string; context_config?: unknown } | undefined;
  if (!draft || draft.user_id !== request.requestedBy.userId) throw Object.assign(new Error('The plan no longer belongs to the user who requested the start.'), { code: 'NOT_FOUND' });
  const repositoryParts = parseProjectSlug(String(draft.repository));
  if (!repositoryParts) throw new EpicQueueRequestError('Invalid repository format');
  await runQueueRemainingStart({ draftId, repository: `${repositoryParts.owner}/${repositoryParts.repo}`, contextConfig: draft.context_config,
    body, actor: request.requestedBy.login || request.requestedBy.userId });
}

/** Replays a stored implement-route start through the route handler itself, as the user who asked. */
async function runStoredImplementStart(draftId: string, issueNumber: number, body: QueueStartBody, request: PlanStartRequest): Promise<void> {
  const handler = createImplementIssueHandler({ verifyOwnership: (id, userId, fields) => verifyDraftOwnership(db, id, userId, fields) });
  let statusCode = 200;
  let answer: Record<string, unknown> = {};
  const res = {
    status(code: number) { statusCode = code; return res; },
    json(value: unknown) { answer = (value && typeof value === 'object' ? value : {}) as Record<string, unknown>; return res; },
  };
  const req = { params: { id: draftId, issueNumber: String(issueNumber) }, body,
    user: { id: request.requestedBy.userId, login: request.requestedBy.login ?? undefined } };
  await handler(req as unknown as FlatRequest, res as unknown as Response);
  if (statusCode >= 400) {
    throw Object.assign(new Error(typeof answer.error === 'string' ? answer.error : `The start was refused (HTTP ${statusCode}).`),
      { code: typeof answer.code === 'string' ? answer.code : 'START_FAILED' });
  }
  if (answer.status === 'waiting') throw Object.assign(new Error('A prerequisite plan has not landed.'), { code: 'PLAN_WAITING' });
}

/** Queues the remaining pending issues behind the running ones; the queue starts each as its predecessor finishes. */
export function createQueueRemainingHandler(deps: PlanIssueDeps) {
  return async function queueRemaining(req: FlatRequest, res: Response): Promise<void> {
    const draftId = req.params.id;
    try {
      const ownership = await deps.verifyOwnership(draftId, req.user!.id, ['user_id', 'repository', 'context_config']);
      if (!ownership.authorized) { res.status(ownership.status!).json({ error: ownership.error }); return; }
      const repositoryParts = parseProjectSlug(ownership.draft!.repository as string);
      if (!repositoryParts) { res.status(400).json({ error: 'Invalid repository format' }); return; }
      const body = (req.body ?? {}) as QueueStartBody;
      const { error } = parseImplementationSettingsOverrides(body);
      if (error) { res.status(400).json({ error }); return; }
      // The waiting branch: while a prerequisite plan has not landed nothing is queued; the request is stored.
      const gate = await gateWaitingPlanStart(draftId, { source: 'rest', args: body,
        requestedBy: { userId: req.user!.id, login: req.user!.login || null } });
      if (gate.waiting) {
        res.status(202).json({ status: 'waiting', waiting: true, waitingFor: gate.waitingFor, replaced: gate.replaced, requestedAt: gate.requestedAt });
        return;
      }
      const repository = `${repositoryParts.owner}/${repositoryParts.repo}`;
      res.json(await runQueueRemainingStart({ draftId, repository, contextConfig: ownership.draft!.context_config, body, actor: req.user!.login || req.user!.id }));
    } catch (error) {
      sendImplementIssueError(res, error);
    }
  };
}

/** Cancels the plan's waiting start: the stored request is removed and the plan is as it was before. */
export function createCancelPendingStartHandler(deps: PlanIssueDeps) {
  return async function cancelPendingStart(req: FlatRequest, res: Response): Promise<void> {
    try {
      const ownership = await deps.verifyOwnership(req.params.id, req.user!.id, ['user_id']);
      if (!ownership.authorized) { res.status(ownership.status!).json({ error: ownership.error }); return; }
      const cancelled = await cancelPendingPlanStart(req.params.id);
      res.json({ cancelled, waitingStart: await readPlanWaitingState(req.params.id) });
    } catch (error) {
      console.error('Cancel waiting start error:', error);
      res.status(500).json({ error: 'Failed to cancel the waiting start' });
    }
  };
}
