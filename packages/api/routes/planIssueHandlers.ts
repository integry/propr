import type { Response } from 'express';
import type { FlatRequest } from '../requestTypes.js';
import { planDependencyReadRequest } from './planExternalIssueAccess.js';
import {
  db, readIssueDispatchMode,
  getPlanIssuesByDraftPaginated,
  getPlanIssue,
  updatePlanIssue,
  loadPrimaryProcessingLabels,
  getAuthenticatedOctokit,
  logger,
  storeIssueCostCapOverride,
  storeIssuePlanBudget,
  PlanIssueStatus, type PlanIssue
} from '@propr/core';
import { EPIC_ON_COMPLETE_REQUIRES_EPIC, epicOnCompleteRequiresEpic, parseProjectSlug, parseStoredExternalIssueRefs } from '@propr/shared';
import {
  handleMultiAgentImplementation,
  handleSingleAgentImplementation,
  type ImplementIssueContext
} from './planIssueHelpers.js';
import {
  buildIssueConfigRollbackUpdates,
  IssueConfigSyncReconciliationError,
  persistEffectiveUltrafixSettings,
  resolveEpicLabel,
  updateIssueConfigWithRollback
} from './planIssueConfigSync.js';
import {
  buildIssueUpdate,
  ContextConfigParseError,
  parseContextConfig,
  parseImplementationSettingsOverrides,
  parseImplementationCostCap,
  resolveIssueForResponse,
  resolveImplementationSettings,
  type UpdateIssueRequestBody,
  validateUpdateIssueRequest
} from './planIssueRouteUtils.js';
import type { ImplementationSettingsOverrides } from './planIssueRouteUtils.js';
import { assertConsistentWithRunningEpic, enqueueAutoMergeImplementation, enqueueEpicImplementation, EpicQueueRequestError, syncQueuedEpicIssueSelectors, parseEpicScheduling } from './planIssueEpicQueue.js';
import type { OwnershipResult } from './plannerHelpers/index.js';
import { restStartPreflight, sendPlanPreflightError } from './planPreflightGate.js';
import { applyRequestPlanSpendCeiling, sendPlanSpendCeilingError } from './planSpendCeilingGate.js';
import { preparePlanStartBaseBranch, sendPlanBaseBranchError, withBaseBranch } from './planBaseBranchGate.js';
import { buildEffectivePlanIssue, tryReserveDurablePlanIssue, type PlanStartContext } from './durablePlanIssueStart.js';
import { NO_START_ADMISSION, sendWaitingImplementStart } from './planWaitingStartGate.js';
export interface PlanIssueDeps {
  verifyOwnership: (draftId: string, userId: string, fields?: string[]) => Promise<OwnershipResult>;
}
class IssueConfigRollbackError extends Error {
  constructor(readonly details: Record<string, unknown>) {
    super('Failed to update issue and failed to roll back synchronized config changes');
    this.name = 'IssueConfigRollbackError';
  }
}
/**
 * Request-level failure while preparing an issue implementation. The single
 * error-signaling convention for the implement path: helpers throw, and
 * sendImplementIssueError translates to an HTTP response in one place.
 */
class ImplementationRequestError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
    this.name = 'ImplementationRequestError';
  }
}
function buildConfigUpdatesFromIssueUpdate(issueUpdates: ReturnType<typeof buildIssueUpdate>): { agent_alias?: string | null; model_name?: string | null } {
  const configUpdates: { agent_alias?: string | null; model_name?: string | null } = {};
  if (issueUpdates.agent_alias !== undefined) configUpdates.agent_alias = issueUpdates.agent_alias;
  if (issueUpdates.model_name !== undefined) configUpdates.model_name = issueUpdates.model_name;
  return configUpdates;
}
function hasConfigUpdates(configUpdates: { agent_alias?: string | null; model_name?: string | null }): boolean {
  return configUpdates.agent_alias !== undefined || configUpdates.model_name !== undefined;
}
function buildUpdatedConfigState(
  currentIssue: Pick<PlanIssue, 'agent_alias' | 'model_name'>,
  configUpdates: { agent_alias?: string | null; model_name?: string | null }
): { agent_alias: string | null; model_name: string | null } {
  return {
    agent_alias: configUpdates.agent_alias !== undefined ? configUpdates.agent_alias ?? null : currentIssue.agent_alias ?? null,
    model_name: configUpdates.model_name !== undefined ? configUpdates.model_name ?? null : currentIssue.model_name ?? null
  };
}

async function rollbackIssueConfigUpdate(params: {
  draftId: string;
  issueNumber: number;
  repository: string;
  currentIssue: Pick<PlanIssue, 'agent_alias' | 'model_name'>;
  configUpdates: { agent_alias?: string | null; model_name?: string | null };
  logMessage: string;
  originalError: unknown;
}): Promise<void> {
  if (!hasConfigUpdates(params.configUpdates)) return;
  try {
    await updateIssueConfigWithRollback({
      draftId: params.draftId,
      issueNumber: params.issueNumber,
      repository: params.repository,
      currentIssue: buildUpdatedConfigState(params.currentIssue, params.configUpdates),
      updates: buildIssueConfigRollbackUpdates(params.currentIssue, params.configUpdates)
    });
  } catch (rollbackError) {
    if (rollbackError instanceof IssueConfigSyncReconciliationError) {
      throw rollbackError;
    }
    logger.error(
      {
        draftId: params.draftId,
        issueNumber: params.issueNumber,
        error: (rollbackError as Error).message,
        originalError: params.originalError instanceof Error ? params.originalError.message : String(params.originalError)
      },
      params.logMessage
    );
    throw new IssueConfigRollbackError({
      draftId: params.draftId,
      issueNumber: params.issueNumber,
      repository: params.repository,
      originalError: params.originalError instanceof Error ? params.originalError.message : String(params.originalError),
      rollbackError: rollbackError instanceof Error ? rollbackError.message : String(rollbackError)
    });
  }
}
async function persistNonConfigIssueUpdates(params: {
  draftId: string;
  issueNumber: number;
  issueUpdates: ReturnType<typeof buildIssueUpdate>;
}): Promise<PlanIssue | null> {
  const nonConfigUpdates = {
    status: params.issueUpdates.status,
    run_ultrafix: params.issueUpdates.run_ultrafix,
    ultrafix_goal: params.issueUpdates.ultrafix_goal,
    ultrafix_max_cycles: params.issueUpdates.ultrafix_max_cycles
  };
  const hasNonConfigUpdates = Object.values(nonConfigUpdates).some((value) => value !== undefined);
  return hasNonConfigUpdates
    ? updatePlanIssue(params.draftId, params.issueNumber, nonConfigUpdates)
    : getPlanIssue(params.draftId, params.issueNumber);
}
function sendIssueConfigSyncReconciliationError(res: Response, error: IssueConfigSyncReconciliationError): void {
  res.status(409).json({
    error: error.message,
    code: 'ISSUE_CONFIG_SYNC_RECONCILIATION_REQUIRED',
    details: error.details
  });
}
type ImplementationModel = { agent_alias: string; model_name: string };
interface ImplementIssueBody {
  repository?: unknown;
  /** Start despite preflight errors of an epic or auto-merge start; the acknowledgement is journaled. */
  acknowledgePreflight?: unknown;
  /** Per-task spend cap in USD for this implementation; 0 clears an earlier one. */
  max_cost_usd?: unknown;
  /** The plan spend ceiling in USD, stored on the plan before the start; null or 0 clears it. */
  maxPlanCostUsd?: unknown;
  useEpic?: unknown;
  autoMerge?: unknown;
  models?: unknown;
  agent_alias?: string;
  model_name?: string;
}
function validateImplementationModels(models: unknown): ImplementationModel[] | undefined {
  if (models === undefined) return undefined;
  const isModel = (entry: unknown): entry is ImplementationModel => (
    typeof entry === 'object' && entry !== null && !Array.isArray(entry) &&
    typeof (entry as Record<string, unknown>).agent_alias === 'string' &&
    typeof (entry as Record<string, unknown>).model_name === 'string'
  );
  if (!Array.isArray(models) || !models.every(isModel)) {
    throw new ImplementationRequestError(400, 'models must be an array of { agent_alias, model_name } objects');
  }
  return models;
}
function validateRequestedRepository(requestedRepository: unknown, repository: string): string | null {
  if (requestedRepository === undefined) return null;
  if (typeof requestedRepository !== 'string') {
    return 'repository must be an owner/repo string';
  }
  const requestedParts = parseProjectSlug(requestedRepository);
  if (!requestedParts) {
    return 'repository must be an owner/repo string';
  }
  const trimmedRepository = `${requestedParts.owner}/${requestedParts.repo}`;
  // GitHub owner/repo slugs are case-insensitive, so a stored "Owner/Repo"
  // must match a requested "owner/repo".
  return trimmedRepository.toLowerCase() === repository.toLowerCase()
    ? null
    : `Issue belongs to ${repository}, not ${trimmedRepository}`;
}
async function runIssueImplementation(params: ImplementIssueContext & {
  draftId: string;
  planIssue: PlanIssue;
  models?: ImplementationModel[];
}): Promise<unknown> {
  const { models } = params;
  if (models && models.length > 0) {
    return handleMultiAgentImplementation({ ...params, models });
  }
  return handleSingleAgentImplementation(params);
}

async function loadImplementationTarget(params: {
  deps: PlanIssueDeps;
  req: FlatRequest;
  draftId: string;
  issueNumber: number;
}): Promise<{
  userId: string;
  owner: string;
  repo: string;
  draft: Record<string, unknown>;
  contextConfig: ReturnType<typeof parseContextConfig>;
  implementationSettings: ReturnType<typeof parseImplementationSettingsOverrides>['settings'];
  body: ImplementIssueBody;
  models?: ImplementationModel[];
  planIssue: PlanIssue;
}> {
  const { deps, req, draftId, issueNumber } = params;
  const ownership = await deps.verifyOwnership(draftId, req.user!.id, ['user_id', 'repository', 'name', 'context_config', 'status']);
  if (!ownership.authorized) {
    throw new ImplementationRequestError(ownership.status ?? 403, ownership.error ?? 'Not authorized');
  }
  const draft = ownership.draft!;
  if (draft.status === 'executing') {
    throw new ImplementationRequestError(409, 'Wait for plan publication to finish before implementing issues.');
  }
  const repository = draft.repository as string;
  const repositoryParts = parseProjectSlug(repository);
  if (!repositoryParts) throw new ImplementationRequestError(400, 'Invalid repository format');
  const body = req.body as ImplementIssueBody;
  const repositorySlug = `${repositoryParts.owner}/${repositoryParts.repo}`;
  const requestedRepositoryError = validateRequestedRepository(body.repository, repositorySlug);
  if (requestedRepositoryError) throw new ImplementationRequestError(400, requestedRepositoryError);
  const models = validateImplementationModels(body.models);
  const contextConfig = parseContextConfig(draft.context_config);
  const { settings: implementationSettings, error: implementationSettingsError } = parseImplementationSettingsOverrides(body);
  if (implementationSettingsError) throw new ImplementationRequestError(400, implementationSettingsError);
  const planIssue = await getPlanIssue(draftId, issueNumber);
  if (!planIssue) throw new ImplementationRequestError(404, 'Issue not found in this plan');
  return {
    userId: req.user!.id,
    owner: repositoryParts.owner,
    repo: repositoryParts.repo,
    draft: draft as Record<string, unknown>,
    contextConfig,
    implementationSettings,
    body,
    models,
    planIssue
  };
}

async function implementLoadedIssue(params: {
  draftId: string;
  issueNumber: number;
  userId: string;
  owner: string;
  repo: string;
  draft: Record<string, unknown>;
  contextConfig: ReturnType<typeof parseContextConfig>;
  implementationSettings: ReturnType<typeof parseImplementationSettingsOverrides>['settings'];
  body: ImplementIssueBody;
  models?: ImplementationModel[];
  planIssue: PlanIssue;
  /** What is left of the plan spend ceiling, or null without one. */
  planBudgetUsd: number | null;
  baseBranch: string; start?: PlanStartContext;
}): Promise<unknown> {
  const { draftId, issueNumber, userId, owner, repo, draft, contextConfig, implementationSettings, body, models, planIssue } = params;
  const maxCostUsd = parseImplementationCostCap(body.max_cost_usd, message => new ImplementationRequestError(400, message));
  const durable = await tryReserveDurablePlanIssue({ owner, repo, userId, planIssue, selection: buildEffectivePlanIssue(planIssue, body),
    maxCostUsd, planBudgetUsd: params.planBudgetUsd, models, baseBranch: params.baseBranch, start: params.start, contextConfig, settings: resolveImplementationSettings(implementationSettings, contextConfig) });
  if (durable) return durable;
  const [issueForImplementation] = await persistEffectiveUltrafixSettings({ draftId, issues: [planIssue], contextConfig });
  const processingLabels = await loadPrimaryProcessingLabels();
  const implementLabel = processingLabels[0] || 'AI';
  const octokit = await getAuthenticatedOctokit();
  const { useEpic, autoMerge } = resolveImplementationSettings(implementationSettings, contextConfig);
  const correlationId = `implement-${draftId}-${issueNumber}`;
  const labelLogger = logger.withCorrelation(correlationId);
  const firstPendingIssue = await getPlanIssuesByDraftPaginated(draftId, { status: PlanIssueStatus.PENDING, page: 0, limit: 1 });
  const firstIssueNumber = firstPendingIssue.issues[0]?.issue_number ?? issueNumber;
  const epicLabelName = await resolveEpicLabel(useEpic, { draftId, owner, repo, draft, firstIssueNumber, contextConfig, correlationId, labelLogger });
  const context: ImplementIssueContext = {
    octokit, owner, repo, issueNumber, userId, implementLabel, epicLabelName, autoMerge: autoMerge as boolean, labelLogger
  };
  const effectivePlanIssue = buildEffectivePlanIssue(issueForImplementation, body);
  // Stored before the trigger label so whichever worker picks the issue up applies it.
  if (maxCostUsd !== undefined) await storeIssueCostCapOverride(`${owner}/${repo}`, issueNumber, maxCostUsd);
  // Under a plan spend ceiling the run is capped at the remaining plan budget when that is lower;
  // without one (null) a budget an earlier start of this issue stored is cleared.
  await storeIssuePlanBudget(`${owner}/${repo}`, issueNumber, params.planBudgetUsd);
  return runIssueImplementation({ ...context, draftId, planIssue: effectivePlanIssue, models });
}
export function sendImplementIssueError(res: Response, error: unknown): void {
  if (error instanceof ContextConfigParseError) { res.status(409).json({ error: error.message }); return; }
  if (sendPlanSpendCeilingError(res, error) || sendPlanPreflightError(res, error) || sendPlanBaseBranchError(res, error)) return;
  if (error instanceof ImplementationRequestError || error instanceof EpicQueueRequestError) {
    res.status(error.status).json({ error: error.message });
    return;
  }
  if (error instanceof Error && 'status' in error && typeof error.status === 'number' && error.name === 'DurablePlanIssueError') {
    res.status(error.status).json({ error: error.message });
    return;
  }
  console.error('Implement issue error:', error);
  res.status(500).json({ error: error instanceof Error ? error.message : 'Failed to implement issue' });
}

/**
 * Per-request useEpic/autoMerge/epicOnComplete overrides describe how this start runs; store them on the draft so
 * Planner Studio shows the most recent start's settings. The start already happened, so a failure only logs.
 */
async function recordStartedImplementationSettings(draftId: string, overrides: ImplementationSettingsOverrides): Promise<void> {
  if (overrides.useEpic === undefined && overrides.autoMerge === undefined && overrides.epicOnComplete === undefined) return;
  try {
    const { persistDraftExecutionSettings } = await import('./plannerExecutionSettings.js');
    await persistDraftExecutionSettings(db, draftId, overrides);
  } catch (error) {
    logger.warn({ draftId, err: error instanceof Error ? error.message : String(error) }, 'Failed to record execution settings for the started plan');
  }
}

const planStartContext = (req: FlatRequest): PlanStartContext => (req as FlatRequest & { planStart?: PlanStartContext }).planStart ?? {};

export function createImplementIssueHandler(deps: PlanIssueDeps, { enqueueEpics = true }: { enqueueEpics?: boolean } = {}) {
  return async function implementIssue(req: FlatRequest, res: Response): Promise<void> {
    const draftId = req.params.id;
    const issueNumber = parseInt(req.params.issueNumber, 10);
    if (Number.isNaN(issueNumber)) { res.status(400).json({ error: 'Invalid issue number' }); return; }
    // The admission of a start the waiting branch let through; a refused start gives it up.
    let admission = NO_START_ADMISSION;
    try {
      const target = await loadImplementationTarget({ deps, req, draftId, issueNumber });
      const expectedMode = await readIssueDispatchMode(db);
      if (expectedMode === 'transition') throw new ImplementationRequestError(503, 'Issue dispatch is paused for cutover');
      // The waiting branch (the public route only; MCP checked its own start): while a prerequisite plan has not
      // landed nothing starts, and the request is stored and replayed through this route when the last one lands.
      admission = enqueueEpics ? await sendWaitingImplementStart(req, res, draftId, issueNumber) : NO_START_ADMISSION;
      if (admission.sent) return;
      if (target.contextConfig?.pendingPublicationEpic || target.contextConfig?.pendingEpicSetup) throw new EpicQueueRequestError('Epic publication setup is unfinished. Resume or finalize the publication before implementing.');
      const { useEpic, autoMerge } = resolveImplementationSettings(target.implementationSettings, target.contextConfig);
      // A finalization policy belongs to an epic: refused before anything starts on a plan without one.
      if (epicOnCompleteRequiresEpic(target.implementationSettings.epicOnComplete, useEpic)) throw new ImplementationRequestError(400, EPIC_ON_COMPLETE_REQUIRES_EPIC);
      // epicExecution: sequential (default) or graph; maxParallel: a graph's in-flight limit.
      const scheduling = parseEpicScheduling(target.body as Record<string, unknown>, Boolean(useEpic), target.models?.length ?? 0);
      const repository = `${target.owner}/${target.repo}`;
      if (enqueueEpics && scheduling.mode !== 'graph') {
        const selected = db('plan_issues').where({ draft_id: draftId });
        if (useEpic || autoMerge) selected.where('status', PlanIssueStatus.PENDING);
        else selected.where('issue_number', issueNumber);
        const rows = await selected.select('depends_on_issues');
        if (rows.some(row => parseStoredExternalIssueRefs(row.depends_on_issues).length)) {
          throw new EpicQueueRequestError('Selected issues declare external prerequisites. Use graph epic execution so they cannot be bypassed.');
        }
      }
      const internal = planStartContext(req);
      // In durable mode this is a read-only routing snapshot; only the accepted parent may create the ref.
      const baseBranch = await preparePlanStartBaseBranch({ owner: target.owner, repo: target.repo, contextConfig: target.contextConfig,
        correlationId: `implement-${draftId}-${issueNumber}`, readOnly: expectedMode === 'durable', frozenBranch: internal.baseBranch });
      // The plan spend ceiling: stored when given, then checked once before anything is dispatched.
      const ceiling = await applyRequestPlanSpendCeiling(draftId, target.body.maxPlanCostUsd);
      const implement = (queue?: PlanStartContext['queue']) => implementLoadedIssue({ ...target, draftId, issueNumber, baseBranch,
        start: { expectedMode, ...internal, ...(queue && { queue }) }, planBudgetUsd: ceiling?.remainingUsd ?? null });
      const selectedHead = target.models?.[0] ?? buildEffectivePlanIssue(target.planIssue, target.body);
      // Only the unattended (epic or auto-merge) paths call it; one issue started by hand runs no preflight.
      const preflight = restStartPreflight({ draftId, repository, mode: useEpic ? scheduling.mode : 'auto-merge', body: target.body });
      const queued = { draftId, issueNumber, repository, contextConfig: target.contextConfig, implement, preflight: preflight.run,
        headSelection: selectedHead.agent_alias && selectedHead.model_name ? { agent_alias: selectedHead.agent_alias, model_name: selectedHead.model_name } : undefined };
      if (enqueueEpics) await assertConsistentWithRunningEpic(draftId, Boolean(useEpic));
      const result: unknown = enqueueEpics && useEpic ? await enqueueEpicImplementation({ ...queued, autoMerge, scheduling, dependencyRequest: planDependencyReadRequest(req, repository) })
        : enqueueEpics && autoMerge ? await enqueueAutoMergeImplementation(queued) : await implement();
      await recordStartedImplementationSettings(draftId, target.implementationSettings);
      res.json(await preflight.finish(withBaseBranch(result, baseBranch), req.user!.login || req.user!.id));
    } catch (error) {
      await admission.release();
      sendImplementIssueError(res, error);
    }
  };
}
export function createUpdateIssueHandler(deps: PlanIssueDeps) {
  return async function updateIssueHandler(req: FlatRequest, res: Response): Promise<void> {
    const draftId = req.params.id;
    const issueNumber = parseInt(req.params.issueNumber, 10);
    if (isNaN(issueNumber)) { res.status(400).json({ error: 'Invalid issue number' }); return; }
    try {
      const ownership = await deps.verifyOwnership(draftId, req.user!.id, ['user_id', 'repository']);
      if (!ownership.authorized) { res.status(ownership.status!).json({ error: ownership.error }); return; }
      const body = req.body as UpdateIssueRequestBody & { syncEpicLabels?: boolean };
      const requestValidationError = validateUpdateIssueRequest(body);
      if (requestValidationError) { res.status(400).json({ error: requestValidationError }); return; }
      const currentIssue = await getPlanIssue(draftId, issueNumber);
      if (!currentIssue) { res.status(404).json({ error: 'Issue not found in this plan' }); return; }
      const issueUpdates = buildIssueUpdate(body, {
        existingRunUltrafix: currentIssue.run_ultrafix,
      });
      const repository = ownership.draft!.repository as string;
      const configUpdates = buildConfigUpdatesFromIssueUpdate(issueUpdates);
      const shouldUpdateConfig = hasConfigUpdates(configUpdates);
      if (shouldUpdateConfig) {
        await updateIssueConfigWithRollback({ draftId, issueNumber, repository, currentIssue, updates: configUpdates });
        if (body.syncEpicLabels === true) {
          const { getEpicExecutionQueue } = await import('@propr/core');
          const queue = await getEpicExecutionQueue(draftId);
          if (!queue || queue.status !== 'active' || !queue.issues.includes(issueNumber)) throw new Error('Active epic queue is missing for selected issue');
          const draft = await db('task_drafts').where({ draft_id: draftId }).first('context_config');
          const context = parseContextConfig(draft?.context_config);
          if (typeof context?.epicLabel !== 'string') throw new Error('Epic branch selector is missing for queued issue');
          await syncQueuedEpicIssueSelectors({ draftId, repository, issueNumber, epicLabel: context.epicLabel,
            autoMerge: queue.autoMerge, selection: buildUpdatedConfigState(currentIssue, configUpdates) });
        }
      }
      let updated: PlanIssue | null;
      try {
        updated = await persistNonConfigIssueUpdates({ draftId, issueNumber, issueUpdates });
      } catch (error) {
        await rollbackIssueConfigUpdate({ draftId, issueNumber, repository, currentIssue, configUpdates, logMessage: 'Failed to roll back plan issue config after non-config update failure', originalError: error });
        throw error;
      }
      if (!updated) {
        await rollbackIssueConfigUpdate({ draftId, issueNumber, repository, currentIssue, configUpdates, logMessage: 'Failed to roll back plan issue config after update returned no issue', originalError: 'Issue not found in this plan' });
        res.status(404).json({ error: 'Issue not found in this plan' });
        return;
      }
      res.json(resolveIssueForResponse(updated));
    } catch (error) {
      if (error instanceof IssueConfigSyncReconciliationError) {
        sendIssueConfigSyncReconciliationError(res, error);
        return;
      }
      if (error instanceof IssueConfigRollbackError) {
        res.status(500).json({ error: error.message, code: 'ISSUE_CONFIG_ROLLBACK_FAILED', details: error.details });
        return;
      }
      console.error('Update issue error:', error);
      res.status(500).json({ error: 'Failed to update issue' });
    }
  };
}
