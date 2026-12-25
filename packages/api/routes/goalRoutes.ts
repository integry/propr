import { goalPreviewSource, previewMediaReader } from '../services/previewMediaProjection.js';
/* eslint-disable max-lines -- goal creation and lifecycle controls share one owner-scoped HTTP boundary */
import { createHash, randomUUID } from 'node:crypto';
import type { Request, Response } from 'express';
import { inlineAttachmentDisposition } from './attachmentDisposition.js';
import type { Knex } from 'knex';
import type { Queue } from 'bullmq';
import {
  AgentRegistry,
  getEventPublisher,
  GOAL_CONTINUE_INPUT,
  buildGoalContinuationMessage,
  DEFAULT_GOAL_CHECKPOINT_INTERVAL_MINUTES,
  buildNativeGoalCommand,
  buildNativeGoalContext,
  hasNativeGoalControl,
  nativeGoalObjectiveMaxLength,
  nativeGoalPromptValidationError,
  generateGoalTitle,
  getAuthenticatedOctokit,
  goalActivityState,
  publishGoalActivity,
  publishGoalTransition,
  goalTitleFallback,
  goalJobId,
  loadRepositoryVisualPreviewSettings,
  logger,
  parsePublishedVisualPreviews,
  removeAntigravityGoalStore,
  removeCodexGoalStore,
  removePiGoalSessions,
  runsRemoteGoalSteps,
  type GoalCapability,
  type GoalJobData,
  type GoalLaunchStrategy,
  type Agent,
  type MulterFile,
} from '@propr/core';
import type { RedisClientType } from 'redis';
import {
  agentSupportsSavedModel,
  GOAL_CREATION_CONTRACT,
  GOAL_OBJECTIVE_MAX_LENGTH,
  GOAL_WAIT_CONDITIONS,
  GOAL_WAIT_MAX_TIMEOUT_SECONDS,
  isGoalWaitCondition,
  normalizeGoalWaitTimeoutSeconds,
  validateGoalCreationOptions,
  sqliteTimestampMs,
} from '@propr/shared';
import { timeApiStage } from '../apiPerformanceTiming.js';
import { ALL_REPOSITORIES, repositoryScopeOrRespond, resolveRepositoryScope, type RepositoryScopeResolver } from '../repositoryScope.js';
import { stopTaskExecution, type StopTaskExecutionResult } from './dockerRoutes.js';
import { rememberCreator } from '../services/creatorProjection.js';
import { loadGoalCreators, serializeGoal, type GoalProjectionRow as GoalRow } from '../services/goalProjection.js';
import {
  GOAL_LIST_STATES,
  applyGoalLifecycleFilter,
  inspectGoalDetail,
  isGoalListState,
  type GoalListState,
} from '../services/goalReadProjection.js';
import { goalInputPage } from '../mcp/goalTaskDetail.js';
import { GoalWaitError, waitForGoal } from '../services/goalWait.js';
import { goalAttentionSummary, listGoalsNeedingAttention } from '../services/goalAttention.js';
import { demoGoalRepositories, type DemoRepositoryLoader } from '../services/demoGoalScope.js';
import { whereRepositoryMatches } from './repositoryPredicate.js';
import {
  appendGoalAttachments,
  deleteGoalAttachmentDirectory,
  deleteGoalAttachments,
  getGoalAttachmentContent,
  goalUploadIdentity,
  parseGoalAttachments,
  processGoalUploads,
  removeTemporaryGoalUploads,
  type GoalAttachment,
} from '../services/goalAttachmentService.js';

interface GoalRoutesDeps {
  db: Knex;
  /** The demo viewer's repository whitelist; defaults to the demo's configured repositories. */
  loadDemoRepositories?: DemoRepositoryLoader;
  previewReader?: typeof previewMediaReader;
  taskQueue: Queue;
  redisClient: RedisClientType;
  getCapabilities?: (options?: { force?: boolean }) => Promise<GoalCapability[]>;
  generateTitle?: typeof generateGoalTitle;
  stopExecution?: (taskId: string, options: Parameters<typeof stopTaskExecution>[1]) => Promise<StopTaskExecutionResult>;
  processAttachments?: typeof processGoalUploads;
  uploadIdentity?: typeof goalUploadIdentity;
  removeTemporaryUploads?: typeof removeTemporaryGoalUploads;
  loadVisualPreviewSettings?: typeof loadRepositoryVisualPreviewSettings;
  getOctokit?: typeof getAuthenticatedOctokit;
  waitForGoal?: typeof waitForGoal;
  /** Resolves the list's `repository` filter to a configured, visible repository. */
  repositoryScope?: RepositoryScopeResolver;
}

const cannedInputs = {
  done: "What's done?",
  left: "What's left?",
} as const;

function currentOwnerId(req: Request): string | null {
  return req.user?.id ? String(req.user.id) : null;
}

function requestIdempotencyKey(req: Request): string | null {
  const value = req.get('Idempotency-Key');
  return value && value.length <= 255 ? value : null;
}

function requiredIdempotencyKey(req: Request, res: Response): string | null {
  const key = requestIdempotencyKey(req);
  if (!key) res.status(400).json({ error: 'A valid Idempotency-Key header is required' });
  return key;
}

function mutationHash(operation: string, payload: Record<string, unknown>): string {
  return createHash('sha256').update(`${operation}\n${JSON.stringify(payload)}`).digest('hex');
}

class IdempotencyConflictError extends Error {}

interface GoalMutationReceipt {
  state?: string;
  delivered_generation?: number | null;
  delivered_claim?: string | null;
}

async function resolveGoalTitle(
  generateTitle: typeof generateGoalTitle,
  options: Parameters<typeof generateGoalTitle>[0],
): Promise<string> {
  try {
    return await generateTitle(options);
  } catch (error) {
    logger.warn({ goalId: options.correlationId, error: (error as Error).message }, 'Failed to generate goal title; using bounded objective fallback');
    return goalTitleFallback(options.objective);
  }
}

// eslint-disable-next-line max-params -- the mutation identity tuple is deliberately explicit at this persistence boundary
async function existingMutation(
  db: Knex,
  row: GoalRow,
  key: string,
  operation: string,
  payloadHash: string,
): Promise<GoalMutationReceipt | null> {
  const createUse = await db('goals').where({ owner_id: row.owner_id, create_idempotency_key: key }).first('goal_id');
  if (createUse) {
    throw new IdempotencyConflictError('Idempotency-Key was already used for a different goal, operation, or payload');
  }
  const existing = await db('goal_inputs').where({ owner_id: row.owner_id, idempotency_key: key }).first();
  if (!existing) {
    const checkpoint = await db('goal_checkpoints').where({ owner_id: row.owner_id, idempotency_key: key }).first();
    if (!checkpoint) return null;
    if (checkpoint.goal_id !== row.goal_id || checkpoint.operation !== operation || checkpoint.payload_hash !== payloadHash) {
      throw new IdempotencyConflictError('Idempotency-Key was already used for a different goal, operation, or payload');
    }
    return checkpoint;
  }
  if (existing.goal_id !== row.goal_id || existing.operation !== operation || existing.payload_hash !== payloadHash) {
    throw new IdempotencyConflictError('Idempotency-Key was already used for a different goal, operation, or payload');
  }
  return existing;
}

class GoalControlStateConflict extends Error {}

interface ControlMutationRequest {
  row: GoalRow;
  key: string;
  operation: string;
  payloadHash: string;
  /** Only non-native resume needs an ordinary pending provider input. */
  resumeMessage?: string;
}

type ControlMutationDecision = 'apply' | 'replay';

/** Reserve the owner-scoped key and update goal state in one short transaction.
 * The unique insert is the first SQL operation, so concurrent SQLite writers
 * serialize before checking the existing receipt or touching the goal. The
 * caller performs provider interrupts, queueing and publication only after
 * this commits. A refused state transition rolls back any new receipt. */
async function applyControlMutation(
  db: Knex,
  res: Response,
  { row, key, operation, payloadHash, resumeMessage }: ControlMutationRequest,
  apply: (trx: Knex.Transaction, current: GoalRow, inserted: boolean) => Promise<ControlMutationDecision>,
): Promise<{ row: GoalRow; replay: boolean; receipt: GoalMutationReceipt } | null> {
  try {
    return await db.transaction(async trx => {
      const inputId = randomUUID();
      const pending = resumeMessage !== undefined;
      const rows = await trx('goal_inputs').insert({
        input_id: inputId, goal_id: row.goal_id, owner_id: row.owner_id,
        idempotency_key: key, operation, payload_hash: payloadHash,
        kind: pending ? 'resume' : 'control', message: resumeMessage ?? '',
        state: pending ? 'pending' : 'delivered', created_at: trx.fn.now(),
        ...(!pending ? { delivered_at: trx.fn.now() } : {}),
        // An API-delivered model request can finish a confirmed boundary on
        // retry, but only on the exact run for which it committed the change.
        ...(operation === 'goal.model' ? { delivered_generation: row.run_generation, delivered_claim: row.run_claim } : {}),
      }).onConflict(['owner_id', 'idempotency_key']).ignore().returning('input_id');
      const inserted = rows.length === 1;
      // A checkpoint is a separate table, so its collision would otherwise be
      // hidden by the freshly inserted input. Existing creation keys are
      // checked by existingMutation as well as the exact input identity.
      if (await trx('goal_checkpoints').where({ owner_id: row.owner_id, idempotency_key: key }).first('checkpoint_id')) {
        throw new IdempotencyConflictError('Idempotency-Key was already used for a different goal, operation, or payload');
      }
      const receipt = await existingMutation(trx, row, key, operation, payloadHash);
      if (!receipt) throw new Error('Goal control receipt missing');
      const current = await trx<GoalRow>('goals').where({ goal_id: row.goal_id, owner_id: row.owner_id }).first();
      if (!current) throw new GoalControlStateConflict('Goal state changed before the request could be claimed');
      const replay = await apply(trx, current, inserted) === 'replay';
      // Preserve the existing no-op cancellation response for an already
      // terminal cancelled goal: it did not consume a new idempotency key.
      if (replay && inserted) await trx('goal_inputs').where({ input_id: inputId }).delete();
      return { row: current, replay, receipt };
    });
  } catch (error) {
    if (error instanceof IdempotencyConflictError || error instanceof GoalControlStateConflict) {
      res.status(409).json({ error: error.message });
      return null;
    }
    throw error;
  }
}

function assertControlRun(row: GoalRow, current: GoalRow, message: string): void {
  if (current.run_generation !== row.run_generation || current.run_claim !== row.run_claim) {
    throw new GoalControlStateConflict(message);
  }
}

async function findOwnedGoal(db: Knex, req: Request, res: Response): Promise<GoalRow | null> {
  const ownerId = currentOwnerId(req);
  if (!ownerId) {
    res.status(401).json({ error: 'Authentication required' });
    return null;
  }
  const goalId = Array.isArray(req.params.goalId) ? req.params.goalId[0] : req.params.goalId;
  const row = await db('goals').where({ goal_id: goalId, owner_id: ownerId }).first() as GoalRow | undefined;
  if (!row) res.status(404).json({ error: 'Goal not found' });
  return row ?? null;
}

function buildCreateIdentity(
  body: Record<string, unknown>,
  attachmentIdentity: readonly Record<string, unknown>[] = [],
): { operation: string; payloadHash: string } {
  const operation = body.draft === true ? 'goal.createDraft' : 'goal.create';
  const payloadHash = mutationHash(operation, {
    repository: body.repository, objective: body.objective, launchStrategy: body.launchStrategy,
    agentId: body.agentId, model: body.model, baseBranch: body.baseBranch ?? null,
    maxParallelTasks: body.maxParallelTasks ?? null, ultrafix: body.ultrafix === true,
    checkpointIntervalMinutes: body.launchStrategy === 'direct'
      ? body.checkpointIntervalMinutes ?? DEFAULT_GOAL_CHECKPOINT_INTERVAL_MINUTES
      : null,
    ...(attachmentIdentity.length > 0 ? { attachments: attachmentIdentity } : {}),
  });
  return { operation, payloadHash };
}

async function findExistingGoalCreation(options: {
  db: Knex;
  ownerId: string;
  key: string;
  operation: string;
  payloadHash: string;
}): Promise<GoalRow | null> {
  const { db, ownerId, key, operation, payloadHash } = options;
  const inputUse = await db('goal_inputs').where({ owner_id: ownerId, idempotency_key: key }).first('input_id');
  const checkpointUse = await db('goal_checkpoints').where({ owner_id: ownerId, idempotency_key: key }).first('checkpoint_id');
  if (inputUse || checkpointUse) {
    throw new IdempotencyConflictError('Idempotency-Key was already used for a different operation or payload');
  }
  const existing = await db<GoalRow>('goals').where({
    owner_id: ownerId,
    create_idempotency_key: key,
  }).first();
  if (existing
    && (existing.create_idempotency_operation !== operation || existing.create_payload_hash !== payloadHash)) {
    throw new IdempotencyConflictError('Idempotency-Key was already used for a different operation or payload');
  }
  return existing ?? null;
}

function queryValue(query: Record<string, unknown>, name: string): string | undefined {
  const value = query[name];
  if (Array.isArray(value)) return typeof value[0] === 'string' ? value[0] : undefined;
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function parsePage(
  query: Record<string, unknown>,
  bounds: { defaultLimit: number; maxLimit: number },
): { offset: number; limit: number } | { error: string } {
  const rawOffset = queryValue(query, 'offset');
  const rawLimit = queryValue(query, 'limit');
  const offset = rawOffset === undefined ? 0 : Number(rawOffset);
  const limit = rawLimit === undefined ? bounds.defaultLimit : Number(rawLimit);
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > 100_000) return { error: 'offset must be an integer from 0 to 100000' };
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > bounds.maxLimit) return { error: `limit must be an integer from 1 to ${bounds.maxLimit}` };
  return { offset, limit };
}

/** A goal list read without a limit is one page of this size; `nextOffset` continues it. */
export const GOAL_LIST_DEFAULT_LIMIT = 50;
export const GOAL_LIST_MAX_LIMIT = 200;
const GOAL_LIST_REPOSITORY_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

function parseGoalListQuery(query: Record<string, unknown>): {
  repository?: string; state?: GoalListState; offset: number; limit: number;
} | { error: string } {
  const repository = queryValue(query, 'repository');
  if (repository !== undefined && !GOAL_LIST_REPOSITORY_PATTERN.test(repository)) return { error: 'repository must be in owner/repo format' };
  const state = queryValue(query, 'state');
  if (state !== undefined && !isGoalListState(state)) return { error: `state must be one of ${GOAL_LIST_STATES.join(', ')}` };
  const page = parsePage(query, { defaultLimit: GOAL_LIST_DEFAULT_LIMIT, maxLimit: GOAL_LIST_MAX_LIMIT });
  if ('error' in page) return page;
  return { repository, state: state === 'all' ? undefined : state, ...page };
}

type AgentSelection = { agent: Agent } | { error: string; status: number };

async function resolveCreationAgent(
  body: Record<string, unknown>,
  getCapabilities: () => Promise<GoalCapability[]>,
  initialPrompt: string | null,
): Promise<AgentSelection> {
  const registry = AgentRegistry.getInstance();
  await registry.ensureInitialized();
  const agent = registry.getAgentById(body.agentId as string) || registry.getAgentByAlias(body.agentId as string);
  if (!agent) return { error: 'Selected agent was not found', status: 400 };
  const promptError = initialPrompt === null ? null : nativeGoalPromptValidationError(agent.config.type, initialPrompt);
  if (promptError) return { error: promptError, status: 400 };
  if (!agentSupportsSavedModel(agent.config, body.model as string) && agent.config.defaultModel !== body.model) {
    return { error: 'Selected model is not supported by this agent', status: 400 };
  }
  if (initialPrompt === null) return { agent };
  const capability = (await getCapabilities()).find(item => item.agentId === agent.config.id);
  if (!capability?.goalCapable) {
    return { error: capability?.reason || 'Selected agent does not support the required goal/session contract', status: 409 };
  }
  return { agent };
}

/**
 * Whether a goal's claimed step is a whole-session step that can be stopped
 * now and resumed in the same provider session.
 *
 * - Docker: only once the session ID is saved. Pi saves it as soon as it has
 *   written the prompt, early in the first step; until then the worker itself
 *   stops the step when the identity becomes durable (see processGoalJob).
 * - Sprites and Fly Machines: always. The step's session ID is assigned before
 *   it starts and is saved only from the state the run returns, so during the
 *   first step no session ID is saved yet and the stop must not wait for one.
 *   The interrupted step returns its session, which is saved and resumed; one
 *   that returns no usable session fails the goal instead of starting over.
 */
async function canStopClaimedStep(row: GoalRow): Promise<boolean> {
  if (hasNativeGoalControl(row.agent_type) || !row.claimed_at) return false;
  if (row.session_id) return true;
  const registry = AgentRegistry.getInstance();
  await registry.ensureInitialized();
  const agent = registry.getAgentById(row.agent_id) ?? registry.getAgentByAlias(row.agent_alias);
  return runsRemoteGoalSteps(agent?.config ?? { type: row.agent_type as never });
}

export function createGoalRoutes(deps: GoalRoutesDeps) {
  const getCapabilities = deps.getCapabilities ?? (async (options?: { force?: boolean }) => {
    const registry = AgentRegistry.getInstance();
    await registry.ensureInitialized();
    return registry.getGoalCapabilities(options);
  });
  const stop = deps.stopExecution ?? stopTaskExecution;
  const storeAttachments = deps.processAttachments ?? processGoalUploads;
  const identifyUploads = deps.uploadIdentity ?? goalUploadIdentity;
  const cleanupTemporaryUploads = deps.removeTemporaryUploads ?? removeTemporaryGoalUploads;
  const loadVisualPreviewSettings = deps.loadVisualPreviewSettings ?? loadRepositoryVisualPreviewSettings;
  const getOctokit = deps.getOctokit ?? getAuthenticatedOctokit;

  /**
   * Answer a control request with the goal it produced, announcing the
   * transition first.
   *
   * Published from the handler that persisted the change rather than from a
   * sweep. Lifecycle transitions carry their normalized state; other control
   * changes invalidate the projection so inputs and model changes appear too.
   * Idempotent requests return before this helper. A Redis outage degrades to
   * the polling clients already fall back on instead of failing the mutation
   * that has already committed.
   */
  const respondWithGoalTransition = async (
    res: Response,
    previous: GoalRow | undefined,
    updated: GoalRow,
  ): Promise<void> => {
    if (previous && goalActivityState(previous) === goalActivityState(updated)) {
      // Input and model changes still refresh the projection without announcing
      // a lifecycle transition that did not happen.
      await getEventPublisher().publishGoalUpdate({ goalId: updated.goal_id, repository: updated.repository });
    } else {
      await publishGoalTransition({ previous, next: updated });
    }
    res.json({ goal: await serializeGoal(deps.db, deps.redisClient, updated) });
  };

  const uploadedFiles = (req: Request): MulterFile[] => Array.isArray(req.files)
    ? req.files as MulterFile[]
    : [];

  const requestBody = (req: Request): Record<string, unknown> => {
    if (typeof req.body?.payload !== 'string') return (req.body ?? {}) as Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(req.body.payload);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
    } catch { /* handled below */ }
    throw new Error('payload must be valid JSON');
  };

  /** Protect existing task/log surfaces when their authoritative task belongs to a goal. */
  const requireGoalTaskOwnership = async (req: Request, res: Response, next: () => void) => {
    const taskId = Array.isArray(req.params.taskId) ? req.params.taskId[0] : req.params.taskId;
    const sessionId = Array.isArray(req.params.sessionId) ? req.params.sessionId[0] : req.params.sessionId;
    const correlationId = Array.isArray(req.params.correlationId) ? req.params.correlationId[0] : req.params.correlationId;
    let goal: Pick<GoalRow, 'goal_id' | 'owner_id' | 'repository'> | undefined;
    if (taskId) {
      goal = await deps.db('goals').select('goal_id', 'owner_id', 'repository').where({ current_task_id: taskId }).first() as Pick<GoalRow, 'goal_id' | 'owner_id' | 'repository'> | undefined;
    } else if (sessionId) {
      goal = await deps.db('goals')
        .select('goal_id', 'owner_id', 'repository')
        .where({ session_id: sessionId })
        .orWhere({ conversation_id: sessionId })
        .first() as Pick<GoalRow, 'goal_id' | 'owner_id' | 'repository'> | undefined;
    } else if (correlationId) {
      goal = await deps.db('goals').select('goal_id', 'owner_id', 'repository').where({ goal_id: correlationId }).first() as Pick<GoalRow, 'goal_id' | 'owner_id' | 'repository'> | undefined;
    }
    const demoRepositories = goal ? await demoGoalRepositories(req, deps.loadDemoRepositories) : null;
    if (goal && goal.owner_id !== currentOwnerId(req) && !demoRepositories?.includes(goal.repository)) {
      res.status(404).json({ error: 'Task not found' });
      return;
    }
    if (goal && !['GET', 'HEAD'].includes(req.method)) {
      res.status(409).json({ error: 'Use the goal controls to mutate a native goal task' });
      return;
    }
    next();
  };

  /** findOwnedGoal for reads, widened to the demo's repositories for the demo viewer. */
  const findVisibleGoal = async (req: Request, res: Response): Promise<GoalRow | null> => {
    const demoRepositories = await demoGoalRepositories(req, deps.loadDemoRepositories);
    if (!demoRepositories) return findOwnedGoal(deps.db, req, res);
    const goalId = Array.isArray(req.params.goalId) ? req.params.goalId[0] : req.params.goalId;
    const row = await deps.db('goals').where({ goal_id: goalId }).whereIn('repository', demoRepositories).first() as GoalRow | undefined;
    if (!row) res.status(404).json({ error: 'Goal not found' });
    return row ?? null;
  };

  const capabilities = async (req: Request, res: Response) => {
    const registry = AgentRegistry.getInstance();
    await registry.ensureInitialized();
    const detected = await getCapabilities({ force: req.query?.recheck === 'true' });
    const agents = detected.map(capability => {
      const agent = registry.getAgentById(capability.agentId);
      return {
        ...capability,
        models: agent?.config.supportedModels ?? [],
        defaultModel: agent?.config.defaultModel ?? null,
        objectiveMaxCharacters: capability.goalCapable ? nativeGoalObjectiveMaxLength(capability.agentType) : null,
      };
    });
    res.json({ agents, creation: GOAL_CREATION_CONTRACT });
  };

  const list = async (req: Request, res: Response) => {
    const ownerId = currentOwnerId(req);
    if (!ownerId) return void res.status(401).json({ error: 'Authentication required' });
    const listQuery = parseGoalListQuery(req.query ?? {});
    if ('error' in listQuery) return void res.status(400).json({ error: listQuery.error });
    const { state, offset, limit } = listQuery;
    const scoped = listQuery.repository === undefined ? ALL_REPOSITORIES
      : await repositoryScopeOrRespond(req, res, listQuery.repository, { resolver: deps.repositoryScope ?? resolveRepositoryScope, allowAll: false, context: '/api/goals' });
    if (scoped === null) return;
    const repository = scoped === ALL_REPOSITORIES ? undefined : scoped;
    const demoRepositories = await demoGoalRepositories(req, deps.loadDemoRepositories);
    const rows = await timeApiStage('sql.goals.list', () => {
      const query = demoRepositories
        ? deps.db<GoalRow>('goals').whereIn('repository', demoRepositories)
        : deps.db<GoalRow>('goals').where({ owner_id: ownerId });
      if (repository) whereRepositoryMatches(query, 'repository', repository);
      applyGoalLifecycleFilter(query, state);
      // Every page, including the one read without paging parameters, uses the immutable
      // creation order, so following `nextOffset` neither skips nor repeats a goal, even one
      // updated mid-walk. A client that shows goals by recent activity sorts what it read.
      query.orderBy('created_at', 'desc').orderBy('goal_id', 'desc');
      return query.offset(offset).limit(limit);
    });
    const creators = await loadGoalCreators(rows);
    const goals = await timeApiStage('goals.projection', () =>
      Promise.all(rows.map(row => serializeGoal(deps.db, deps.redisClient, row, { includeInputs: false, creators })))
    );
    const media = await (deps.previewReader ?? previewMediaReader).project(rows.map(goalPreviewSource), 3);
    res.json({ goals: goals.map((goal, index) => ({ ...goal,
      ...(media[index].previews.length ? { previewMedia: media[index].previews } : {}),
    })), offset, limit, nextOffset: rows.length === limit ? offset + limit : null });
  };

  const get = async (req: Request, res: Response) => {
    const row = await findVisibleGoal(req, res);
    if (row) res.json({ goal: await serializeGoal(deps.db, deps.redisClient, row) });
  };

  /** The goal projection plus the shared narration/progress/checkpoint/pending-input detail MCP `get_goal` reads. */
  const detail = async (req: Request, res: Response) => {
    const row = await findVisibleGoal(req, res);
    if (!row) return;
    res.json({
      goal: await serializeGoal(deps.db, deps.redisClient, row),
      detail: await inspectGoalDetail({ db: deps.db, redisClient: deps.redisClient }, row),
    });
  };

  /**
   * Owned goals waiting on their operator, bounded and optionally filtered by repository, so a
   * client never has to read every goal to find the ones that need it. Each entry carries the same
   * attention projection as the goal itself.
   */
  const attention = async (req: Request, res: Response) => {
    const ownerId = currentOwnerId(req);
    if (!ownerId) return void res.status(401).json({ error: 'Authentication required' });
    const repository = queryValue(req.query ?? {}, 'repository');
    if (repository !== undefined && !GOAL_LIST_REPOSITORY_PATTERN.test(repository)) {
      return void res.status(400).json({ error: 'repository must be in owner/repo format' });
    }
    const page = parsePage(req.query ?? {}, { defaultLimit: 20, maxLimit: 100 });
    if ('error' in page) return void res.status(400).json({ error: page.error });
    const demoRepositories = await demoGoalRepositories(req, deps.loadDemoRepositories);
    const repositories = demoRepositories
      ? demoRepositories.filter(candidate => repository === undefined || candidate === repository)
      : repository ? [repository] : null;
    const listed = await timeApiStage('sql.goals.attention', () => listGoalsNeedingAttention(deps.db, {
      ownerId: demoRepositories ? null : ownerId, repositories, offset: page.offset, limit: page.limit,
    }));
    res.json({
      goals: listed.entries.map(goalAttentionSummary),
      offset: page.offset,
      limit: page.limit,
      nextOffset: listed.hasMore ? page.offset + page.limit : null,
    });
  };

  /**
   * Bounded wait for a goal state or a new durable event (`propr goal wait`).
   * A timeout is an ordinary 200 result; a client disconnect only releases the waiter.
   */
  const wait = async (req: Request, res: Response) => {
    const ownerId = currentOwnerId(req);
    if (!ownerId) return void res.status(401).json({ error: 'Authentication required' });
    const goalId = Array.isArray(req.params.goalId) ? req.params.goalId[0] : req.params.goalId;
    const query = req.query ?? {};
    const until = queryValue(query, 'until');
    if (until !== undefined && !isGoalWaitCondition(until)) {
      return void res.status(400).json({ error: `until must be one of: ${GOAL_WAIT_CONDITIONS.join(', ')}` });
    }
    const timeoutSeconds = normalizeGoalWaitTimeoutSeconds(queryValue(query, 'timeoutSeconds'));
    if (timeoutSeconds === null) {
      return void res.status(400).json({ error: `timeoutSeconds must be a number from 0 to ${GOAL_WAIT_MAX_TIMEOUT_SECONDS}` });
    }
    // The demo viewer waits on a visible goal under its owner's identity.
    let waitOwnerId = ownerId;
    if (await demoGoalRepositories(req, deps.loadDemoRepositories)) {
      const visible = await findVisibleGoal(req, res);
      if (!visible) return;
      waitOwnerId = visible.owner_id;
    }
    const disconnected = new AbortController();
    const onClose = () => { if (!res.writableEnded) disconnected.abort(); };
    res.once?.('close', onClose);
    try {
      const result = await (deps.waitForGoal ?? waitForGoal)({
        db: deps.db, ownerId: waitOwnerId, goalId: String(goalId), until, timeoutSeconds,
        afterCursor: queryValue(query, 'afterCursor'), signal: disconnected.signal,
      });
      res.json(result);
    } catch (error) {
      if (!(error instanceof GoalWaitError)) throw error;
      if (error.code === 'WAIT_ABORTED') return;
      res.status(error.status).json({ error: error.message, code: error.code, recovery: error.recovery });
    } finally {
      res.off?.('close', onClose);
    }
  };

  /** Bounded, newest-first operator input history with persisted delivery state. */
  const inputs = async (req: Request, res: Response) => {
    const row = await findVisibleGoal(req, res);
    if (!row) return;
    const page = parsePage(req.query ?? {}, { defaultLimit: 20, maxLimit: 100 });
    if ('error' in page) return void res.status(400).json({ error: page.error });
    res.json({ ...await goalInputPage(deps.db, row, page), offset: page.offset, limit: page.limit });
  };

  const previews = async (req: Request, res: Response) => {
    const row = await findVisibleGoal(req, res);
    if (!row) return;
    // Published previews are read from GitHub; the demo has no live GitHub access.
    if (row.owner_id !== currentOwnerId(req)) return void res.json({ previews: [] });
    if (!(await loadVisualPreviewSettings(row.repository)).enabled || !row.final_pr_number) return void res.json({ previews: [] });
    try {
      const [owner, repo] = row.repository.split('/');
      const octokit = await getOctokit();
      const response = await octokit.request(
        'GET /repos/{owner}/{repo}/pulls/{pull_number}',
        { owner, repo, pull_number: row.final_pr_number },
      ) as { data: { body?: string | null } };
      res.json({ previews: parsePublishedVisualPreviews(response.data.body) });
    } catch (error) {
      logger.warn({
        goalId: row.goal_id,
        pullRequestNumber: row.final_pr_number,
        error: (error as Error).message,
      }, 'Could not fetch goal visual previews from GitHub');
      res.json({ previews: [], unavailable: true });
    }
  };

  const canAccessRepository = async (repository: string): Promise<boolean> => {
    const [owner, repo] = repository.split('/');
    try {
      const octokit = await getOctokit();
      await octokit.request('GET /repos/{owner}/{repo}', { owner, repo });
      return true;
    } catch {
      return false;
    }
  };

  const insertInitialContext = async (
    trx: Knex.Transaction,
    row: Pick<GoalRow, 'goal_id' | 'owner_id'>,
    message: string,
    createdAt: string,
  ) => {
    const operation = 'goal.context';
    await trx('goal_inputs').insert({
      input_id: randomUUID(),
      goal_id: row.goal_id,
      owner_id: row.owner_id,
      idempotency_key: `goal-initial-context:${row.goal_id}`,
      operation,
      payload_hash: mutationHash(operation, { goalId: row.goal_id, message }),
      kind: 'context',
      message,
      state: 'pending',
      created_at: createdAt,
    });
  };

  const enqueueInitialGoal = async (row: GoalRow, res: Response, status: number) => {
    const [repoOwner, repoName] = row.repository.split('/');
    const data: GoalJobData = {
      goalId: row.goal_id, taskId: row.current_task_id, repoOwner, repoName, generation: row.run_generation,
      claimId: row.run_claim!, input: row.initial_prompt,
    };
    try {
      await deps.taskQueue.add('processGoal', data, { jobId: goalJobId(data.goalId, data.generation), attempts: 1 });
    } catch {
      return void res.status(503).json({
        error: 'Goal was saved but its first attempt could not be queued; recovery will retry it safely',
        goalId: row.goal_id,
      });
    }
    res.status(status).json({ goal: await serializeGoal(deps.db, deps.redisClient, row) });
  };

  // eslint-disable-next-line complexity -- creation coordinates idempotency, capability checks, durable files, and queue publication
  const createGoal = async (req: Request, res: Response, files: MulterFile[]) => {
    let body: Record<string, unknown>;
    try { body = requestBody(req); } catch (error) {
      return void res.status(400).json({ error: (error as Error).message });
    }
    if (body.draft !== undefined && typeof body.draft !== 'boolean') {
      return void res.status(400).json({ error: 'draft must be a boolean' });
    }
    const draft = body.draft === true;
    const validationError = validateGoalCreationOptions(body, draft);
    if (validationError) return void res.status(400).json({ error: validationError });
    const ownerId = currentOwnerId(req);
    if (!ownerId) return void res.status(401).json({ error: 'Authentication required' });
    const createKey = requiredIdempotencyKey(req, res);
    if (!createKey) return;
    const attachmentIdentity = await identifyUploads(files);
    const { operation: createOperation, payloadHash: createPayloadHash } = buildCreateIdentity(body, attachmentIdentity);
    let existing: GoalRow | null;
    try {
      existing = await findExistingGoalCreation({
        db: deps.db, ownerId, key: createKey, operation: createOperation, payloadHash: createPayloadHash,
      });
    } catch (error) {
      if (error instanceof IdempotencyConflictError) return void res.status(409).json({ error: error.message });
      throw error;
    }
    if (existing) return void res.json({ goal: await serializeGoal(deps.db, deps.redisClient, existing) });

    const launchStrategy = body.launchStrategy as GoalLaunchStrategy;
    const promptOptions = {
      objective: body.objective as string,
      launchStrategy,
      maxParallelTasks: body.maxParallelTasks as number | null | undefined,
      ultrafix: body.ultrafix === true,
      checkpointIntervalMinutes: body.checkpointIntervalMinutes as number | null | undefined,
      visualPreviewSettings: draft ? undefined : await loadVisualPreviewSettings(body.repository as string),
    };
    const initialPrompt = buildNativeGoalCommand(promptOptions);
    const selection = await resolveCreationAgent(body, getCapabilities, draft ? null : initialPrompt);
    if ('error' in selection) return void res.status(selection.status).json({ error: selection.error });
    const { agent } = selection;

    if (!await canAccessRepository(body.repository as string)) {
      return void res.status(403).json({ error: 'Repository is not accessible to this ProPR installation' });
    }

    const goalId = randomUUID();
    const claimId = draft ? null : randomUUID();
    const taskId = `goal-${goalId}`;
    const now = new Date().toISOString();
    const title = draft ? goalTitleFallback(promptOptions.objective) : await resolveGoalTitle(deps.generateTitle ?? generateGoalTitle, {
      objective: body.objective as string,
      repository: body.repository as string,
      taskId,
      correlationId: goalId,
    });
    let attachments: GoalAttachment[] = [];
    let attachmentsPersisted = false;
    try {
      attachments = await storeAttachments(files, goalId);
      const initialContext = draft ? null : appendGoalAttachments(buildNativeGoalContext(promptOptions), attachments);
      const row = {
        goal_id: goalId,
        owner_id: ownerId,
        owner_login: req.user!.username,
        repository: body.repository,
        title,
        objective: body.objective as string,
        launch_strategy: launchStrategy,
        initial_prompt: initialPrompt,
        attachments: JSON.stringify(attachments),
        base_branch: body.baseBranch || null,
        agent_id: agent.config.id,
        agent_alias: agent.config.alias,
        agent_type: agent.config.type,
        requested_model: body.model,
        max_parallel_tasks: body.maxParallelTasks || null,
        ultrafix: body.ultrafix === true,
        checkpoint_interval_minutes: launchStrategy === 'direct'
          ? body.checkpointIntervalMinutes ?? DEFAULT_GOAL_CHECKPOINT_INTERVAL_MINUTES
          : null,
        desired_state: draft ? 'draft' : 'running',
        current_task_id: taskId,
        run_generation: 0,
        run_claim: claimId,
        create_idempotency_key: createKey,
        create_idempotency_operation: createOperation,
        create_payload_hash: createPayloadHash,
        artifact_refs: JSON.stringify([]),
        artifact_stats: JSON.stringify({ issues: 0, openIssues: 0, pullRequests: 0, openPullRequests: 0 }),
        created_at: now,
        updated_at: now,
      };
      try {
        await deps.db.transaction(async trx => {
          await trx('goals').insert(row);
          if (initialContext !== null) await insertInitialContext(trx, row, initialContext, now);
        });
        attachmentsPersisted = true;
      } catch (error) {
        const raced = await deps.db<GoalRow>('goals').where({
          owner_id: ownerId,
          create_idempotency_key: createKey,
        }).first();
        if (raced) {
          if (raced.create_idempotency_operation !== createOperation || raced.create_payload_hash !== createPayloadHash) {
            return void res.status(409).json({ error: 'Idempotency-Key was already used for a different operation or payload' });
          }
          return void res.json({ goal: await serializeGoal(deps.db, deps.redisClient, raced) });
        }
        throw error;
      }
      if (initialContext !== null) {
        logger.info({
          goalId,
          agentType: agent.config.type,
          initialPromptCharacters: Array.from(initialPrompt).length,
          initialContextCharacters: Array.from(initialContext).length,
        }, 'Created goal with separate objective and delivery-context messages');
      }
      const inserted = await deps.db('goals').where({ goal_id: goalId }).first() as GoalRow;
      // Warm the profile cache so the new goal's creator renders with an avatar.
      await rememberCreator(req.user);
      // Announce the durable creation even if queueing needs recovery.
      await publishGoalActivity(inserted);
      if (draft) return void res.status(201).json({ goal: await serializeGoal(deps.db, deps.redisClient, inserted) });
      await enqueueInitialGoal(inserted, res, 201);
    } finally {
      if (!attachmentsPersisted) await deleteGoalAttachments(attachments);
    }
  };

  const create = async (req: Request, res: Response) => {
    const files = uploadedFiles(req);
    try {
      await createGoal(req, res, files);
    } catch (error) {
      logger.warn({ error: (error as Error).message }, 'Could not create goal with attachments');
      if (!res.headersSent) {
        const message = (error as Error).message || 'Could not process goal attachments';
        const status = /not supported|unsupported|outside|invalid|file/i.test(message) ? 400 : 500;
        res.status(status).json({ error: message });
      }
    } finally {
      await cleanupTemporaryUploads(files);
    }
  };

  const updateDraft = async (req: Request, res: Response) => {
    const row = await findOwnedGoal(deps.db, req, res);
    if (!row) return;
    const objective: unknown = req.body?.objective;
    if (typeof objective !== 'string' || objective.length > GOAL_OBJECTIVE_MAX_LENGTH) {
      return void res.status(400).json({ error: `Enter a prompt of up to ${GOAL_OBJECTIVE_MAX_LENGTH} characters` });
    }
    const [updated] = await deps.db<GoalRow>('goals')
      .where({ goal_id: row.goal_id, owner_id: row.owner_id, desired_state: 'draft' })
      .update({
        objective, title: goalTitleFallback(objective), initial_prompt: buildNativeGoalCommand({ objective }),
        updated_at: new Date().toISOString(),
      }).returning('*');
    if (!updated) return void res.status(409).json({ error: 'Only draft goals can be edited' });
    await respondWithGoalTransition(res, row, updated);
  };

  const startDraft = async (req: Request, res: Response) => {
    const row = await findOwnedGoal(deps.db, req, res);
    if (!row) return;
    if (row.create_idempotency_operation !== 'goal.createDraft') {
      return void res.status(409).json({ error: 'Only draft goals can be started' });
    }
    if (row.desired_state !== 'draft') return void res.json({ goal: await serializeGoal(deps.db, deps.redisClient, row) });
    if (!row.objective.trim()) return void res.status(400).json({ error: 'Enter a prompt before starting the goal' });
    const selection = await resolveCreationAgent({ agentId: row.agent_id, model: row.requested_model }, getCapabilities, row.initial_prompt);
    if ('error' in selection) return void res.status(selection.status).json({ error: selection.error });
    if (!await canAccessRepository(row.repository)) {
      return void res.status(403).json({ error: 'Repository is not accessible to this ProPR installation' });
    }
    const context = appendGoalAttachments(buildNativeGoalContext({
      objective: row.objective,
      launchStrategy: row.launch_strategy,
      maxParallelTasks: row.max_parallel_tasks,
      ultrafix: Boolean(row.ultrafix),
      checkpointIntervalMinutes: row.checkpoint_interval_minutes,
      visualPreviewSettings: await loadVisualPreviewSettings(row.repository),
    }), parseGoalAttachments(row.attachments));
    const now = new Date().toISOString();
    const started = await deps.db.transaction(async trx => {
      const [updated] = await trx<GoalRow>('goals').where({
        goal_id: row.goal_id, owner_id: row.owner_id, desired_state: 'draft', objective: row.objective,
      }).update({
        desired_state: 'running', run_claim: randomUUID(), updated_at: now,
        agent_id: selection.agent.config.id, agent_alias: selection.agent.config.alias, agent_type: selection.agent.config.type,
      }).returning('*');
      if (updated) await insertInitialContext(trx, updated, context, now);
      return updated;
    });
    if (!started) {
      const latest = await findOwnedGoal(deps.db, req, res);
      if (!latest) return;
      if (latest.desired_state !== 'draft') return void res.json({ goal: await serializeGoal(deps.db, deps.redisClient, latest) });
      return void res.status(409).json({ error: 'The draft changed while starting. Review the saved prompt and try again.' });
    }
    await publishGoalTransition({ previous: row, next: started });
    await enqueueInitialGoal(started, res, 200);
  };

  const pause = async (req: Request, res: Response) => {
    const row = await findOwnedGoal(deps.db, req, res);
    if (!row) return;
    const key = requiredIdempotencyKey(req, res);
    if (!key) return;
    const operation = 'goal.pause';
    const payloadHash = mutationHash(operation, { goalId: row.goal_id });
    const admission = await applyControlMutation(deps.db, res, { row, key, operation, payloadHash }, async (trx, current, inserted) => {
      if (!inserted && current.pause_confirmed_at) return 'replay';
      if (current.result_state || current.desired_state === 'cancelled') throw new GoalControlStateConflict('Goal is terminal');
      const conflict = 'Goal state changed before pause could be claimed';
      assertControlRun(row, current, conflict);
      if (current.desired_state !== 'paused') {
        const changed = await trx('goals').where({
          goal_id: current.goal_id, owner_id: current.owner_id,
          run_generation: current.run_generation, run_claim: current.run_claim, desired_state: 'running',
        }).whereNull('result_state').update({
          desired_state: 'paused', paused_at: trx.fn.now(),
          pause_confirmed_at: current.claimed_at ? null : trx.fn.now(), updated_at: trx.fn.now(),
        });
        if (changed !== 1) throw new GoalControlStateConflict(conflict);
      }
      return 'apply';
    });
    if (!admission) return;
    const current = admission.row;
    if (admission.replay) return void res.json({ goal: await serializeGoal(deps.db, deps.redisClient, current) });
    // Native goal providers pause through an interrupt on their live control
    // channel. Other proven providers stop their resumable noninteractive
    // invocation and resume the exact session. A same-key retry can still
    // finish an unconfirmed pause after the durable admission.
    if (!current.pause_confirmed_at && await canStopClaimedStep(current)) {
      await stop(current.current_task_id, {
        redisClient: deps.redisClient,
        requestedBy: req.user!.username,
        reason: 'Goal pause requested at the provider boundary.',
        cancellationReason: 'goal_paused',
        markCancelled: async () => undefined,
      });
    }
    const updated = await deps.db<GoalRow>('goals').where({ goal_id: current.goal_id }).first();
    await respondWithGoalTransition(res, current, updated!);
  };

  async function addGoalInput(options: {
    row: GoalRow;
    key: string;
    message: string;
    /** Operator-authored body shown in the goal timeline, without the appended attachment paths. */
    displayMessage?: string;
    kind: 'input' | 'resume';
    payloadHash?: string;
    attachments?: GoalAttachment[];
  }): Promise<'inserted' | 'pending' | 'settled'> {
    const { row, key, message, kind } = options;
    const operation = `goal.${kind}`;
    const payloadHash = options.payloadHash ?? mutationHash(operation, { goalId: row.goal_id, message });
    const existing = await existingMutation(deps.db, row, key, operation, payloadHash);
    if (existing) return existing.state === 'pending' ? 'pending' : 'settled';
    try {
      await deps.db.transaction(async trx => {
        await trx('goal_inputs').insert({
          input_id: randomUUID(),
          goal_id: row.goal_id,
          owner_id: row.owner_id,
          idempotency_key: key,
          operation,
          payload_hash: payloadHash,
          kind,
          message,
          display_message: options.displayMessage ?? null,
          attachment_count: options.attachments?.length ?? 0,
          state: 'pending',
          created_at: trx.fn.now(),
        });
        if (options.attachments?.length) {
          const current = await trx('goals').where({ goal_id: row.goal_id, owner_id: row.owner_id }).first('attachments');
          const attachments = [...parseGoalAttachments(current?.attachments), ...options.attachments];
          await trx('goals').where({ goal_id: row.goal_id, owner_id: row.owner_id }).update({
            attachments: JSON.stringify(attachments),
            updated_at: trx.fn.now(),
          });
        }
      });
    } catch (error) {
      if (!await existingMutation(deps.db, row, key, operation, payloadHash)) throw error;
      const raced = await existingMutation(deps.db, row, key, operation, payloadHash);
      return raced?.state === 'pending' ? 'pending' : 'settled';
    }
    return 'inserted';
  }

  async function beginPausedContinuation(row: GoalRow, modelReplay?: string): Promise<boolean> {
    const generation = row.run_generation + 1;
    const claimId = randomUUID();
    const completedPauseMs = row.paused_at ? Math.max(0, Date.now() - new Date(row.paused_at).getTime()) : 0;
    const transition = deps.db('goals')
      .where({
        goal_id: row.goal_id, owner_id: row.owner_id, run_generation: row.run_generation,
        run_claim: row.run_claim, desired_state: 'paused',
      })
      .whereNull('result_state')
      .whereNotNull('pause_confirmed_at');
    if (modelReplay !== undefined) transition.where({
      requested_model: modelReplay, control_generation: row.control_generation, resume_requested: true,
    });
    const changed = await transition.update({
        desired_state: 'running', paused_at: null,
        paused_ms: Number(row.paused_ms || 0) + completedPauseMs,
        run_generation: generation, run_claim: claimId, claimed_at: null,
        attempt_heartbeat_at: null, active_turn_id: null, pause_confirmed_at: null,
        resume_requested: false, updated_at: deps.db.fn.now(),
      });
    if (changed !== 1) return false;
    await deps.redisClient.del(`worker:abort:${row.current_task_id}`);
    const [repoOwner, repoName] = row.repository.split('/');
    await deps.taskQueue.add('processGoal', {
      goalId: row.goal_id, taskId: row.current_task_id, repoOwner, repoName,
      generation, claimId, recovery: false,
    } satisfies GoalJobData, { jobId: goalJobId(row.goal_id, generation), attempts: 1 });
    return true;
  }

  /** Input saved for a goal that paused after the request read it: the input resumes it, as on any paused goal. */
  async function resumeQuestionPausedGoal(row: GoalRow): Promise<void> {
    const current = await deps.db<GoalRow>('goals').where({ goal_id: row.goal_id, owner_id: row.owner_id }).first();
    if (!current || current.result_state || current.desired_state !== 'paused'
      || current.run_generation !== row.run_generation || current.run_claim !== row.run_claim) return;
    const requested = await deps.db('goals').where({
      goal_id: current.goal_id, owner_id: current.owner_id,
      run_generation: current.run_generation, run_claim: current.run_claim, desired_state: 'paused',
    }).whereNull('result_state').update({
      resume_requested: true,
      control_generation: deps.db.raw('control_generation + 1'),
      updated_at: deps.db.fn.now(),
    });
    if (requested !== 1) return;
    // Not yet confirmed: the attempt confirms the pause and enqueues the requested resume.
    const latest = await deps.db<GoalRow>('goals').where({ goal_id: row.goal_id }).first();
    if (latest?.pause_confirmed_at) await beginPausedContinuation(latest);
  }

  const resume = async (req: Request, res: Response) => {
    const row = await findOwnedGoal(deps.db, req, res);
    if (!row) return;
    const key = requiredIdempotencyKey(req, res);
    if (!key) return;
    const nativeResume = hasNativeGoalControl(row.agent_type) && Boolean(row.session_id);
    const resumeMessage = row.session_id || row.claimed_at ? GOAL_CONTINUE_INPUT : row.initial_prompt;
    const operation = 'goal.resume';
    const payloadHash = mutationHash(operation, {
      goalId: row.goal_id,
      ...(nativeResume ? { transport: 'native-goal' } : { message: resumeMessage }),
    });
    const admission = await applyControlMutation(deps.db, res, {
      row, key, operation, payloadHash, ...(nativeResume ? {} : { resumeMessage }),
    }, async (trx, current, inserted) => {
      if (!inserted && current.desired_state === 'running') return 'replay';
      if (current.result_state || current.desired_state === 'cancelled') throw new GoalControlStateConflict('Goal is terminal');
      if (current.desired_state !== 'paused') throw new GoalControlStateConflict('Goal is not paused');
      const conflict = 'Goal state changed before resume could be claimed';
      assertControlRun(row, current, conflict);
      const changed = await trx('goals').where({
        goal_id: current.goal_id, owner_id: current.owner_id, run_generation: current.run_generation,
        run_claim: current.run_claim, desired_state: 'paused',
      }).whereNull('result_state').update({
        resume_requested: true,
        ...(inserted ? { control_generation: trx.raw('control_generation + 1') } : {}),
        updated_at: trx.fn.now(),
      });
      if (changed !== 1) throw new GoalControlStateConflict(conflict);
      return 'apply';
    });
    if (!admission) return;
    const current = admission.row;
    if (admission.replay) return void res.json({ goal: await serializeGoal(deps.db, deps.redisClient, current) });
    const latest = await deps.db<GoalRow>('goals').where({ goal_id: current.goal_id }).first();
    if (latest?.pause_confirmed_at) await beginPausedContinuation(latest);
    const updated = await deps.db<GoalRow>('goals').where({ goal_id: current.goal_id }).first();
    await respondWithGoalTransition(res, current, updated!);
  };

  const cancel = async (req: Request, res: Response) => {
    const row = await findOwnedGoal(deps.db, req, res);
    if (!row) return;
    if (row.desired_state === 'draft') return void res.status(409).json({ error: 'The goal has not started' });
    const key = requiredIdempotencyKey(req, res);
    if (!key) return;
    const operation = 'goal.cancel';
    const payloadHash = mutationHash(operation, { goalId: row.goal_id });
    const admission = await applyControlMutation(deps.db, res, { row, key, operation, payloadHash }, async (trx, current) => {
      if (current.result_state === 'cancelled') return 'replay';
      if (current.result_state) throw new GoalControlStateConflict('Goal is already complete');
      if (current.desired_state === 'draft') throw new GoalControlStateConflict('The goal has not started');
      const conflict = 'Goal state changed before cancellation could be claimed';
      assertControlRun(row, current, conflict);
      if (current.desired_state !== 'cancelled') {
        const finalPauseMs = current.paused_at ? Math.max(0, Date.now() - new Date(current.paused_at).getTime()) : 0;
        const changed = await trx('goals').where({
          goal_id: current.goal_id, owner_id: current.owner_id,
          run_generation: current.run_generation, run_claim: current.run_claim,
        }).whereNull('result_state').update({
          desired_state: 'cancelled', paused_at: null,
          paused_ms: Number(current.paused_ms || 0) + finalPauseMs, updated_at: trx.fn.now(),
        });
        if (changed !== 1) throw new GoalControlStateConflict(conflict);
      }
      return 'apply';
    });
    if (!admission) return;
    const current = admission.row;
    if (admission.replay) return void res.json({ goal: await serializeGoal(deps.db, deps.redisClient, current) });
    // A live native goal session (Codex App Server, Claude stream-json)
    // interrupts its turn and clears the goal itself. Session-resume providers
    // use the existing container stop path because they have no native goal
    // control plane.
    const stopped = hasNativeGoalControl(current.agent_type) && current.claimed_at
      ? {
        success: true, taskId: current.current_task_id, containerStopped: false,
        removedQueuedJobs: 0, message: 'Native goal clear requested',
      }
      : await stop(current.current_task_id, {
        redisClient: deps.redisClient,
        requestedBy: req.user!.username,
        reason: 'Goal cancelled by user.',
        cancellationReason: 'goal_cancelled',
        ensureCancelled: true,
      });
    // A signalled worker has not necessarily crossed its stop boundary yet.
    // Leave the goal nonterminal so both an HTTP retry and leased recovery keep
    // reconciling cleanup. Directly stopped/not-running work can finalize now.
    if (stopped.containerStopped || stopped.notRunning || stopped.notFound || stopped.removedQueuedJobs > 0) {
      await deps.db('goals').where({
        goal_id: current.goal_id, owner_id: current.owner_id,
        run_generation: current.run_generation, run_claim: current.run_claim,
        desired_state: 'cancelled',
      }).whereNull('result_state').update({
        result_state: 'cancelled', completed_at: deps.db.fn.now(),
        updated_at: deps.db.fn.now(),
      });
    }
    const updated = await deps.db<GoalRow>('goals').where({ goal_id: current.goal_id }).first();
    await respondWithGoalTransition(res, current, updated!);
  };

  const remove = async (req: Request, res: Response) => {
    const row = await findOwnedGoal(deps.db, req, res);
    if (!row) return;
    const needsStop = !row.result_state && (
      row.desired_state === 'running'
      || row.desired_state === 'cancelled'
      || (row.desired_state === 'paused' && !row.pause_confirmed_at)
    );
    if (needsStop) {
      if (row.desired_state !== 'cancelled') {
        const fenced = await deps.db('goals').where({
          goal_id: row.goal_id, owner_id: row.owner_id,
          run_generation: row.run_generation, run_claim: row.run_claim,
        }).whereNull('result_state').update({
          desired_state: 'cancelled', paused_at: null, updated_at: deps.db.fn.now(),
        });
        if (fenced !== 1) return void res.status(409).json({ error: 'Goal state changed before deletion could stop it' });
      }
      const stopped = await stop(row.current_task_id, {
        redisClient: deps.redisClient,
        requestedBy: req.user!.username,
        reason: 'Goal stopped before deletion.',
        cancellationReason: 'goal_deleted',
        ensureCancelled: true,
      });
      if (stopped.abortSignalled && !stopped.containerStopped) {
        return void res.status(409).json({
          error: 'Goal is still stopping',
          message: 'The stop request was sent. Try deleting the goal again after the active execution has stopped.',
        });
      }
    }
    // A Pi goal keeps its conversation in its own session store, and an
    // Antigravity or Codex goal on Sprites or Fly Machines in its own store;
    // nothing can resume either once the goal is gone. The stores go first so
    // a failed removal (e.g. EACCES/EPERM on a store another user owns) keeps
    // the goal, and deleting it again retries the removal. A draft never ran,
    // so has none.
    if (row.desired_state !== 'draft') {
      try {
        await removePiGoalSessions(row.goal_id);
        await removeAntigravityGoalStore(row.goal_id);
        await removeCodexGoalStore(row.goal_id);
      } catch (error) {
        logger.warn({ goalId: row.goal_id, error: (error as Error).message }, 'Could not remove Pi sessions of goal being deleted');
        return void res.status(409).json({
          error: 'Goal sessions could not be removed',
          message: `${(error as Error).message} The goal was kept; delete it again to retry.`,
        });
      }
    }
    const deleted = await deps.db.transaction(async trx => {
      const query = trx('goals').where({ goal_id: row.goal_id, owner_id: row.owner_id });
      if (row.desired_state === 'draft') query.where('desired_state', 'draft');
      if (await query.delete() !== 1) return false;
      await trx('llm_execution_details').whereIn('execution_id', function selectGoalExecutions() {
        this.select('execution_id').from('llm_executions').where({ task_id: row.current_task_id });
      }).delete();
      await trx('llm_executions').where({ task_id: row.current_task_id }).delete();
      await trx('task_history').where({ task_id: row.current_task_id }).delete();
      await trx('tasks').where({ task_id: row.current_task_id }).delete();
      return true;
    });
    if (!deleted) return void res.status(409).json({ error: 'Goal state changed before deletion' });
    await deleteGoalAttachmentDirectory(row.goal_id).catch(error => {
      logger.warn({ goalId: row.goal_id, error: (error as Error).message }, 'Could not remove deleted goal attachments');
    });
    await getEventPublisher().publishGoalUpdate({ goalId: row.goal_id, repository: row.repository, ownerId: row.owner_id });
    res.status(204).send();
  };

  /** A model control may have committed before the provider stop failed. Once
   * that same run confirms the requested pause, a replay can finish its
   * continuation without reapplying the control or stopping the provider again. */
  async function respondToModelReplay(res: Response, row: GoalRow, model: unknown, receipt: GoalMutationReceipt): Promise<void> {
    const current = await deps.db<GoalRow>('goals').where({ goal_id: row.goal_id, owner_id: row.owner_id }).first();
    if (!current) return void res.status(404).json({ error: 'Goal not found' });
    const matchingRun = receipt.delivered_generation === current.run_generation && receipt.delivered_claim === current.run_claim;
    const ready = current.desired_state === 'paused' && !current.result_state && current.pause_confirmed_at && current.resume_requested;
    const continued = matchingRun && ready && typeof model === 'string' && current.requested_model === model
      && await beginPausedContinuation(current, model);
    const updated = await deps.db<GoalRow>('goals').where({ goal_id: row.goal_id, owner_id: row.owner_id }).first();
    if (!updated) return void res.status(404).json({ error: 'Goal not found' });
    if (continued) await respondWithGoalTransition(res, current, updated);
    else res.json({ goal: await serializeGoal(deps.db, deps.redisClient, updated) });
  }

  // eslint-disable-next-line complexity -- model changes coordinate persisted state, provider stop semantics, and idempotency
  const requestModel = async (req: Request, res: Response) => {
    const row = await findOwnedGoal(deps.db, req, res);
    if (!row) return;
    if (row.desired_state === 'draft') return void res.status(409).json({ error: 'The goal has not started' });
    const key = requiredIdempotencyKey(req, res);
    if (!key) return;
    const model = req.body?.model;
    const operation = 'goal.model';
    const payloadHash = mutationHash(operation, { goalId: row.goal_id, model });
    try {
      const existing = await existingMutation(deps.db, row, key, operation, payloadHash);
      if (existing) return await respondToModelReplay(res, row, model, existing);
    } catch (error) {
      if (error instanceof IdempotencyConflictError) return void res.status(409).json({ error: error.message });
      throw error;
    }
    if (row.result_state) return void res.status(409).json({ error: 'Goal is terminal' });
    const registry = AgentRegistry.getInstance();
    await registry.ensureInitialized();
    const agent = registry.getAgentById(row.agent_id);
    if (typeof model !== 'string' || !agent || (!agentSupportsSavedModel(agent.config, model) && agent.config.defaultModel !== model)) return void res.status(400).json({ error: 'Unsupported model' });
    const admission = await applyControlMutation(deps.db, res, { row, key, operation, payloadHash }, async (trx, current, inserted) => {
      if (!inserted) return 'replay';
      if (current.result_state) throw new GoalControlStateConflict('Goal is terminal');
      if (current.desired_state === 'draft') throw new GoalControlStateConflict('The goal has not started');
      const conflict = 'Goal state changed before the model request was saved';
      assertControlRun(row, current, conflict);
      const changed = await trx('goals').where({
        goal_id: current.goal_id, owner_id: current.owner_id,
        run_generation: current.run_generation, run_claim: current.run_claim,
      }).whereNull('result_state').update({
        requested_model: model,
        control_generation: trx.raw('control_generation + 1'),
        ...(current.desired_state === 'running' ? {
          desired_state: 'paused', paused_at: trx.fn.now(),
          pause_confirmed_at: current.claimed_at ? null : trx.fn.now(), resume_requested: true,
        } : {}),
        updated_at: trx.fn.now(),
      });
      if (changed !== 1) throw new GoalControlStateConflict(conflict);
      return 'apply';
    });
    if (!admission) return;
    const current = admission.row;
    if (admission.replay) return await respondToModelReplay(res, current, model, admission.receipt);
    if (current.desired_state === 'running' && await canStopClaimedStep(current)) {
      await stop(current.current_task_id, {
        redisClient: deps.redisClient, requestedBy: req.user!.username,
        reason: 'Goal model change requested at the next provider boundary.',
        cancellationReason: 'goal_control_boundary', markCancelled: async () => undefined,
      });
    }
    const modelBoundary = await deps.db<GoalRow>('goals').where({ goal_id: current.goal_id }).first();
    if (modelBoundary?.desired_state === 'paused' && modelBoundary.pause_confirmed_at && modelBoundary.resume_requested) {
      await beginPausedContinuation(modelBoundary);
    }
    const updated = await deps.db<GoalRow>('goals').where({ goal_id: current.goal_id }).first();
    await respondWithGoalTransition(res, current, updated!);
  };

  // eslint-disable-next-line complexity -- input delivery branches by persisted lifecycle and provider resume capability
  const addInput = async (req: Request, res: Response, files: MulterFile[]) => {
    const row = await findOwnedGoal(deps.db, req, res);
    if (!row) return;
    if (row.desired_state === 'draft') return void res.status(409).json({ error: 'The goal has not started' });
    const key = requiredIdempotencyKey(req, res);
    if (!key) return;
    if (row.result_state || row.desired_state === 'cancelled') return void res.status(409).json({ error: 'Goal is terminal' });
    let body: Record<string, unknown>;
    try { body = requestBody(req); } catch (error) {
      return void res.status(400).json({ error: (error as Error).message });
    }
    const canned = body.canned as keyof typeof cannedInputs | undefined;
    const message = canned ? cannedInputs[canned] : body.message;
    if (typeof message !== 'string' || !message.trim() || message.length > 65_536) return void res.status(400).json({ error: 'A valid message or canned status request is required' });
    const operation = 'goal.input';
    const attachmentIdentity = await identifyUploads(files);
    const payloadHash = mutationHash(operation, {
      goalId: row.goal_id,
      message: message.trim(),
      ...(attachmentIdentity.length > 0 ? { attachments: attachmentIdentity } : {}),
    });
    let inputDisposition: 'inserted' | 'pending' | 'settled';
    let attachments: GoalAttachment[] = [];
    try {
      const existing = await existingMutation(deps.db, row, key, operation, payloadHash);
      if (existing) {
        inputDisposition = existing.state === 'pending' ? 'pending' : 'settled';
      } else {
        attachments = await storeAttachments(files, row.goal_id);
        const deliveredMessage = appendGoalAttachments(message.trim(), attachments);
        if (deliveredMessage.length > 65_536) {
          await deleteGoalAttachments(attachments);
          attachments = [];
          return void res.status(400).json({ error: 'Message and attachment references are too long' });
        }
        inputDisposition = await addGoalInput({
          row, key, message: deliveredMessage, displayMessage: message.trim(),
          kind: 'input', payloadHash, attachments,
        });
        if (inputDisposition !== 'inserted') await deleteGoalAttachments(attachments);
      }
    } catch (error) {
      await deleteGoalAttachments(attachments);
      if (error instanceof IdempotencyConflictError) return void res.status(409).json({ error: error.message });
      throw error;
    }
    if (inputDisposition === 'settled'
      || (inputDisposition === 'pending' && row.desired_state === 'running' && !row.claimed_at)) {
      const current = await deps.db<GoalRow>('goals').where({ goal_id: row.goal_id, owner_id: row.owner_id }).first();
      return void res.json({ goal: await serializeGoal(deps.db, deps.redisClient, current!) });
    }
    if (row.desired_state === 'paused') {
      await deps.db('goals').where({
        goal_id: row.goal_id, owner_id: row.owner_id,
        run_generation: row.run_generation, run_claim: row.run_claim,
        desired_state: 'paused',
      }).whereNull('result_state').update({
        resume_requested: true,
        ...(inputDisposition === 'inserted' || !row.resume_requested
          ? { control_generation: deps.db.raw('control_generation + 1') }
          : {}),
        updated_at: deps.db.fn.now(),
      });
      if (!hasNativeGoalControl(row.agent_type) && row.claimed_at && !row.pause_confirmed_at) {
        await stop(row.current_task_id, {
          redisClient: deps.redisClient, requestedBy: req.user!.username,
          reason: 'Goal input queued for the next provider boundary.',
          cancellationReason: 'goal_control_boundary', markCancelled: async () => undefined,
        });
      }
      const latest = await deps.db<GoalRow>('goals').where({ goal_id: row.goal_id }).first();
      if (latest?.pause_confirmed_at) await beginPausedContinuation(latest);
    } else if (hasNativeGoalControl(row.agent_type)) {
      const signalled = inputDisposition === 'inserted' && await deps.db('goals').where({
        goal_id: row.goal_id, owner_id: row.owner_id,
        run_generation: row.run_generation, run_claim: row.run_claim, desired_state: 'running',
      }).whereNull('result_state').update({
        control_generation: deps.db.raw('control_generation + 1'), updated_at: deps.db.fn.now(),
      }) === 1;
      // A remote step's question paused the goal after this request read it as
      // running. The worker's pause checks for this input atomically, so it
      // paused only if the input was not yet saved: request the resume here.
      if (inputDisposition === 'inserted' && !signalled) await resumeQuestionPausedGoal(row);
    } else if (!row.session_id && !await canStopClaimedStep(row)) {
      // Accept input even before the provider identity is emitted. The first
      // invocation must still receive the immutable initial goal prompt; once
      // its identity is durable the worker stops and resumes that exact session.
      // A remote first step is stopped at once below: its assigned session
      // comes back with the interrupted run and is resumed with the input.
      if (inputDisposition === 'inserted') await deps.db('goals').where({
        goal_id: row.goal_id, owner_id: row.owner_id,
        run_generation: row.run_generation, run_claim: row.run_claim, desired_state: 'running',
      }).whereNull('result_state').update({
        control_generation: deps.db.raw('control_generation + 1'), updated_at: deps.db.fn.now(),
      });
      const identified = await deps.db<GoalRow>('goals').where({ goal_id: row.goal_id }).first();
      if (identified?.session_id && identified.desired_state === 'running') {
        const paused = await deps.db('goals').where({
          goal_id: identified.goal_id, owner_id: identified.owner_id,
          run_generation: identified.run_generation, run_claim: identified.run_claim,
          desired_state: 'running',
        }).whereNull('result_state').update({
          desired_state: 'paused', paused_at: deps.db.fn.now(),
          pause_confirmed_at: identified.claimed_at ? null : deps.db.fn.now(), resume_requested: true,
          updated_at: deps.db.fn.now(),
        });
        if (paused === 1 && identified.claimed_at) await stop(identified.current_task_id, {
          redisClient: deps.redisClient, requestedBy: req.user!.username,
          reason: 'Goal input queued for exact whole-session resume.',
          cancellationReason: 'goal_control_boundary', markCancelled: async () => undefined,
        });
        const boundary = await deps.db<GoalRow>('goals').where({ goal_id: row.goal_id }).first();
        if (paused === 1 && boundary?.pause_confirmed_at) await beginPausedContinuation(boundary);
      }
    } else {
      await deps.db('goals').where({
        goal_id: row.goal_id, owner_id: row.owner_id,
        run_generation: row.run_generation, run_claim: row.run_claim, desired_state: 'running',
      }).whereNull('result_state').update({
        desired_state: 'paused', paused_at: deps.db.fn.now(),
        pause_confirmed_at: row.claimed_at ? null : deps.db.fn.now(), resume_requested: true,
        control_generation: deps.db.raw('control_generation + 1'), updated_at: deps.db.fn.now(),
      });
      if (row.claimed_at) {
        await stop(row.current_task_id, {
          redisClient: deps.redisClient, requestedBy: req.user!.username,
          reason: 'Goal input queued for the next provider boundary.',
          cancellationReason: 'goal_control_boundary', markCancelled: async () => undefined,
        });
      }
      const inputBoundary = await deps.db<GoalRow>('goals').where({ goal_id: row.goal_id }).first();
      if (inputBoundary?.pause_confirmed_at) await beginPausedContinuation(inputBoundary);
    }
    const updated = await deps.db<GoalRow>('goals').where({ goal_id: row.goal_id }).first();
    await respondWithGoalTransition(res, row, updated!);
  };

  const input = async (req: Request, res: Response) => {
    const files = uploadedFiles(req);
    try {
      await addInput(req, res, files);
    } catch (error) {
      logger.warn({ error: (error as Error).message }, 'Could not send goal input with attachments');
      if (!res.headersSent) {
        const message = (error as Error).message || 'Could not process goal attachments';
        const status = /not supported|unsupported|outside|invalid|file/i.test(message) ? 400 : 500;
        res.status(status).json({ error: message });
      }
    } finally {
      await cleanupTemporaryUploads(files);
    }
  };

  /**
   * Reopens a terminal goal (failed, completed or cancelled) in one fenced
   * write and queues its next attempt on the same branch, PR and provider
   * session. The continuation message tells the provider why the goal stopped
   * and carries anything the operator added.
   */
  // eslint-disable-next-line complexity -- validation, idempotent replay and the fenced reopen stay in one boundary
  const reopen = async (req: Request, res: Response, files: MulterFile[]) => {
    const row = await findOwnedGoal(deps.db, req, res);
    if (!row) return;
    const key = requiredIdempotencyKey(req, res);
    if (!key) return;
    let body: Record<string, unknown>;
    try { body = requestBody(req); } catch (error) {
      return void res.status(400).json({ error: (error as Error).message });
    }
    if (body.message !== undefined && body.message !== null && typeof body.message !== 'string') {
      return void res.status(400).json({ error: 'message must be a string' });
    }
    const message = typeof body.message === 'string' ? body.message.trim() : '';
    if (message.length > 65_536) return void res.status(400).json({ error: 'Message is too long' });
    const model = body.model;
    const operation = 'goal.continue';
    const attachmentIdentity = await identifyUploads(files);
    const payloadHash = mutationHash(operation, {
      goalId: row.goal_id,
      message,
      ...(model !== undefined ? { model } : {}),
      ...(attachmentIdentity.length > 0 ? { attachments: attachmentIdentity } : {}),
    });
    try {
      if (await existingMutation(deps.db, row, key, operation, payloadHash)) {
        const current = await deps.db<GoalRow>('goals').where({ goal_id: row.goal_id, owner_id: row.owner_id }).first();
        return void res.json({ goal: await serializeGoal(deps.db, deps.redisClient, current!) });
      }
    } catch (error) {
      if (error instanceof IdempotencyConflictError) return void res.status(409).json({ error: error.message });
      throw error;
    }
    if (model !== undefined) {
      const registry = AgentRegistry.getInstance();
      await registry.ensureInitialized();
      const agent = registry.getAgentById(row.agent_id);
      if (typeof model !== 'string' || !agent || (!agentSupportsSavedModel(agent.config, model) && agent.config.defaultModel !== model)) {
        return void res.status(400).json({ error: 'Unsupported model' });
      }
    }
    if (!row.result_state) {
      return void res.status(409).json({
        error: row.desired_state === 'cancelled'
          ? 'Goal is still being cancelled; continue it once the cancellation finishes'
          : 'Goal is still active; send it input or resume it instead',
      });
    }
    if (!row.task_reconciled_at) {
      return void res.status(409).json({ error: 'Goal is still finalizing; try continuing again shortly' });
    }
    const previousResult = row.result_state;
    let attachments: GoalAttachment[] = await storeAttachments(files, row.goal_id);
    const operatorMessage = attachments.length ? appendGoalAttachments(message, attachments) : message;
    const continuation = buildGoalContinuationMessage({
      previousResult, failureReason: row.failure_reason, operatorMessage,
    });
    if (continuation.length > 65_536) {
      await deleteGoalAttachments(attachments);
      return void res.status(400).json({ error: 'Message and attachment references are too long' });
    }
    const generation = row.run_generation + 1;
    const claimId = randomUUID();
    // Time spent stopped is not goal activity.
    const stoppedMs = row.completed_at ? Math.max(0, Date.now() - sqliteTimestampMs(row.completed_at)) : 0;
    let reopened = false;
    try {
      await deps.db.transaction(async trx => {
        const changed = await trx('goals').where({
          goal_id: row.goal_id, owner_id: row.owner_id,
          run_generation: row.run_generation, result_state: previousResult,
        }).update({
          result_state: null, failure_reason: null, completed_at: null, task_reconciled_at: null,
          desired_state: 'running', run_generation: generation, run_claim: claimId,
          claimed_at: null, attempt_heartbeat_at: null, active_turn_id: null,
          pause_confirmed_at: null, paused_at: null, resume_requested: false,
          paused_ms: Number(row.paused_ms || 0) + stoppedMs,
          continue_requested: true,
          ...(model !== undefined ? { requested_model: model } : {}),
          control_generation: trx.raw('control_generation + 1'),
          updated_at: trx.fn.now(),
        });
        if (changed !== 1) return;
        // Operator words appear in the goal timeline; a bare continue does not.
        await trx('goal_inputs').insert({
          input_id: randomUUID(),
          goal_id: row.goal_id,
          owner_id: row.owner_id,
          idempotency_key: key,
          operation,
          payload_hash: payloadHash,
          kind: message || attachments.length ? 'input' : 'resume',
          message: continuation,
          display_message: message || attachments.length ? message : null,
          attachment_count: attachments.length,
          state: 'pending',
          created_at: trx.fn.now(),
        });
        if (attachments.length) {
          const current = await trx('goals').where({ goal_id: row.goal_id, owner_id: row.owner_id }).first('attachments');
          await trx('goals').where({ goal_id: row.goal_id, owner_id: row.owner_id }).update({
            attachments: JSON.stringify([...parseGoalAttachments(current?.attachments), ...attachments]),
          });
        }
        reopened = true;
      });
    } catch (error) {
      await deleteGoalAttachments(attachments);
      attachments = [];
      try {
        if (await existingMutation(deps.db, row, key, operation, payloadHash)) {
          const current = await deps.db<GoalRow>('goals').where({ goal_id: row.goal_id, owner_id: row.owner_id }).first();
          return void res.json({ goal: await serializeGoal(deps.db, deps.redisClient, current!) });
        }
      } catch (replayError) {
        if (replayError instanceof IdempotencyConflictError) return void res.status(409).json({ error: replayError.message });
        throw replayError;
      }
      throw error;
    }
    if (!reopened) {
      await deleteGoalAttachments(attachments);
      try {
        if (await existingMutation(deps.db, row, key, operation, payloadHash)) {
          const current = await deps.db<GoalRow>('goals').where({ goal_id: row.goal_id, owner_id: row.owner_id }).first();
          return void res.json({ goal: await serializeGoal(deps.db, deps.redisClient, current!) });
        }
      } catch (error) {
        if (error instanceof IdempotencyConflictError) return void res.status(409).json({ error: error.message });
        throw error;
      }
      return void res.status(409).json({ error: 'Goal changed while it was being continued; reload it and try again' });
    }
    await deps.redisClient.del(`worker:abort:${row.current_task_id}`);
    const [repoOwner, repoName] = row.repository.split('/');
    try {
      await deps.taskQueue.add('processGoal', {
        goalId: row.goal_id, taskId: row.current_task_id, repoOwner, repoName,
        generation, claimId, recovery: false,
      } satisfies GoalJobData, { jobId: goalJobId(row.goal_id, generation), attempts: 1 });
    } catch (error) {
      // The goal is durably running and unclaimed, so leased recovery enqueues it.
      logger.warn({ goalId: row.goal_id, error: (error as Error).message }, 'Could not enqueue continued goal; recovery will retry');
    }
    const updated = await deps.db<GoalRow>('goals').where({ goal_id: row.goal_id }).first();
    await respondWithGoalTransition(res, row, updated!);
  };

  const continueGoal = async (req: Request, res: Response) => {
    const files = uploadedFiles(req);
    try {
      await reopen(req, res, files);
    } catch (error) {
      logger.warn({ error: (error as Error).message }, 'Could not continue goal');
      if (!res.headersSent) {
        const message = (error as Error).message || 'Could not continue goal';
        const status = /^(?:Binary files are not supported\.|Unsupported file type:|Invalid attachment filename$|Temporary upload path is outside the configured upload directory$)/i.test(message) ? 400 : 500;
        res.status(status).json({ error: message });
      }
    } finally {
      await cleanupTemporaryUploads(files);
    }
  };

  const attachment = async (req: Request, res: Response) => {
    const row = await findVisibleGoal(req, res);
    if (!row) return;
    const attachmentId = Array.isArray(req.params.attachmentId) ? req.params.attachmentId[0] : req.params.attachmentId;
    const item = parseGoalAttachments(row.attachments).find(candidate => candidate.id === attachmentId);
    if (!item) return void res.status(404).json({ error: 'Attachment not found' });
    try {
      const content = await getGoalAttachmentContent(item);
      res.setHeader('Content-Type', item.mimeType);
      res.setHeader('Content-Disposition', inlineAttachmentDisposition(item.originalName));
      res.send(content);
    } catch (error) {
      logger.warn({ goalId: row.goal_id, attachmentId, error: (error as Error).message }, 'Could not read goal attachment');
      res.status(404).json({ error: 'Attachment not found' });
    }
  };

  return {
    capabilities, list, attention, get, detail, inputs, wait, previews, create, updateDraft, startDraft, pause, resume, cancel, remove, requestModel, input, continueGoal, attachment,
    requireGoalTaskOwnership,
  };
}
