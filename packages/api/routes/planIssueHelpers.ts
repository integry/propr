import {
  getAuthenticatedOctokit,
  MODEL_INFO_MAP,
  safeAddLabel,
  safeRemoveLabel,
  safeUpdateLabels,
  logger,
  ensureEpicPR,
  updatePlanIssue, PlanIssueStatus, enqueueIssueDispatch, observeIssueDispatch, reserveIssueDispatch, publishIssueDispatch, abandonUnpublishedPlanDispatch,
  type DispatchObservation,
  AgentRegistry,
  resolvePlanIssueDefaultSelection,
  NoDefaultModelConfiguredError,
  toProprOpenCodeModelId,
  buildDynamicLlmLabel,
  buildAgentModelLlmLabel,
  getIssueQueue,
  generateCorrelationId,
  withRetry,
  retryConfigs,
  parseContextConfigRecord,
  ensureEpicTrackingIssue
} from '@propr/core';
import { agentSupportsSavedModel, currentAntigravityModel, currentOpenCodeModel, retiredOpenCodeModelLabel } from '@propr/shared';

export interface ImplementIssueContext {
  octokit: Awaited<ReturnType<typeof getAuthenticatedOctokit>>;
  owner: string;
  repo: string;
  issueNumber: number;
  userId: string;
  implementLabel: string;
  epicLabelName: string | null;
  autoMerge: boolean;
  labelLogger: ReturnType<typeof logger.withCorrelation>;
}

export interface MultiAgentParams extends ImplementIssueContext {
  draftId: string;
  planIssue: { agent_alias: string | null; model_name: string | null };
  models: Array<{ agent_alias: string; model_name: string }>;
}

export interface SingleAgentParams extends ImplementIssueContext {
  draftId: string;
  planIssue: { agent_alias: string | null; model_name: string | null };
}

export interface EpicPRParams {
  owner: string;
  repo: string;
  planName: string;
  issueNumber: number;
  baseBranch?: string;
  /** Issues in the plan, for the new epic PR's `○ 0/N` title slot. */
  issueCount?: number;
  correlationId: string;
  labelLogger: ReturnType<typeof logger.withCorrelation>;
}

export async function enqueueIssueImplementationJob(params: {
  owner: string;
  repo: string;
  issueNumber: number;
  userId: string;
  triggeringLabel: string;
  correlationId?: string;
  retryRequesterId?: string;
  retryCommentId?: number;
  retryPublishedAt?: number;
  dispatchSnapshot?: DispatchObservation;
}): Promise<string> {
  const { owner, repo, issueNumber, userId, triggeringLabel } = params;
  const queue = await getIssueQueue();
  const { row } = await enqueueIssueDispatch({
    repoOwner: owner,
    repoName: repo,
    number: issueNumber,
    userId,
    triggeringLabel,
    ...(params.retryRequesterId ? { retryRequesterId: params.retryRequesterId } : {}),
    ...(params.retryCommentId ? { retryCommentId: params.retryCommentId } : {}),
    ...(params.retryPublishedAt ? { retryPublishedAt: params.retryPublishedAt } : {}),
    correlationId: params.correlationId || generateCorrelationId()
  }, queue, undefined, params.dispatchSnapshot);
  if (params.retryCommentId && JSON.parse(row.payload).retryCommentId !== params.retryCommentId) {
    throw new Error(`Another dispatch already owns issue #${issueNumber}`);
  }
  return row.dispatch_id;
}

async function publishImplementationLabels(params: {
  octokit: ImplementIssueContext['octokit'];
  owner: string;
  repo: string;
  issueNumber: number;
  implementLabel: string;
  userId: string;
  plan: { draftId: string; selection: { agent_alias: string | null; model_name: string | null } };
  labelsToRemove: string[];
  labelsToAdd: string[];
  labelLogger: ImplementIssueContext['labelLogger'];
}): Promise<boolean> {
  const { octokit, owner, repo, issueNumber, implementLabel, labelsToRemove, labelsToAdd, labelLogger } = params;
  const context = { octokit, owner, repo, issueNumber, logger: labelLogger };

  const data = { repoOwner: owner, repoName: repo, number: issueNumber, userId: params.userId,
    triggeringLabel: implementLabel, correlationId: generateCorrelationId() };
  const queue = await getIssueQueue();
  const observed = await observeIssueDispatch(data, queue);
  if (observed?.state === 'queued') return false;
  if (observed?.state === 'pending' && observed.publication_ready) {
    await publishIssueDispatch(observed, queue);
    return false;
  }

  if (!await safeRemoveLabel(context, implementLabel)) {
    throw new Error(`Failed to suspend '${implementLabel}' while updating implementation labels`);
  }

  const selectorUpdate = await safeUpdateLabels(
    context,
    labelsToRemove.filter(label => label !== implementLabel),
    labelsToAdd.filter(label => label !== implementLabel)
  );
  if (!selectorUpdate.success) {
    throw new Error(`Failed to update implementation labels: ${selectorUpdate.errors.join('; ')}`);
  }

  const { row, publishable } = await reserveIssueDispatch(data, observed, undefined, params.plan.draftId);
  if (!publishable) return false;
  if (!await safeAddLabel(context, implementLabel)) {
    await abandonUnpublishedPlanDispatch(row);
    throw new Error(`Failed to publish '${implementLabel}' after updating implementation labels`);
  }
  try { await publishIssueDispatch(row, queue); }
  catch (error) { labelLogger.warn({ error }, 'Labeled issue has a pending dispatch for webhook or poll recovery'); }
  await updatePlanIssue(params.plan.draftId, issueNumber,
    { ...params.plan.selection, status: PlanIssueStatus.PROCESSING }, row.dispatch_id);
  return true;
}

/**
 * Gets the LLM GitHub label for a given model name.
 * Falls back to the default agent's model if model_name is null.
 */
export async function getLlmLabel(modelName: string | null, agentAlias?: string | null): Promise<string | null> {
  let effectiveModel = modelName;
  let effectiveAgentAlias = agentAlias;
  if (!effectiveModel) {
    const selection = await resolvePlanIssueDefaultSelection();
    effectiveModel = selection.model_name;
    effectiveAgentAlias = effectiveAgentAlias || selection.agent_alias;
  }
  if (!effectiveModel) throw new NoDefaultModelConfiguredError();
  // A saved retired Antigravity or OpenCode model is labelled with the model it now runs on.
  effectiveModel = currentOpenCodeModel(currentAntigravityModel(effectiveModel));
  const modelInfo = MODEL_INFO_MAP[effectiveModel];
  if (modelInfo?.githubLabel && !effectiveAgentAlias) return modelInfo.githubLabel;

  try {
    const registry = AgentRegistry.getInstance();
    await registry.ensureInitialized();

    let agent = effectiveAgentAlias ? registry.getAgentByAlias(effectiveAgentAlias) : undefined;
    if (!agent) {
      agent = registry.getAllAgents().find(a =>
        a.config.supportedModels.some(model => {
          if (model.toLowerCase() === effectiveModel.toLowerCase()) return true;
          return a.config.type === 'opencode' && model.toLowerCase() === toProprOpenCodeModelId(effectiveModel).toLowerCase();
        }) || agentSupportsSavedModel(a.config, effectiveModel)
      );
    }

    if (!agent) return modelInfo?.githubLabel || null;

    const labelModel = agent.config.type === 'opencode' ? toProprOpenCodeModelId(effectiveModel) : effectiveModel;
    const modelSupported = agent.config.supportedModels.some(m =>
      m.toLowerCase() === labelModel.toLowerCase() || m.toLowerCase() === effectiveModel.toLowerCase()
    ) || agentSupportsSavedModel(agent.config, effectiveModel);
    if (!modelSupported) {
      logger.warn({ agentAlias: agent.config.alias, model: labelModel }, 'Agent does not support the specified model, skipping label');
      return null;
    }
    if (modelInfo?.githubLabel) {
      return buildAgentModelLlmLabel(agent.config.type, agent.config.alias, modelInfo);
    }
    return buildDynamicLlmLabel(agent.config.alias, labelModel);
  } catch (err) {
    logger.warn({ modelName: effectiveModel, error: (err as Error).message }, 'Failed to resolve LLM label');
    return null;
  }
}

/**
 * Gets every LLM label an issue may already carry for a saved selection: the
 * current label, plus the label a retired OpenCode model was published under
 * before it was retired, which still dispatches to its successor.
 */
export async function getAttachedLlmLabels(modelName: string | null, agentAlias?: string | null): Promise<string[]> {
  const labels = new Set<string>();
  const label = await getLlmLabel(modelName, agentAlias);
  if (label) labels.add(label);
  const retired = modelName ? retiredOpenCodeModelLabel(modelName) : undefined;
  if (retired) {
    labels.add(retired.githubLabel);
    if (agentAlias) labels.add(buildAgentModelLlmLabel('opencode', agentAlias, retired));
  }
  return Array.from(labels);
}

export async function handleMultiAgentImplementation(params: MultiAgentParams): Promise<{
  success: boolean;
  message: string;
  autoMergeEnabled: boolean;
  epicLabel: string | null;
}> {
  const { octokit, owner, repo, issueNumber, implementLabel, epicLabelName, autoMerge, labelLogger, draftId, planIssue, models } = params;

  const oldLlmLabels = await getAttachedLlmLabels(planIssue.model_name, planIssue.agent_alias);
  const newLlmLabels = new Set<string>();
  for (const m of models) {
    const label = await getLlmLabel(m.model_name, m.agent_alias);
    if (label) newLlmLabels.add(label);
  }

  const labelsToRemove = [`${implementLabel}-processing`, `${implementLabel}-done`];
  labelsToRemove.push(...oldLlmLabels.filter(label => !newLlmLabels.has(label)));
  const labelsToAdd = Array.from(newLlmLabels);

  if (epicLabelName) {
    labelsToAdd.push(epicLabelName);
  }

  if (autoMerge) {
    labelsToAdd.push('auto-merge');
  }

  const published = await publishImplementationLabels({
    octokit, owner, repo, issueNumber, implementLabel, labelsToRemove, labelsToAdd, labelLogger,
    userId: params.userId, plan: { draftId, selection: { agent_alias: models[0].agent_alias, model_name: models[0].model_name } }
  });

  const labelList = Array.from(newLlmLabels).map(l => `'${l}'`).join(', ');
  const autoMergeNote = autoMerge ? ' with auto-merge enabled' : '';

  return {
    success: true,
    message: !published ? `Issue #${issueNumber} is already queued.` : `Added '${implementLabel}' and ${labelList} labels to issue #${issueNumber} (${models.length} agents assigned)${autoMergeNote}`,
    autoMergeEnabled: autoMerge,
    epicLabel: epicLabelName
  };
}

export async function handleSingleAgentImplementation(params: SingleAgentParams): Promise<{
  success: boolean;
  message: string;
  autoMergeEnabled: boolean;
  epicLabel: string | null;
}> {
  const { octokit, owner, repo, issueNumber, implementLabel, epicLabelName, autoMerge, labelLogger, draftId, planIssue } = params;

  const llmLabel = await getLlmLabel(planIssue.model_name, planIssue.agent_alias);
  const labelsToAdd = llmLabel ? [llmLabel] : [];

  if (epicLabelName) {
    labelsToAdd.push(epicLabelName);
  }

  if (autoMerge) {
    labelsToAdd.push('auto-merge');
  }

  const published = await publishImplementationLabels({
    octokit,
    owner,
    repo,
    issueNumber,
    implementLabel,
    labelsToRemove: [`${implementLabel}-processing`, `${implementLabel}-done`],
    labelsToAdd,
    plan: { draftId, selection: { agent_alias: planIssue.agent_alias, model_name: planIssue.model_name } }, userId: params.userId,
    labelLogger
  });

  const autoMergeNote = autoMerge ? ' with auto-merge enabled' : '';
  const labelMessage = llmLabel
    ? `Added '${implementLabel}' and '${llmLabel}' labels to issue #${issueNumber}${autoMergeNote}`
    : `Added '${implementLabel}' label to issue #${issueNumber}${autoMergeNote}`;

  return {
    success: true,
    message: published ? labelMessage : `Issue #${issueNumber} is already queued.`,
    autoMergeEnabled: autoMerge,
    epicLabel: epicLabelName
  };
}

/** Creates (or finds) the epic PR; its number is null while the epic branch has no commits yet. */
export async function handleEpicPRCreation(params: EpicPRParams): Promise<{ labelName: string; prNumber: number | null }> {
  const { owner, repo, planName, issueNumber, baseBranch, issueCount, correlationId, labelLogger } = params;

  labelLogger.info({ owner, repo, planName, issueNumber, baseBranch }, 'Creating Epic PR for implementation');

  // Retry on failure and throw if it ultimately fails. We must NOT silently
  // continue without an epic label: doing so makes the child PR target the
  // default branch with auto-merge enabled, sending changes straight to the
  // base branch instead of aggregating them under the epic.
  const epicResult = await withRetry(
    async () => {
      const result = await ensureEpicPR({
        owner,
        repoName: repo,
        firstIssueId: issueNumber,
        planName,
        baseBranch,
        issueCount,
        correlationId
      });
      if (!result.success || !result.labelName) {
        throw new Error(result.error || 'Epic PR creation did not return a label');
      }
      return result;
    },
    retryConfigs.githubApi,
    `ensure_epic_pr_${owner}_${repo}_${issueNumber}`
  );

  labelLogger.info({ epicLabelName: epicResult.labelName, prNumber: epicResult.prNumber }, 'Epic PR created successfully');
  return { labelName: epicResult.labelName!, prNumber: epicResult.prNumber ?? null };
}

export interface GetOrCreateEpicLabelParams {
  draftId: string;
  owner: string;
  repo: string;
  planName: string;
  firstIssueNumber: number;
  contextConfig: Record<string, unknown> | null;
  correlationId: string;
  labelLogger: ReturnType<typeof logger.withCorrelation>;
  db: typeof import('@propr/core').db;
}

/** Issues of the plan an epic counts (issues closed without a merge are not counted); undefined when unknown. */
async function countPlannedIssues(
  database: GetOrCreateEpicLabelParams['db'], draftId: string, labelLogger: ReturnType<typeof logger.withCorrelation>,
): Promise<number | undefined> {
  if (!database) return undefined;
  try {
    const rows: Array<{ status: string }> = await database('plan_issues').where({ draft_id: draftId }).select('status');
    return rows.filter(row => row.status !== 'closed').length || undefined;
  } catch (error) {
    labelLogger.debug({ draftId, error: (error as Error).message }, 'Could not count the plan issues for the epic title');
    return undefined;
  }
}

/**
 * Gets the existing epic label from context_config or creates a new one if needed.
 * Stores the epic label back to context_config for reuse by subsequent issues.
 */
export async function getOrCreateEpicLabel(params: GetOrCreateEpicLabelParams): Promise<string | null> {
  const { draftId, owner, repo, planName, firstIssueNumber, contextConfig, correlationId, labelLogger, db } = params;

  // Check if epic label already exists in context_config
  if (contextConfig?.epicLabel && typeof contextConfig.epicLabel === 'string') {
    labelLogger.info({ epicLabel: contextConfig.epicLabel }, 'Using existing epic label from draft');
    // A start after the epic was set up (another issue, a retry) creates the tracking issue only if
    // the plan has none yet; the stored number is the once-guard.
    await setUpEpicTrackingIssue(params);
    return contextConfig.epicLabel;
  }

  // Create new epic PR and label. Fork from the draft's configured base branch
  // when set; ensureEpicPR falls back to the repository's actual default branch
  // (not a hardcoded 'main') when it isn't.
  const configuredBaseBranch = typeof contextConfig?.baseBranch === 'string' && contextConfig.baseBranch
    ? contextConfig.baseBranch
    : undefined;
  const { labelName: epicLabelName, prNumber: epicPrNumber } = await handleEpicPRCreation({
    owner,
    repo,
    planName,
    issueNumber: firstIssueNumber,
    baseBranch: configuredBaseBranch,
    issueCount: await countPlannedIssues(db, draftId, labelLogger),
    correlationId,
    labelLogger
  });

  // Store the epic label in context_config for reuse
  if (epicLabelName && db) {
    try {
      // Merged into the stored configuration, not the caller's earlier snapshot: settings saved since
      // (such as a plan spend ceiling a start just stored) must survive. The epic PR number lets the
      // plan spend attribute work on the epic PR without a GitHub call.
      await db.transaction(async trx => {
        const stored = await trx('task_drafts').where({ draft_id: draftId }).forUpdate().first('context_config');
        if (!stored) return;
        const updatedConfig = { ...parseContextConfigRecord(stored.context_config), epicLabel: epicLabelName, ...(epicPrNumber ? { epicPrNumber } : {}) };
        await trx('task_drafts')
          .where({ draft_id: draftId })
          .update({
            context_config: JSON.stringify(updatedConfig),
            updated_at: trx.fn.now()
          });
      });
      labelLogger.info({ draftId, epicLabel: epicLabelName }, 'Stored epic label in draft context_config');
    } catch (err) {
      labelLogger.warn({ error: (err as Error).message }, 'Failed to store epic label in context_config');
    }
  }

  await setUpEpicTrackingIssue(params);
  return epicLabelName;
}

/**
 * Creates the plan's GitHub tracking issue when `epic_tracking_issue_enabled` is on and the plan
 * has none yet. Best effort: a failure is logged and the plan starts without one.
 */
async function setUpEpicTrackingIssue(params: GetOrCreateEpicLabelParams): Promise<void> {
  if (!params.db) return;
  await ensureEpicTrackingIssue(
    { draftId: params.draftId, owner: params.owner, repo: params.repo },
    { database: params.db, log: params.labelLogger }
  );
}
