import type { Response } from 'express';
import type { FlatRequest } from '../requestTypes.js';
import {
  cancelPendingPlanStart, db, gateWaitingPlanStart, getEpicExecutionQueue, getPlanIssuesByDraft, isInProgressStatus, PlanIssueStatus,
  readPlanWaitingState, summarizeEpicQueue, unlandedPlanPrerequisites, type PlanStartRequest,
} from '@propr/core';
import { parseProjectSlug } from '@propr/shared';
import { parseContextConfig, parseImplementationSettingsOverrides, resolveImplementationSettings } from './planIssueRouteUtils.js';
import { EpicQueueRequestError, enqueueRemainingBehindRunning } from './planIssueEpicQueue.js';
import { createImplementIssueHandler, sendImplementIssueError, type PlanIssueDeps } from './planIssueHandlers.js';
import { verifyDraftOwnership } from './plannerHelpers/auth.js';
import { restStartPreflight } from './planPreflightGate.js';
import { restStartRequester } from './planWaitingStartGate.js';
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

/** The epic and auto-merge settings an execution-queue start runs with: an active execution keeps its own. */
async function queueStartSettings(draftId: string, body: QueueStartBody, contextConfig: Record<string, unknown> | null): Promise<{ useEpic: boolean; autoMerge: boolean }> {
  const { settings, error } = parseImplementationSettingsOverrides(body);
  if (error) throw new EpicQueueRequestError(error);
  // An active execution is extended on its own terms; the request's toggles cannot redefine it.
  const active = await getEpicExecutionQueue(draftId);
  const resolved = active?.status === 'active' ? { useEpic: active.useEpic, autoMerge: active.autoMerge } : resolveImplementationSettings(settings, contextConfig);
  return { useEpic: Boolean(resolved.useEpic), autoMerge: Boolean(resolved.autoMerge) };
}

/**
 * What a deferred execution-queue start needs whatever the plan's state when it runs, checked before it is
 * stored: it chains (epic or auto-merge), and the plan has pending issues to run.
 */
async function assertDeferredQueueStartable(draftId: string, body: QueueStartBody, contextConfig: Record<string, unknown> | null): Promise<void> {
  const { useEpic, autoMerge } = await queueStartSettings(draftId, body, contextConfig);
  if (!useEpic && !autoMerge) throw new EpicQueueRequestError('Individual tasks only chain automatically when auto-merge is enabled.');
  const issues = await getPlanIssuesByDraft(draftId);
  if (!issues.some(issue => issue.status === PlanIssueStatus.PENDING)) throw new EpicQueueRequestError('There are no pending issues to queue.');
}

/**
 * The execution-queue start itself: queues the remaining pending issues behind the running ones. The
 * route and the automatic start of a waiting plan both call it with the same body.
 */
export async function runQueueRemainingStart(params: {
  draftId: string; repository: string; contextConfig: unknown; body: QueueStartBody; actor: string;
}): Promise<Record<string, unknown>> {
  const { draftId, repository, body } = params;
  const contextConfig = parseContextConfig(params.contextConfig);
  const { useEpic, autoMerge } = await queueStartSettings(draftId, body, contextConfig);
  const preflight = restStartPreflight({ draftId, repository, mode: useEpic ? 'sequential' : 'auto-merge', body });
  // A stored deferred start carries the epic's saved advancement policy; absent keeps the default (any terminal outcome).
  const advanceOn = body.epicAdvanceOn === 'merged' || body.epicAdvanceOn === 'terminal' ? body.epicAdvanceOn : undefined;
  const result = await enqueueRemainingBehindRunning({ draftId, repository, useEpic, autoMerge, contextConfig, preflight: preflight.run, advanceOn });
  return preflight.finish({ ...result, queue: summarizeEpicQueue(await getEpicExecutionQueue(draftId)) }, params.actor) as Promise<Record<string, unknown>>;
}

/**
 * The first pending issue a deferred execution-queue start begins with, when nothing runs to queue behind (no
 * active execution and no issue in flight), or null when it queues behind what runs.
 */
async function initialQueueStartHead(draftId: string): Promise<number | null> {
  if ((await getEpicExecutionQueue(draftId))?.status === 'active') return null;
  const issues = await getPlanIssuesByDraft(draftId);
  if (issues.some(issue => isInProgressStatus(issue.status))) return null;
  const pending = issues.filter(issue => issue.status === PlanIssueStatus.PENDING).sort((left, right) => left.id - right.id);
  if (!pending.length) throw new EpicQueueRequestError('There are no pending issues to queue.');
  return pending[0].issue_number;
}

/**
 * Runs a REST start a waiting plan stored (the implement route or the execution-queue start), on
 * behalf of the user who asked, once its prerequisites have landed. Throws when the start is refused.
 *
 * The requester's access is checked as it is now first. A stored execution-queue start on a plan where
 * nothing runs (its usual state while it waited) is an initial start: the first pending issue is
 * implemented through the implement route with the stored settings, which queues the remaining ones
 * behind it (an epic, or an auto-merge chain), exactly as starting the plan from the UI does.
 */
export async function runStoredQueueStart(draftId: string, request: PlanStartRequest): Promise<void> {
  // Loaded when a stored start runs: the instance access check reads the allow-list and the member table.
  const { authorizeStoredRestStart } = await import('./planStoredStartAuth.js');
  await authorizeStoredRestStart(request);
  const { route, issueNumber, ...body } = request.args as QueueStartBody & { route?: unknown; issueNumber?: unknown };
  if (route === 'implement') return runStoredImplementStart(draftId, Number(issueNumber), body, request);
  const draft = await db('task_drafts').where({ draft_id: draftId }).first('user_id', 'repository', 'context_config') as
    { user_id?: string; repository?: string; context_config?: unknown } | undefined;
  if (!draft || draft.user_id !== request.requestedBy.userId) throw Object.assign(new Error('The plan no longer belongs to the user who requested the start.'), { code: 'NOT_FOUND' });
  const repositoryParts = parseProjectSlug(String(draft.repository));
  if (!repositoryParts) throw new EpicQueueRequestError('Invalid repository format');
  const head = await initialQueueStartHead(draftId);
  if (head !== null) {
    const { useEpic, autoMerge } = await queueStartSettings(draftId, body, parseContextConfig(draft.context_config));
    if (!useEpic && !autoMerge) throw new EpicQueueRequestError('Individual tasks only chain automatically when auto-merge is enabled.');
    return runStoredImplementStart(draftId, head, body, request);
  }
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
      // The waiting branch: while a prerequisite plan has not landed nothing is queued; the request is stored,
      // once what its start will need is checked (it chains, and there are pending issues).
      if ((await unlandedPlanPrerequisites(draftId)).length) await assertDeferredQueueStartable(draftId, body, parseContextConfig(ownership.draft!.context_config));
      const gate = await gateWaitingPlanStart(draftId, { source: 'rest', args: body, requestedBy: restStartRequester(req) });
      if (gate.waiting) {
        res.status(202).json({ status: 'waiting', waiting: true, waitingFor: gate.waitingFor, replaced: gate.replaced, requestedAt: gate.requestedAt });
        return;
      }
      const repository = `${repositoryParts.owner}/${repositoryParts.repo}`;
      // A refused start gives its admission up, so the plan's prerequisites can change again.
      res.json(await runQueueRemainingStart({ draftId, repository, contextConfig: ownership.draft!.context_config, body, actor: req.user!.login || req.user!.id })
        .catch(async error => { await gate.release?.(); throw error; }));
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
