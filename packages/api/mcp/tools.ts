/* eslint-disable max-lines -- MCP tool registration stays centralized so authorization and dispatch remain auditable */
import { assertPlannerCancellationIdentity, cancellationTarget, cancellationOutcome, trackCancellation, trackExecution } from './operationTracking.js';
import { z } from 'zod';
import packageInfo from '../package.json' with { type: 'json' };
import type { Knex } from 'knex';
import type { Queue } from 'bullmq';
import type { RedisClientType } from 'redis';
import { agentSupportsSavedModel, EPIC_ON_COMPLETE_REQUIRES_EPIC, EPIC_ON_COMPLETE_VALUES, resolveEpicOnComplete, type EpicOnComplete, parseDependsOnIssues, parseTaskAssignmentFilter, parseUnresolvedDependsOn, type InstancePermission } from '@propr/shared';
import {
  DEFAULT_GOAL_CHECKPOINT_INTERVAL_MINUTES, GOAL_BASE_BRANCH_MAX_LENGTH, GOAL_LAUNCH_STRATEGIES, MAX_GOAL_CHECKPOINT_INTERVAL_MINUTES,
  MAX_GOAL_PARALLEL_TASKS, MIN_GOAL_CHECKPOINT_INTERVAL_MINUTES, MIN_GOAL_PARALLEL_TASKS, validateGoalCheckpointInterval,
} from '@propr/shared';
import type { AgentRunAdmissionSnapshot, AgentRuntimeCapabilityReport, FileChangesData, RunnerStatusService } from '@propr/core';
import { readGitHubTokenScopes, type EpicExternalBlocker, type EpicExecutionQueue, readIssueDispatchMode, loadAgents, loadRoutableAgents, loadMonitoredReposRaw, readBackPlanDependencyLinks, createEpicExecutionQueue, getEpicExecutionQueue, summarizeEpicQueue, readyEpicExecutionQueue, cancelEpicExecutionQueue, cancelUnstartedEpicExecutionQueue, withdrawUnstartedEpicExecutionQueue, gateWaitingPlanStart } from '@propr/core';
import { createPlannerRoutes } from '../routes/plannerRoutes.js';
import { parseExistingExecutionConfig, persistDraftExecutionSettings } from '../routes/plannerExecutionSettings.js';
import { establishPlanEpic } from '../routes/planIssueEpicQueue.js';
import { createGoalRoutes } from '../routes/goalRoutes.js';
import type { createTaskSubmissionRoutes } from '../routes/taskSubmissionRoutes.js';
import type { ReadinessEvaluator } from '../routes/pullRequestReadinessRoutes.js';
import type { FollowupHandoffRouteDeps } from '../routes/followupHandoffRoutes.js';
import { createTaskRoutes } from '../routes/taskRoutes.js';
import { createDockerRoutes, stopTaskExecution } from '../routes/dockerRoutes.js';
import { createFileChangesRoutes } from '../routes/fileChangesRoutes.js';
import { createRepoTodoRoutes } from '../routes/repoTodoRoutes.js';
import { createRepositoryScopeResolver } from '../repositoryScope.js';
import { createNotificationRoutes } from '../routes/notificationRoutes.js';
import { createConfigRoutes } from '../routes/configRoutes.js';
import { createAgentRuntimeRoutes } from '../routes/agentRuntimeRoutes.js';
import { McpError, requireExactlyOne, type McpScope } from './config.js';
import type { McpErrorEnvelope } from './errorEnvelope.js';
import { McpPolicy, type McpPrincipal } from './policy.js';
import { McpOperations, type OperationResult, type Operation } from './operations.js';
import { syncLifecycle } from './operationLifecycle.js';
import { callWorkflow, type WorkflowHandler } from './adapter.js';
import { addTaskSubmissionTools, trackTaskSubmission } from './toolsTaskSubmissions.js';
import { addPlanningTools } from './toolsPlanning.js';
import { planEpicDispatch, type EpicDispatch } from './epicDispatchPolicy.js';
import type { checkScopedAgentToken } from '../services/scopedTokenPreflight.js';
import { requirePlanScopedToken, addScopedTokenPreflightTool } from './scopedTokenPreflight.js';
import { implementPlanPreflight } from './implementPlanPreflight.js';
import { implementPlanSpendCeiling, maxPlanCostUsdSchema } from './implementPlanSpendCeiling.js';
import { clearUnstartedReceipts, claimSelectedIssues, releaseRefusedDurableClaims } from './implementPlanDispatchReceipts.js';
import { implementPlanBaseBranch } from './implementPlanBaseBranch.js';
import { describeLinkedPlans, visiblePrerequisites } from './planPrerequisiteVisibility.js';
import type { PlanPreflightOutcome } from '../routes/planPreflightGate.js';
import { addPullRequestTools } from './toolsPullRequests.js';
import { addContextTools, assertRelativePath } from './toolsContext.js';
import { addAdministrationTools } from './toolsAdministration.js';
import { addPluginTools } from './toolsPlugins.js';
import { addMaintenanceTools } from './toolsMaintenance.js';
import { addArtifactTools } from './toolsArtifacts.js';
import { addManagementTools } from './toolsManagement.js';
import { addNotificationTools } from './toolsNotifications.js';
import { addActivityTools } from './toolsActivity.js';
import { addAdmissionTools } from './toolsAdmission.js';
import { addRunnerTools } from './toolsRunners.js';
import { addWorkOverviewTools } from './toolsWorkOverview.js';
import { addStatsTools } from './toolsStats.js';
import { addDocsTools } from './toolsDocs.js';
import { addGoalWaitTools } from './toolsGoalWait.js';
import { addRepositoryEventTools } from './toolsRepositoryEvents.js';
import { getDocsMetadata } from './docsIndex.js';
import { summarizeGoal } from './listSummaries.js';
import { markMergedPullRequests, markMergedListPullRequests } from '../services/pullRequestMergeState.js';
import { applyGoalLifecycleFilter, inspectGoalDetail } from '../services/goalReadProjection.js';
import { getAgentActivity } from './agentActivity.js';
import { GOAL_DETAIL_COLUMNS, goalInputPage, taskDetail, type GoalDetailRow } from './goalTaskDetail.js';
import { goalAttentionSummary, listGoalsNeedingAttention } from '../services/goalAttention.js';
import { queryTaskSummaries } from './taskListing.js';
import { taskLineage } from '../routes/taskAttemptLineage.js';
import { resolveAssigneeSelection, selectsNothing } from '../routes/taskAssignees.js';
import { addVisualPreviewTools, type VisualPreviewToolServices } from './toolsPreviews.js';
import { ultrafixRoleOptions } from '@propr/shared';
import { ultrafixRoleShape, resolveUltrafixGoal, ultrafixGoalSchema, ultrafixValidationSchema } from './ultrafix.js';
import { addImprovementTools, expireStaleImprovements, type RepoImprovementsToolServices } from './toolsImprovements.js';
import { addAutomationRunTools, trackAutomationRunOperation, type AutomationRunToolServices } from './toolsAutomations.js';

export { applyTaskVisibility } from './taskListing.js';

export const repositorySchema = z.string().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/).max(255);
export const idSchema = z.string().min(1).max(255);
export const textSchema = z.string().min(1).max(65536);
export const pageShape = { offset: z.number().int().min(0).max(100000).default(0), limit: z.number().int().min(1).max(100).default(20) };
export const mutationShape = { idempotencyKey: z.string().regex(/^[\w.-]{8,128}$/) };
export const planShape = { repository: repositorySchema, planId: z.uuid() };
/** MCP view of the shared goal creation contract; the goal route re-validates with the same rules. */
export const createGoalSchema = z.object({
  ...mutationShape, repository: repositorySchema, objective: textSchema, agentId: idSchema, model: idSchema,
  launchStrategy: z.enum(GOAL_LAUNCH_STRATEGIES),
  baseBranch: z.string().min(1).max(GOAL_BASE_BRANCH_MAX_LENGTH).optional(),
  // Omitted stays 1 so existing receipts and idempotent retries keep their payload identity.
  maxParallelTasks: z.number().int().min(MIN_GOAL_PARALLEL_TASKS).max(MAX_GOAL_PARALLEL_TASKS).default(1),
  checkpointIntervalMinutes: z.number().int().min(MIN_GOAL_CHECKPOINT_INTERVAL_MINUTES).max(MAX_GOAL_CHECKPOINT_INTERVAL_MINUTES).optional()
    .describe('Direct goals only.'),
  ultrafix: z.boolean().default(false).describe('Run Ultrafix before delivering the draft PR. Never merges.'),
}).strict().refine(args => validateGoalCheckpointInterval(args) === null, {
  message: 'checkpointIntervalMinutes only applies to direct goals', path: ['checkpointIntervalMinutes'],
});
export const goalShape = { repository: repositorySchema, goalId: z.uuid() };
export const taskShape = { repository: repositorySchema, taskId: idSchema };
const agentActivitySchema = z.object({
  repository: repositorySchema,
  goalId: z.uuid().optional(),
  taskId: idSchema.optional(),
  includeReasoningSummaries: z.boolean().default(false).describe('Include Codex app-server reasoning summaries as compact narration. Raw reasoning remains excluded.'),
  ...pageShape,
}).strict();
export type Args = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any -- Zod validates each concrete tool schema before dispatch
/** `signal` aborts when the MCP request is cancelled or its HTTP connection closes. */
export interface ToolContext { principal: McpPrincipal; args: Args; operationId?: string; signal?: AbortSignal }
export interface McpTool {
  name: string; description: string; scope: McpScope; schema: z.ZodObject; readOnly?: boolean;
  permission?: InstancePermission;
  /** `optional` opts one arm of an exactly-one-of schema out of the target check; the default fails closed. */
  target?: { table: string; column: string; arg: string; owner?: string; optional?: boolean };
  /**
   * Cross-argument rules (exactly one of two arguments). Kept out of `schema`:
   * the protocol SDK answers its own schema failures with plain text, while a
   * rule raised here gets the INVALID_INPUT error envelope like any tool error.
   */
  validate?: (args: Args) => void;
  /** Tool-specific authorization checked before dispatch, so a denial never records a mutation receipt. */
  authorize?: (context: Pick<ToolContext, 'principal' | 'args'>) => Promise<void>;
  run:  (context: ToolContext) => Promise<OperationResult>;
}
export interface ToolDeps { db: Knex; taskQueue: Queue; redisClient: RedisClientType; runtimeBuildQueue: Queue; policy: McpPolicy; scopedTokenPreflight?: typeof checkScopedAgentToken; /** Follow-up handoff recovery entry points; the real worker module unless a test injects stubs. */ followupHandoffs?: FollowupHandoffRouteDeps; taskSubmissionServices?: Parameters<typeof createTaskSubmissionRoutes>[0]['services']; goalServices?: Omit<Parameters<typeof createGoalRoutes>[0], 'db' | 'taskQueue' | 'redisClient'>; visualPreviews?: VisualPreviewToolServices; repoImprovements?: RepoImprovementsToolServices; automationRuns?: AutomationRunToolServices; /** @deprecated Use automationRuns. */ agentRuns?: AutomationRunToolServices; /** Readiness evaluator; core's evaluatePullRequestReadiness unless a test injects one. */ pullRequestReadiness?: ReadinessEvaluator ; /** Test hook for get_agent_run_admission; the core snapshot otherwise. */ agentRunAdmissionSnapshot?: () => Promise<AgentRunAdmissionSnapshot>; /** Test hook for the admission report's runtime section; the core capability report otherwise. */ agentRuntimeCapabilityReport?: () => Promise<AgentRuntimeCapabilityReport>; /** Test hook for the runner tools and the admission report's runner rows; this process's shared runner read model otherwise. */ runnerOperations?: RunnerStatusService }
export const ok = (data: unknown): OperationResult => ({ status: 200, data });

export { markMergedPullRequests, markMergedListPullRequests };

export const listScopeShape = {
  repository: repositorySchema.optional().describe('Exact repository handle. Omit to list across every repository in this grant.'),
  state: z.enum(['active', 'completed', 'failed', 'all']).default('all').describe('active covers everything that has not reached a terminal result yet.'),
};

/** Plan lifecycle statuses this backend persists on a draft, mirroring the shared `DraftStatus` union. */
export const PLAN_STATUSES = ['draft', 'generating', 'refining', 'review', 'approved', 'executed', 'executing', 'pr_created', 'merged', 'failed'] as const;
/** A plan is done when every published issue merged, or when the plan itself failed. */
export const TERMINAL_PLAN_STATUSES = ['merged', 'failed'] as const;
/** Idle plans and plans in a terminal status may be deleted; busy plans and in-flight published plans may not. */
export const DELETABLE_PLAN_STATUSES = ['draft', 'review', 'approved', ...TERMINAL_PLAN_STATUSES] as const;
/** The plan counterpart of `listScopeShape.state`, declared the same way so both filters behave alike. */
export const planScopeShape = {
  status: z.enum(['active', ...PLAN_STATUSES, 'all']).default('all').describe('active covers every plan that has not reached a terminal status (merged or failed).'),
};

/** Scope a list query to one exact repository, or to the granted repositories when none was given. */
function scopeRepositories(query: Knex.QueryBuilder, column: string, repository: string | undefined, granted: string[] | null): void {
  if (repository) query.where(column, repository);
  else query.whereIn(column, granted ?? []);
}

async function refreshPlanOperationTarget({ db, row, receipt, principal, result, continuation }: {
  db: ToolDeps['db']; row: Operation; receipt: ReturnType<McpOperations['project']>; principal: McpPrincipal;
  result: Record<string, unknown>; continuation: Record<string, unknown>;
}): Promise<void> {
  const columns = ['status', 'paused', 'mcp_revision'];
  if (['refine_plan', 'peer_review_plan'].includes(row.tool)) columns.push('refinement_result');
  receipt.targetState = await db('task_drafts')
    .where({ draft_id: continuation.planId, user_id: principal.user.id }).first(...columns);
  if (row.tool === 'peer_review_plan' && receipt.targetState && typeof result.runId === 'string') {
    const stopped = await db('mcp_records').where({ kind: 'planner_stop', id: result.runId }).first('value');
    const proof = stopped ? JSON.parse(stopped.value) : undefined;
    receipt.targetState = { ...receipt.targetState as Record<string, unknown>, peerReviewStopped: proof?.draftId === continuation.planId && proof?.runId === result.runId };
  }
}

export function createToolCatalog(deps: ToolDeps): McpTool[] {
  const { db, taskQueue, redisClient, policy } = deps;
  const tools: McpTool[] = [];
  // MCP claims its selected queue atomically with execution receipts before invoking the head handler.
  const planner = createPlannerRoutes({ db, enqueueEpics: false });
  const goals = createGoalRoutes({ ...deps.goalServices, db, taskQueue, redisClient });
  const tasks = createTaskRoutes({ db, taskQueue });
  const docker = createDockerRoutes({ redisClient, stopTaskExecution: (id, options) => stopTaskExecution(id, { ...options, exactTaskId: true }) });
  const changes = createFileChangesRoutes({ db, normalizeJobReferences: false, redisClient, taskQueue });
  // Dispatch already proved the caller's repository access with the grant's verified GitHub
  // client (toolExecution's policy.repository), so the route only resolves the configured spelling.
  const todos = createRepoTodoRoutes({ repositoryScope: createRepositoryScopeResolver({ checksGitHubAccess: () => false }) });
  const notifications = createNotificationRoutes({ webPushDispatcherConfigured: false });
  const config = createConfigRoutes({ redisClient });
  const runtime = createAgentRuntimeRoutes({ getRuntimeBuildQueue: () => deps.runtimeBuildQueue });
  tools.push({ name: 'get_connection', description: 'Get identity, stable instance, scopes, effective tools, version, bundled docs and browser setup links.', scope: 'read', readOnly: true, schema: z.object({}).strict(), run: async ({ principal }) => ok({
    identity: { id: principal.user.id, username: principal.user.username }, instanceId: policy.config.instanceId,
    scopes: principal.scopes, permissions: principal.authorization.permissions, repositories: principal.grant.repositories,
    version: packageInfo.version, connectContractVersion: 'propr-connect-mcp/1', resource: principal.grant.resource, protocolVersions: ['2026-07-28', '2025-11-25'],
    docs: await getDocsMetadata(),
    capabilities: tools.filter(tool => principal.scopes.includes(tool.scope) && (!tool.permission || principal.authorization.permissions.includes(tool.permission))).map(tool => tool.name),
    connectedAppsUrl: principal.grant.membershipSource === 'connect' ? 'https://connect.propr.dev/connected-apps' : `${policy.config.origin}/mcp/apps`, setupUrl: `${process.env.FRONTEND_URL || policy.config.origin}/settings`,
    limitations: ['Deployment/release uses the existing operator CLI; no deployment backend is exposed by this instance.', 'Voice availability depends on the host.', 'Cancellation requests may take time to stop running work.'],
  }) });
  tools.push({ name: 'get_setup_status', description: 'Read MCP setup and credential status, with browser links for secret entry.', scope: 'read', readOnly: true, schema: z.object({}).strict(), run: async ({ principal }) => ok({
    mcpEnabled: true, directOAuth: true, connectTrustEnabled: !!policy.config.connect, instanceId: policy.config.instanceId,
    githubCredential: principal.user.accessToken ? 'available' : 'browser_login_required',
    resource: principal.grant.resource,
    links: { connectedApps: principal.grant.membershipSource === 'connect' ? 'https://connect.propr.dev/connected-apps' : `${policy.config.origin}/mcp/apps`, signIn: `${policy.config.origin}/api/auth/github`, settings: `${process.env.FRONTEND_URL || policy.config.origin}/settings` },
  }) });
  const accessibleRepositories = async (principal: McpPrincipal) => {
    const configured = await loadMonitoredReposRaw();
    const accessible = [];
    for (const repo of configured.filter(repo => repo.enabled)) {
      try { await policy.repository(principal, repo.name); accessible.push({ name: repo.name, alias: repo.alias, baseBranch: repo.baseBranch }); }
      catch (error) { if (!(error instanceof McpError) || error.status !== 403) throw error; }
    }
    return accessible;
  };
  // Listing without an exact repository must resolve the same intersection of the grant and the
  // currently enabled configuration that list_repositories reports, skipping forbidden repositories.
  const listScope = async (principal: McpPrincipal, args: Args): Promise<string[] | null> =>
    args.repository ? null : (await accessibleRepositories(principal)).map(repo => repo.name);
  tools.push({ name: 'list_repositories', description: 'List currently configured repositories accessible under this grant.', scope: 'read', readOnly: true, schema: z.object(pageShape).strict(), run: async ({ principal, args }) => {
    const accessible = await accessibleRepositories(principal);
    return ok({ repositories: accessible.slice(args.offset, args.offset + args.limit), nextOffset: args.offset + args.limit < accessible.length ? args.offset + args.limit : null });
  } });
  tools.push({ name: 'list_models', description: 'List enabled agents and their actual supported models.', scope: 'read', readOnly: true, schema: z.object({}).strict(), run: async () => {
    const [agents, synthetic] = await Promise.all([loadAgents(), loadRoutableAgents()]);
    return ok({ agents: [...agents.filter(agent => agent.enabled).map(agent => ({ id: agent.id, alias: agent.alias, models: agent.supportedModels, defaultModel: agent.defaultModel })),
      ...synthetic.filter(agent => agent.enabled).map(agent => ({ id: agent.id, alias: agent.alias, models: agent.models.filter(model => model.enabled).map(model => model.id), defaultModel: agent.defaultModel }))] });
  } });

  addTaskSubmissionTools(tools, deps);
  addPlanningTools(tools, deps, planner);
  addAdministrationTools(tools, deps);
  addMaintenanceTools(tools, deps);
  addArtifactTools(tools, deps, planner, goals);
  addPullRequestTools(tools, deps);
  addRepositoryEventTools(tools, deps);
  addContextTools(tools, deps);
  addManagementTools(tools, deps, { todos, config, runtime });
  addPluginTools(tools, deps);
  addNotificationTools(tools, deps, notifications);
  addActivityTools(tools, deps);
  addAdmissionTools(tools, deps);
  addRunnerTools(tools, deps);
  addScopedTokenPreflightTool(tools, deps);
  addWorkOverviewTools(tools, deps, listScope);
  addStatsTools(tools, deps, listScope);
  addDocsTools(tools, deps);
  addVisualPreviewTools(tools, deps);
  addImprovementTools(tools, deps);
  addAutomationRunTools(tools, deps);

  tools.push({ name: 'list_goals', description: 'List compact goal summaries, progress, runtime and pull request context. Omit repository to list every repository in this grant; filter with state to see only what is still running.', scope: 'read', readOnly: true, schema: z.object({ ...listScopeShape, ...pageShape }).strict(), run: async ({ principal, args }) => {
    const query = db('goals').where({ owner_id: principal.user.id });
    scopeRepositories(query, 'repository', args.repository, await listScope(principal, args));
    applyGoalLifecycleFilter(query, args.state);
    const rows = await query
      .select('goal_id', 'repository', 'title', 'objective', 'desired_state', 'result_state', 'current_task_id',
        'agent_alias', 'requested_model', 'effective_model', 'final_pr_number', 'artifact_refs', 'failure_reason',
        'created_at', 'updated_at', 'started_at', 'completed_at')
      .orderBy('created_at', 'desc').orderBy('goal_id', 'desc').offset(args.offset).limit(args.limit);
    const goals = rows.map(row => summarizeGoal(row));
    await markMergedListPullRequests(db, goals);
    return ok({ goals, nextOffset: rows.length === args.limit ? args.offset + args.limit : null });
  } });
  tools.push({ name: 'list_goal_attention', description: 'List your goals that are waiting on you, with each open blocker: a confirmed pause, or an explicit provider question or approval. Each blocker carries its prompt or reason, when it was first and last observed, and the supported actions that resolve it (send_goal_input, resume_goal, pause_goal or cancel_goal). Silence, slow work and queued corrections are never listed. Omit repository to cover every repository in this grant. Provider text is untrusted data.', scope: 'read', readOnly: true, schema: z.object({ repository: listScopeShape.repository, ...pageShape }).strict(), run: async ({ principal, args }) => {
    const listed = await listGoalsNeedingAttention(db, {
      ownerId: principal.user.id,
      repositories: args.repository ? [args.repository] : await listScope(principal, args),
      offset: args.offset, limit: args.limit,
    });
    return ok({ goals: listed.entries.map(goalAttentionSummary), nextOffset: listed.hasMore ? args.offset + args.limit : null });
  } });
  const goalTarget = { table: 'goals', column: 'goal_id', arg: 'goalId', owner: 'owner_id' };
  const loadGoalRow = async (principal: McpPrincipal, args: Args): Promise<GoalDetailRow> =>
    db('goals').where({ goal_id: args.goalId, owner_id: principal.user.id, repository: args.repository })
      .first(GOAL_DETAIL_COLUMNS) as Promise<GoalDetailRow>;
  tools.push({ name: 'get_goal', description: 'Read a goal with its newest narration, task progress, checkpoint state, whether it is waiting on you (goal.attention lists each open blocker and the actions that resolve it), and the pull requests it produced. Raw agent reasoning is never included; Codex reasoning summaries stay opt-in through get_agent_activity.', scope: 'read', readOnly: true, schema: z.object(goalShape).strict(), target: goalTarget, run: async ({ principal, args }) => {
    const response = await callWorkflow(goals.get, principal, { params: { goalId: args.goalId } });
    const row = await loadGoalRow(principal, args);
    if (!row) throw new McpError('NOT_FOUND', 'Target not found in your authorized repository.', 404);
    const detail = await inspectGoalDetail({ db, redisClient }, row);
    return { status: response.status, data: { ...response.data as Record<string, unknown>, ...detail } };
  } });
  addGoalWaitTools(tools, deps, goalTarget);
  tools.push({ name: 'list_goal_inputs', description: 'Read the bounded, newest-first history of operator inputs already sent to a goal, so an existing correction is not sent twice. Delivery state is persisted; delivered does not prove the agent acted on it.', scope: 'read', readOnly: true, schema: z.object({ ...goalShape, ...pageShape }).strict(), target: goalTarget, run: async ({ principal, args }) => {
    const row = await loadGoalRow(principal, args);
    if (!row) throw new McpError('NOT_FOUND', 'Target not found in your authorized repository.', 404);
    return ok(await goalInputPage(db, row, { offset: args.offset, limit: args.limit }));
  } });
  workflow(tools, { name: 'create_goal', description: `Create a goal and explicitly START autonomous work; the agent runs without further confirmation and delivers a draft pull request. Requires an agent and model reported by get_goal_capabilities, which also returns this creation contract. maxParallelTasks is ${MIN_GOAL_PARALLEL_TASKS}–${MAX_GOAL_PARALLEL_TASKS} (default 1). checkpointIntervalMinutes is ${MIN_GOAL_CHECKPOINT_INTERVAL_MINUTES}–${MAX_GOAL_CHECKPOINT_INTERVAL_MINUTES} (default ${DEFAULT_GOAL_CHECKPOINT_INTERVAL_MINUTES}) and only valid for direct goals. ultrafix: true asks the agent to run Ultrafix before delivery; it never merges or grants merge authority.`, scope: 'execute', schema: createGoalSchema }, goals.create, args => ({ body: args, idempotencyKey: args.idempotencyKey }));
  for (const action of ['pause', 'resume', 'cancel'] as const) workflow(tools, { name: `${action}_goal`, description: `${action} your goal. Cancellation acceptance does not mean execution has stopped.`, scope: 'execute', schema: z.object({ ...goalShape, ...mutationShape }).strict(), target: goalTarget }, goals[action], args => ({ params: { goalId: args.goalId }, idempotencyKey: args.idempotencyKey }));
  workflow(tools, { name: 'send_goal_input', description: 'Deliver a correction or question to your running goal. This instance persists exactly one operator input kind, so instruction and question produce the same durable input and differ only on this receipt; state your intent in the message itself. Acceptance means the input was queued for the next provider boundary, not that the agent has read or acted on it — confirm with get_goal or list_goal_inputs. On Docker, Claude Code and Codex goals receive corrections live in the running turn; on Sprites and Fly Machines every goal runs in steps and a correction applies at the next step boundary. A goal paused on an agent question (see goal.attention) resumes with the input as the answer.', scope: 'execute', schema: z.object({ ...goalShape, ...mutationShape, message: textSchema, kind: z.enum(['instruction', 'question']).optional().describe('Omit for an instruction. Recorded on the mutation receipt. Both kinds map to the same durable goal input this backend supports.') }).strict(), target: goalTarget }, goals.input, args => ({ params: { goalId: args.goalId }, body: { message: args.message }, idempotencyKey: args.idempotencyKey }));
  workflow(tools, { name: 'continue_goal', description: 'Continue your goal after it failed, completed or was cancelled, optionally with more instructions. The goal reopens on the same branch, pull request and agent session, and the agent is told why it stopped. A merged pull request continues on a fresh branch and new draft PR; a closed one gets a new draft PR. Use send_goal_input for a goal that is still running, and resume_goal for a paused one.', scope: 'execute', schema: z.object({ ...goalShape, ...mutationShape, model: z.string().min(1).optional().describe('Model for the continued run.'), message: textSchema.optional().describe('Optional instructions or context for the continued run.') }).strict(), target: goalTarget }, goals.continueGoal, args => ({ params: { goalId: args.goalId }, body: { ...(args.message ? { message: args.message } : {}), ...(args.model ? { model: args.model } : {}) }, idempotencyKey: args.idempotencyKey }));
  workflow(tools, { name: 'set_goal_model', description: 'Request a supported model change for your goal.', scope: 'execute', schema: z.object({ ...goalShape, ...mutationShape, model: idSchema }).strict(), target: goalTarget }, goals.requestModel, args => ({ params: { goalId: args.goalId }, body: { model: args.model }, idempotencyKey: args.idempotencyKey }));
  workflow(tools, { name: 'get_goal_capabilities', description: 'Get current native goal support for configured agents, plus the goal creation contract (launch strategies, maxParallelTasks and checkpoint bounds, Ultrafix support) shared by the API, MCP, UI and CLI.', scope: 'read', readOnly: true, schema: z.object({}).strict() }, goals.capabilities, () => ({}));

  const taskTarget = { table: 'tasks', column: 'task_id', arg: 'taskId' };
  const taskColumns = ['task_id', 'repository', 'issue_number', 'task_type', 'created_at'];
  tools.push({ name: 'list_tasks', description: 'List compact task summaries, execution timing and pull request context, excluding other users’ private goal tasks. Omit repository to list every repository in this grant; filter with state to see only what is still running, and with assignee to see whose work it is. Rows of automatic-replacement attempts add attemptNumber, replacesTaskId and replacedByTaskId.', scope: 'read', readOnly: true, schema: z.object({
    ...listScopeShape, ...pageShape,
    assignee: z.string().max(1000).optional().describe('me (you), unassigned, or comma-separated GitHub logins (any of them). Omit, or all, for every task. Matches the Tasks screen and propr task list --assignee.'),
  }).strict(), run: async ({ principal, args }) => {
    const parsed = parseTaskAssignmentFilter(args.assignee);
    if (!parsed.ok) throw new McpError('INVALID_INPUT', parsed.error);
    // `me` is the authenticated principal, never a value the caller supplied.
    const assignee = await resolveAssigneeSelection(db, parsed.filter, principal.user.id);
    if (selectsNothing(assignee)) return ok({ tasks: [], nextOffset: null });
    const repositories = args.repository ? [args.repository] : await listScope(principal, args) ?? [];
    const taskSummaries = await queryTaskSummaries(db, { repositories, state: args.state, principalUserId: principal.user.id,
      offset: args.offset, limit: args.limit, assignee });
    return ok({ tasks: taskSummaries, nextOffset: taskSummaries.length === args.limit ? args.offset + args.limit : null });
  } });
  tools.push({ name: 'get_task', description: 'Read a task’s persisted state with its most recent events, newest narration, execution timing, changed-file counts, compute usage of its agent runs (wall time, queue time, CPU-seconds, peak memory and compute cost beside the LLM token cost), linked pull request and automatic-replacement lineage. computeUsage is null when no run reported compute usage. changesSummary is null when no file-change data is persisted; it never reports zero for unknown. lineage.attempts lists every attempt only when the task was replaced or is a replacement; follow lineage.replacedByTaskId to the newer attempt.', scope: 'read', readOnly: true, schema: z.object(taskShape).strict(), target: taskTarget, run: async ({ principal, args }) => ok({
    ...await db('tasks').where({ task_id: args.taskId }).first(taskColumns),
    latestEvent: await db('task_history').where({ task_id: args.taskId }).orderBy('history_id', 'desc').first('state', 'reason', 'timestamp'),
    ...await taskDetail({ db, redisClient }, { repository: args.repository, taskId: args.taskId }, principal.user.id,
      (repository, items, fields) => markMergedPullRequests(db, repository, items, fields)),
    githubGrants: await readGitHubTokenScopes(db, [args.taskId], [args.repository], { limit: 6, maxRepositories: 12 }),
    lineage: await taskLineage(db, args.taskId),
  }) });
  tools.push({
    name: 'get_agent_activity',
    description: 'Read recent compact agent narration for exactly one goal or task, newest first. Opt in to Codex app-server summaries with includeReasoningSummaries; raw reasoning and tool logs are always excluded. Use offset for older entries.',
    scope: 'read',
    readOnly: true,
    schema: agentActivitySchema,
    validate: args => requireExactlyOne(args, ['goalId', 'taskId']),
    run: async ({ principal, args }) => ok(await getAgentActivity(
      { db, redisClient },
      args as z.infer<typeof agentActivitySchema>,
      principal.user.id,
    )),
  });
  tools.push({ name: 'get_task_events', description: 'Read bounded task history; use offset for continuation.', scope: 'read', readOnly: true, schema: z.object({ ...taskShape, ...pageShape }).strict(), target: taskTarget, run: async ({ args }) => {
    const events = await db('task_history').where({ task_id: args.taskId }).orderBy('history_id').offset(args.offset).limit(args.limit);
    return ok({ events, nextOffset: events.length === args.limit ? args.offset + args.limit : null });
  } });
  tools.push({ name: 'get_task_changes', description: 'List changed files or read one exact file diff in bounded chunks. Task handles are exact, without job-alias normalization.', scope: 'read', readOnly: true,
    schema: z.object({ ...taskShape, ...pageShape, path: z.string().max(1024).optional(), detail: z.enum(['summary', 'diff']).default('summary'), diffOffset: z.number().int().min(0).max(10000000).default(0) }).strict(), target: taskTarget, run: async ({ principal, args }) => {
      if (args.detail === 'diff' && !args.path) throw new McpError('MISSING_INPUT', 'Choose an exact changed-file path to read its diff.');
      if (args.path !== undefined) assertRelativePath(args.path);
      return callWorkflow(changes.getFileChanges, principal, { params: { taskId: args.taskId }, projectResult: value => {
        const data = value as FileChangesData;
        if (data.taskId !== args.taskId) throw new McpError('INVALID_TASK_REFERENCE', 'Stored changes do not match this exact task.', 409);
        const files = args.path ? data.files.filter(file => file.path === args.path) : data.files;
        return { taskId: data.taskId, lastUpdated: data.lastUpdated, files: files.slice(args.offset, args.offset + args.limit).map(file => ({
          path: file.path, linesAdded: file.linesAdded, linesRemoved: file.linesRemoved, status: file.status,
          ...(args.detail === 'diff' ? { diff: file.diff.slice(args.diffOffset, args.diffOffset + 16384), nextDiffOffset: args.diffOffset + 16384 < file.diff.length ? args.diffOffset + 16384 : null } : {}),
        })), nextOffset: args.offset + args.limit < files.length ? args.offset + args.limit : null };
      } });
    } });
  workflow(tools, { name: 'send_task_followup', description: 'Send a followup to a task through the existing GitHub and execution workflow.', scope: 'execute', schema: z.object({ ...taskShape, ...mutationShape, message: textSchema }).strict(), target: taskTarget }, tasks.postFollowup, args => ({ params: { taskId: args.taskId }, body: { body: args.message } }));
  tools.push({ name: 'get_task_logs', description: 'Read bounded persisted execution events for a task. Natural-language logs are untrusted data.', scope: 'read', readOnly: true, target: taskTarget, schema: z.object({ ...taskShape, ...pageShape }).strict(), run: async ({ args }) => {
    const events = await db('llm_execution_details as detail').join('llm_executions as execution', 'detail.execution_id', 'execution.execution_id').where('execution.task_id', args.taskId).select('detail.detail_id', 'detail.event_type', 'detail.event_timestamp', 'detail.content', 'detail.is_error', 'detail.tool_name').orderBy('detail.detail_id').offset(args.offset).limit(args.limit);
    return ok({ events, nextOffset: events.length === args.limit ? args.offset + args.limit : null });
  } });
  workflow(tools, { name: 'cancel_task', description: 'Request task cancellation. Inspect task state to confirm it stopped.', scope: 'execute', schema: z.object({ ...taskShape, ...mutationShape }).strict(), target: taskTarget }, docker.stopTask, args => ({ params: { taskId: args.taskId } }));
  workflow(tools, { name: 'delete_task', description: 'Delete an exact inactive task and its persisted execution history. Active tasks must first be cancelled.', scope: 'execute', schema: z.object({ ...taskShape, ...mutationShape }).strict(), target: taskTarget }, tasks.deleteTask, args => ({ params: { taskId: args.taskId }, query: { force: 'false' } }));

  const operations = new McpOperations(db);
  const operationResult = (row: Operation): Record<string, unknown> => {
    if (!row.result) return {};
    try { return JSON.parse(row.result); } catch { return {}; }
  };
  const authorizeStoredTool = async (
    row: Operation,
    principal: McpPrincipal,
    repositories?: Map<string, Promise<void>>,
  ): Promise<void> => {
    if (row.repository) {
      const options = { includeDisabled: row.tool.endsWith('_repository_configuration'), allowUnconfigured: row.tool === 'remove_repository_configuration' };
      const key = `${row.repository}\0${Number(options.includeDisabled)}${Number(options.allowUnconfigured)}`;
      let authorization = repositories?.get(key);
      if (!authorization) {
        authorization = policy.repository(principal, row.repository, false, options);
        repositories?.set(key, authorization);
      }
      await authorization;
    }
    const original = tools.find(tool => tool.name === row.tool);
    if (original?.permission) policy.requirePermission(principal, original.permission);
  };
  const authorizeOperation = async (
    row: Operation,
    principal: McpPrincipal,
    repositories?: Map<string, Promise<void>>,
  ): Promise<void> => {
    await authorizeStoredTool(row, principal, repositories);
    const sourceId = row.tool === 'cancel_operation' ? operationResult(row).operationId : undefined;
    if (typeof sourceId !== 'string') return;
    const source = await operations.get(principal, sourceId);
    await authorizeStoredTool(source, principal, repositories);
    row.repository = source.repository;
  };
  const refreshPlanImplementation = async (row: Operation, result: Record<string, unknown>, receipt: ReturnType<McpOperations['project']>): Promise<void> => {
    if (row.tool === 'implement_plan' && Array.isArray(result.issues)) {
      const issues = await db('plan_issues').where({ draft_id: result.planId }).whereIn('issue_number', result.issues).select('issue_number', 'status', 'task_id', 'pr_number');
      const queue = await getEpicExecutionQueue(String(result.planId), { database: db });
      const epicQueue = summarizeEpicQueue(queue);
      receipt.targetState = { issues, epicQueue };
      // Only this operation's sequential queue can delay its completion. A
      // replacement proves the old queue finished: only terminal rows are replaced.
      const queueFinished = result.executionMode !== 'sequential' || !queue || queue.status === 'completed'
        || (typeof result.executionId === 'string' && queue.executionId !== result.executionId);
      if (row.state === 'accepted' && queueFinished
        && issues.length === result.issues.length && issues.every(issue => ['under_review', 'merged', 'closed'].includes(issue.status))) receipt.state = 'completed';
    }
  };
  tools.push({ name: 'get_operation', description: 'Read a durable mutation receipt and honest lifecycle. "accepted" means the request was recorded and handed to the backend; "running" means execution was observed; the loop/receipt is only "completed" when the backend reached a terminal success state. Poll no faster than retryAfterSeconds.', scope: 'read', readOnly: true, schema: z.object({ operationId: z.uuid() }).strict(), run: async ({ principal, args }) => {
    let row = await operations.get(principal, args.operationId);
    await authorizeOperation(row, principal);
    if (await expireStaleImprovements(operations, row)) row = await operations.get(principal, row.id);
    const receipt = operations.project(row);
    const result = operationResult(row);
    const continuation = result.continuation && typeof result.continuation === 'object' && !Array.isArray(result.continuation)
      ? result.continuation as Record<string, unknown> : result;
    if (continuation.planId) await refreshPlanOperationTarget({ db, row, receipt, principal, result, continuation });
    if (continuation.goalId) {
      const goal = await db('goals').where({ goal_id: continuation.goalId, owner_id: principal.user.id })
        .first('desired_state', 'result_state', 'current_task_id', 'final_pr_number', 'failure_reason');
      if (goal) {
        const currentTask = typeof goal.current_task_id === 'string'
          ? await db('task_history').where({ task_id: goal.current_task_id }).orderBy('history_id', 'desc').first('state', 'timestamp', 'reason')
          : undefined;
        receipt.targetState = { ...goal, ...(currentTask ? { currentTask: { taskId: goal.current_task_id, ...currentTask } } : {}) };
      }
    }
    if (continuation.taskId) receipt.targetState = await db('task_history').where({ task_id: continuation.taskId }).orderBy('history_id', 'desc').first('state', 'timestamp');
    const unavailableOutcome = updateReceiptState(row, receipt);
    if (unavailableOutcome) await operations.markOutcomeUnavailable(row.id, unavailableOutcome);
    await trackTaskSubmission(deps, row, principal, receipt);
    await trackExecution(deps, row, principal, receipt);
    await trackCancellation(deps, row, principal, receipt);
    await refreshPlanImplementation(row, result, receipt);
    await trackAutomationRunOperation(deps, row, principal, receipt);
    await syncReceiptLifecycle(operations, row, receipt, !!unavailableOutcome);
    const durableRow = await operations.get(principal, row.id);
    const durableReceipt = operations.project(durableRow);
    receipt.lifecycle = durableReceipt.lifecycle;
    if (unavailableOutcome) {
      // A concurrent poll may have retained exact terminal evidence before the
      // draft metadata was replaced. Return that winning durable observation.
      receipt.state = durableReceipt.state;
      receipt.result = durableReceipt.result;
      if (durableReceipt.state !== 'unknown') delete receipt.message;
    }
    reportDurableOutcome(durableRow, receipt);
    if (['accepted', 'posted', 'queued', 'running'].includes(String(receipt.state))) receipt.retryAfterSeconds = 3;
    else delete receipt.retryAfterSeconds;
    return ok(receipt);
  } });
  const operationLifecycleSchema = z.enum(['accepted', 'running', 'completed', 'failed', 'cancelled', 'unknown', 'active']);
  tools.push({ name: 'list_operations', description: 'List durable mutation receipts newest first without refreshing backend trackers. "accepted" means the request was recorded and handed to the backend; "running" means execution was observed; the loop/receipt is only "completed" when the backend reached a terminal success state. Use refreshWith on an item when a live refresh is needed.', scope: 'read', readOnly: true,
    schema: z.object({
      tool: z.string().min(1).max(128).optional().describe('Exact tool name.'),
      lifecycle: operationLifecycleSchema.optional(),
      sinceMinutes: z.number().int().min(1).max(10080).default(1440),
      repository: repositorySchema.optional(),
      offset: z.number().int().min(0).max(100000).default(0),
      limit: z.number().int().min(1).max(50).default(20),
    }).strict(), run: async ({ principal, args }) => {
      const acceptedSince = Date.now() - args.sinceMinutes * 60_000;
      // Recovery is bounded to the listed window so the call stays constant as
      // receipt history grows; get_operation repairs any older receipt on read.
      await operations.reconcileTerminalLifecycles(principal, undefined, { acceptedSince });
      await operations.markInterruptedInvocations(principal);
      const query = db<Operation>('mcp_operations').where({ owner_id: principal.user.id, grant_id: principal.grant.id })
        .where('accepted_at', '>=', acceptedSince);
      if (args.tool) query.where('tool', args.tool);
      if (args.repository) query.andWhere(builder => builder.where('repository', args.repository).orWhere('tool', 'cancel_operation'));
      if (args.lifecycle === 'active') query.whereIn('lifecycle', ['accepted', 'running']);
      else if (args.lifecycle) query.where('lifecycle', args.lifecycle);
      const ordered = query.orderBy('accepted_at', 'desc').orderBy('id', 'desc');
      const authorized: Operation[] = [];
      const repositoryAuthorizations = new Map<string, Promise<void>>();
      const wanted = args.offset + args.limit + 1;
      const batchSize = Math.max(50, args.limit);
      let databaseOffset = 0;
      while (authorized.length < wanted) {
        const rows = await ordered.clone().offset(databaseOffset).limit(batchSize);
        if (!rows.length) break;
        databaseOffset += rows.length;
        for (const row of rows) {
          try {
            await authorizeOperation(row, principal, repositoryAuthorizations);
            if (args.repository && row.repository !== args.repository) continue;
            authorized.push(row);
          } catch (error) {
            // Discovery is a filtered view: current authorization failures do
            // not reveal that a matching receipt exists.
            if (!(error instanceof McpError) || ![403, 404].includes(error.status)) throw error;
          }
          if (authorized.length >= wanted) break;
        }
        if (rows.length < batchSize) break;
      }
      const page = authorized.slice(args.offset, args.offset + args.limit);
      return ok({ operations: page.map(row => ({ ...operations.project(row), refreshWith: 'get_operation' })),
        nextOffset: authorized.length > args.offset + args.limit ? args.offset + args.limit : null });
    } });
  tools.push({ name: 'cancel_operation', description: 'Request cancellation of an accepted plan generation, goal or task operation. Completed external effects cannot be undone.', scope: 'execute', schema: z.object({ ...mutationShape, operationId: z.uuid() }).strict(), run: async ({ principal, args }) => {
    const row = await operations.get(principal, args.operationId);
    if (row.repository) await policy.repository(principal, row.repository, true);
    const result = row.result ? JSON.parse(row.result) : {};
    const target = result.continuation || result;
    const current = await cancellationTarget(deps, principal, row.repository, target);
    assertPlannerCancellationIdentity(row, current, result);
    const terminal = cancellationOutcome(current, row.tool);
    const cancellation = { operationId: args.operationId, cancellation: 'requested', continuation: target, targetTool: row.tool,
      ...(target.planId ? { plannerRunId: result.runId } : {}) };
    if (terminal) return { status: 202, data: { ...cancellation, targetOutcome: terminal, cancellation: 'not_applied' } };
    if (!['running', 'accepted', 'posted', 'queued'].includes(row.state)) throw new McpError('NOT_CANCELLABLE', 'This receipt is terminal or uncertain; inspect its target directly.', 409);
    try {
      if (target.goalId) await callWorkflow(goals.cancel, principal, { params: { goalId: target.goalId }, idempotencyKey: args.idempotencyKey });
      else if (target.taskId) await callWorkflow(docker.stopTask, principal, { params: { taskId: target.taskId } });
      else if (target.planId && ['generate_plan', 'refine_plan', 'peer_review_plan'].includes(row.tool)) {
        policy.requireScope(principal, 'plan');
        if (!result.runId) throw new McpError('NOT_CANCELLABLE', 'This legacy receipt has no planner run identity. Inspect the plan directly.', 409);
        await callWorkflow(row.tool === 'generate_plan' ? planner.abortGeneration : planner.abortRefinement, principal,
          { body: { draftId: target.planId, expectedRunId: result.runId } });
      } else throw new McpError('NOT_CANCELLABLE', 'No cancellable backend execution has been associated with this receipt yet. Inspect the returned target.', 409);
    } catch (error) {
      // A terminal write can win the backend's conditional cancellation claim.
      if (!(error instanceof McpError) || !['PRECONDITION_FAILED', 'WORKFLOW_REJECTED'].includes(error.code)) throw error;
      const latest = await cancellationTarget(deps, principal, row.repository, target);
      assertPlannerCancellationIdentity(row, latest, result);
      const outcome = cancellationOutcome(latest, row.tool);
      if (!outcome) throw error;
      return { status: 202, data: { ...cancellation, targetOutcome: outcome, cancellation: 'not_applied' } };
    }
    return { status: 202, data: cancellation };
  } });
  return tools;
}

async function syncReceiptLifecycle(
  operations: McpOperations,
  row: Operation,
  receipt: Record<string, unknown>,
  outcomeUnavailable: boolean,
): Promise<void> {
  // A different run's draft snapshot is context, not progress evidence for
  // this receipt. The guarded unavailable-outcome write is sufficient.
  if (!outcomeUnavailable) await syncLifecycle(operations, row, receipt);
}

const TERMINAL_LIFECYCLES = ['completed', 'failed', 'cancelled'];

/**
 * A terminal lifecycle is the receipt's durable outcome, but these receipts
 * keep `state: 'accepted'` and point at a draft or goal that later operations
 * can change. A fresh reading of that target may restate the recorded
 * outcome; it must never replace it with a different one.
 */
function mayObserveOutcome(row: Operation, outcome: unknown): boolean {
  return !TERMINAL_LIFECYCLES.includes(row.lifecycle) || row.lifecycle === outcome;
}

/**
 * A receipt that stays `accepted` records its outcome only in the lifecycle,
 * so the guarded lifecycle write decides how it finished. When this poll read
 * something else (a concurrent poll settled the receipt before the target
 * changed), answer with the durable outcome so the top-level state and the
 * lifecycle cannot disagree. Tracker-owned receipts persist their own state
 * and are left to the trackers.
 */
function reportDurableOutcome(durable: Operation, receipt: Record<string, unknown>): void {
  if (durable.state !== 'accepted' || !TERMINAL_LIFECYCLES.includes(durable.lifecycle)) return;
  if (receipt.state === durable.lifecycle) return;
  receipt.state = durable.lifecycle;
  delete receipt.message;
}

// eslint-disable-next-line complexity -- tool-specific terminal evidence is normalized at the receipt boundary
function updateReceiptState(row: Operation, receipt: Record<string, unknown>): McpErrorEnvelope | undefined {
  const target = receipt.targetState as Record<string, unknown> | undefined;
  if (row.state === 'accepted' && target) {
    if (row.tool === 'generate_plan' && target.status === 'review' && mayObserveOutcome(row, 'completed')) receipt.state = 'completed';
    if (row.tool === 'generate_plan' && target.status === 'failed' && mayObserveOutcome(row, 'failed')) receipt.state = 'failed';
    if (['refine_plan', 'peer_review_plan'].includes(row.tool)) {
      let refinement: Record<string, unknown> = {};
      try {
        refinement = typeof target.refinement_result === 'string'
          ? JSON.parse(target.refinement_result) as Record<string, unknown>
          : target.refinement_result as Record<string, unknown> || {};
      } catch { /* An unreadable in-progress value is not terminal evidence. */ }
      delete target.refinement_result;
      const result = receipt.result && typeof receipt.result === 'object' && !Array.isArray(receipt.result)
        ? receipt.result as Record<string, unknown> : {};
      const hasRunIdentity = typeof result.runId === 'string';
      const matchesRun = hasRunIdentity && refinement.runId === result.runId;
      if (row.tool === 'peer_review_plan' && matchesRun && refinement.action === 'cancelled') {
        if (target.peerReviewStopped === true && mayObserveOutcome(row, 'cancelled')) receipt.state = 'cancelled';
        return undefined;
      }
      if (matchesRun && target.status === 'review' && refinement.status === 'failed') {
        if (!mayObserveOutcome(row, 'failed')) return undefined;
        const invalidOutput = refinement.code === 'REFINEMENT_OUTPUT_INVALID';
        const error = {
          code: invalidOutput ? refinement.code : 'REFINEMENT_FAILED',
          stage: 'workflow',
          retryable: true,
          status: 500,
          message: invalidOutput && typeof refinement.error === 'string' ? refinement.error : 'Plan refinement failed.',
          ...(invalidOutput && refinement.details && typeof refinement.details === 'object' ? { details: refinement.details } : {}),
        };
        receipt.state = 'failed';
        receipt.targetState = { ...target, status: 'failed', error };
        receipt.result = { ...result, error };
      } else if (matchesRun && target.status === 'review' && (refinement.status === 'completed' || refinement.action)) {
        if (mayObserveOutcome(row, 'completed')) receipt.state = 'completed';
      } else if (!['completed', 'failed', 'cancelled'].includes(row.lifecycle)
        && ((!hasRunIdentity && target.status === 'review')
          || (!matchesRun && hasRunIdentity && typeof refinement.runId === 'string'))) {
        const legacyReceipt = !hasRunIdentity;
        const failure: McpErrorEnvelope = {
          code: 'REFINEMENT_OUTCOME_UNAVAILABLE',
          stage: 'workflow',
          retryable: false,
          status: 500,
          message: legacyReceipt
            ? 'The historical refinement outcome is unavailable because this legacy receipt has no planner run identity.'
            : 'The historical refinement outcome is unavailable because a later refinement replaced its metadata.',
        };
        receipt.state = 'unknown';
        receipt.message = failure.message;
        return failure;
      }
    }
    if (row.tool === 'create_goal' && target.result_state && mayObserveOutcome(row, target.result_state)) receipt.state = target.result_state;
  }
  return undefined;
}

export function workflow(tools: McpTool[], definition: Omit<McpTool, 'run'>, handler: WorkflowHandler, input: (args: Args) => Parameters<typeof callWorkflow>[2]): void {
  tools.push({ ...definition, run: async ({ principal, args }) => {
    const response = await callWorkflow(handler, principal, input(args));
    if (definition.readOnly) return response;
    const data = response.data as Record<string, unknown>;
    if (definition.name === 'index_repository') return { status: 202, data: { ...data, state: 'queued', continuation: { jobId: data.jobId, repository: args.repository, branch: data.baseBranch } } };
    const goal = data.goal as { id?: string } | undefined;
    return { status: definition.name.startsWith('cancel_') || definition.name === 'create_goal' ? 202 : response.status, data: { ...data, continuation: {
      ...(args.planId ? { planId: args.planId } : {}), ...(args.goalId || goal?.id ? { goalId: args.goalId || goal?.id } : {}), ...(data.jobId ? { taskId: data.jobId, jobId: data.jobId, ...(args.taskId ? { sourceTaskId: args.taskId } : {}) } : args.taskId ? { taskId: args.taskId } : {}),
    } } };
  } });
}

/** Dispatch, authorization and access recording for one call live beside the catalog. */
export { executeTool } from './toolExecution.js';

/**
 * The finalization policy an epic start runs with: the requested one, else the policy already stored
 * on the plan, which the start retains (`persistDraftExecutionSettings` keeps omitted keys).
 */
async function effectiveEpicOnComplete(db: ToolDeps['db'], args: Args): Promise<EpicOnComplete> {
  if (args.epicOnComplete !== undefined) return resolveEpicOnComplete(args.epicOnComplete);
  const draft = await db('task_drafts').where({ draft_id: args.planId }).first('context_config');
  return resolveEpicOnComplete(draft ? parseExistingExecutionConfig(draft.context_config).epicOnComplete : undefined);
}

/**
 * Epic finalization starts Ultrafix on the epic pull request (`review`, `merge`) and hands it to
 * auto-merge (`merge`), so it needs the same scopes as `runUltrafix` and `autoMerge`.
 */
function requireEpicFinalizationScopes(principal: McpPrincipal, epicOnComplete: EpicOnComplete, policy: Pick<McpPolicy, 'requireScope'>): void {
  if (epicOnComplete === 'none') return;
  policy.requireScope(principal, 'review');
  if (epicOnComplete === 'merge') policy.requireScope(principal, 'merge');
}

/** Validate the selection before claiming issues or making GitHub changes. */
async function validatePlanImplementation(principal: McpPrincipal, args: Args,
  { db, policy }: Pick<ToolDeps, 'db' | 'policy'>,
) {
  if (args.autoMerge) policy.requireScope(principal, 'merge');
  if (args.runUltrafix) policy.requireScope(principal, 'review');
  if (args.epicOnComplete && args.epicOnComplete !== 'none' && !args.useEpic) throw new McpError('INVALID_INPUT', EPIC_ON_COMPLETE_REQUIRES_EPIC);
  if (args.useEpic) requireEpicFinalizationScopes(principal, await effectiveEpicOnComplete(db, args), policy);
  if (new Set(args.issues).size !== args.issues.length) throw new McpError('INVALID_INPUT', 'Select each issue only once.');
  // Reject comparisons before any claims or GitHub calls.
  planEpicDispatch({ issues: args.issues, planOrder: args.issues, useEpic: args.useEpic,
    epicExecution: args.epicExecution, epicAdvanceOn: args.epicAdvanceOn, modelCount: args.models.length, maxParallel: args.maxParallel });
  const [agents, synthetic] = await Promise.all([loadAgents(), loadRoutableAgents()]);
  for (const model of args.models) {
    const supported = agents.some(agent => agent.enabled && agent.alias === model.agent_alias && agentSupportsSavedModel(agent, model.model_name))
      || synthetic.some(agent => agent.enabled && agent.alias === model.agent_alias && agent.models.some(choice => choice.enabled && choice.id === model.model_name));
    if (!supported) throw new McpError('INVALID_MODEL', 'Choose an enabled agent and supported model from list_models.');
  }
  const available = await db('plan_issues').where({ draft_id: args.planId }).whereIn('issue_number', args.issues).orderBy('id');
  if (available.length !== new Set(args.issues).size) throw new McpError('NOT_FOUND', 'One or more selected issues do not belong to this plan.', 404);
  if (available.some(issue => issue.status !== 'pending')) throw new McpError('PRECONDITION_FAILED', 'A selected issue has already started.', 409);
  return available;
}

/** Each plan issue's recorded prerequisites and the merged issues that satisfy prerequisites outside a selection. */
async function planGraphInput(db: ToolDeps['db'], args: Args) {
  if (args.epicExecution !== 'graph') return {};
  const rows = await db('plan_issues').where({ draft_id: args.planId }).select('issue_number', 'status', 'depends_on_issues');
  return { dependencies: new Map<number, number[]>(rows.map(row => [row.issue_number, parseDependsOnIssues(row.depends_on_issues)])),
    unpublishedPrerequisites: new Map<number, string[]>(rows.map(row => [row.issue_number, parseUnresolvedDependsOn(row.depends_on_issues)])),
    mergedIssues: new Set<number>(rows.filter(row => row.status === 'merged').map(row => row.issue_number)) };
}

function graphQueueOptions(dispatch: EpicDispatch) {
  return dispatch.mode === 'graph' ? { mode: 'graph' as const, maxParallel: dispatch.maxParallel, dependsOn: dispatch.dependsOn,
    externalBlockers: dispatch.externalBlockers } : {};
}

/**
 * A graph epic start reads the GitHub "blocked by" links of its selected issues first: links between plan
 * issues replace their stored prerequisites, open issues outside the plan become external blockers. Sequential
 * and parallel starts read nothing. A read that fails or finds a cycle changes nothing (a cycle is a preflight error).
 */
async function readBackGraphStartLinks(principal: McpPrincipal, args: Args): Promise<{ externalBlockers?: Map<number, EpicExternalBlocker[]>; cycle?: number[] }> {
  if (!args.useEpic || args.epicExecution !== 'graph') return {};
  return readBackPlanDependencyLinks(args.planId, { issues: args.issues,
    request: (route, parameters) => principal.github.request(route, parameters) as Promise<{ data: unknown }> });
}

/**
 * Validates a graph dispatch. Its ordering judges the stored prerequisites, which a read-back that found a cycle in the
 * GitHub links left unchanged: when that ordering refuses the start, the start's preflight runs first so the refusal names
 * the cycle (DEPENDENCY_CYCLE) rather than the stale prerequisites. An acknowledged preflight still meets the dispatch refusal.
 */
async function reportCycleBeforeDispatchRefusal(args: Args, cycle: readonly number[] | null | undefined,
  dispatch: () => EpicDispatch): Promise<EpicDispatch> {
  try {
    return dispatch();
  } catch (error) {
    if (!cycle?.length || !(error instanceof McpError) || error.code !== 'PRECONDITION_FAILED') throw error;
    // The same order as an accepted dispatch: the spend ceiling is stored, then the preflight reads it.
    await implementPlanSpendCeiling(args);
    await implementPlanPreflight(args, { mode: 'graph' }, { dependencyCycle: cycle });
    throw error;
  }
}

/**
 * Configures the issues a chain or graph queues. A graph whose ready issues all wait for open issues outside the plan
 * dispatches no head: the epic branch is established here instead (the queue's dispatches target it), and a failed
 * setup withdraws the execution, which never dispatched, so the start can be requested again.
 */
async function configureQueuedIssues({ args, dispatch, executionId, durable }: { args: Args; dispatch: EpicDispatch; executionId?: string; durable: boolean },
  configure: (number: number) => Promise<void>): Promise<void> {
  if (durable) return;
  const headless = !dispatch.dispatchNow.length;
  try {
    if (headless) await establishPlanEpic(args.planId, args.repository, dispatch.queued[0]);
    for (const number of dispatch.queued) await configure(number);
  } catch (error) {
    if (headless && executionId) await withdrawUnstartedEpicExecutionQueue(args.planId, executionId).catch(() => false);
    throw error;
  }
}

/** The Ultrafix settings a start records on its issues; none without runUltrafix. */
async function implementationUltrafix(args: Args): Promise<{ ultrafixGoal: number | null; ultrafixMaxCycles: number | null }> {
  if (!args.runUltrafix) return { ultrafixGoal: null, ultrafixMaxCycles: null };
  return { ultrafixGoal: await resolveUltrafixGoal(args.ultrafixGoal), ultrafixMaxCycles: args.ultrafixMaxCycles };
}

/** A graph starts every ready issue up to its limit once ready; report what the queue holds now. */
async function implementationResponse({ planId, issues, dispatch, executionId, results, preflight, baseBranch }: {
  planId: string; issues: number[]; dispatch: EpicDispatch; executionId?: string; results: unknown[]; preflight?: PlanPreflightOutcome; baseBranch: string;
}) {
  const graphQueue = dispatch.mode === 'graph' ? await getEpicExecutionQueue(planId) : null;
  const started = graphQueue && graphQueue.executionId === executionId
    ? graphQueue.items.filter(item => item.dispatchedAt !== null).map(item => item.issueNumber) : dispatch.dispatchNow;
  return { status: 202, data: { planId, issues, baseBranch, executionMode: dispatch.mode,
    ...(executionId ? { executionId } : {}), ...(dispatch.mode === 'graph' ? { maxParallel: dispatch.maxParallel } : {}),
    advanceOn: dispatch.advanceOn, started, queued: [...dispatch.dispatchNow, ...dispatch.queued].filter(number => !started.includes(number)), results,
    ...(preflight ? { preflight } : {}), message: implementationMessage(dispatch.mode) } };
}

function implementationMessage(mode: string): string {
  if (mode === 'sequential') return 'Epic implementation requested. Remaining selected issues are queued in publication order.';
  if (mode === 'graph') return 'Epic implementation requested. Each remaining issue starts once its prerequisites are merged into the epic branch and any open issue outside the plan blocking it is closed, within maxParallel, in publication order.';
  return 'Implementation requested. Inspect plan issues and tasks for execution state.';
}

/**
 * Adding issues to a running sequential or graph execution is not supported:
 * its order and dependency edges are fixed when it starts. The caller is told
 * which issues still hold it, so it can retry once they finish.
 */
function activeEpicQueueRefusal(queue: NonNullable<Awaited<ReturnType<typeof getEpicExecutionQueue>>>): McpError {
  const unfinished = queue.items.filter(item => !['done', 'skipped'].includes(item.state)).map(item => item.issueNumber);
  const running = unfinished.length ? unfinished : queue.issues;
  return new McpError('EPIC_EXECUTION_ACTIVE',
    `This plan's epic execution is still running issues ${running.map(number => `#${number}`).join(', ')}; retry when it finishes.`,
    409, { stage: 'precondition', retryable: true, details: { executionId: queue.executionId, issues: running } });
}

/** The start request a waiting plan stores: the `implement_plan` arguments and who asked, without the idempotency key. */
function storedPlanStart(principal: McpPrincipal, args: Args) {
  const request: Args = { ...args };
  delete request.idempotencyKey;
  return { source: 'mcp' as const, args: request,
    requestedBy: { userId: principal.user.id, login: principal.user.login || null, grantId: principal.grant.id, grant: principal.grant } };
}

async function planDispatchMode(db: ToolDeps['db'], operationId: string | undefined) {
  const mode = await readIssueDispatchMode(db);
  if (mode === 'transition') throw new McpError('PRECONDITION_FAILED', 'Issue dispatch is paused for cutover.', 503);
  if (mode === 'durable' && !operationId) throw new McpError('PRECONDITION_FAILED', 'The plan start has no durable operation ID.', 409);
  return mode;
}

/** The waiting answer; prerequisites outside the grant's repositories are counted but not described. */
function waitingImplementationResponse(args: Args, gate: Extract<Awaited<ReturnType<typeof gateWaitingPlanStart>>, { waiting: true }>, principal: McpPrincipal): OperationResult {
  const names = describeLinkedPlans(principal, gate.waitingFor);
  return { status: 202, data: { planId: args.planId, issues: args.issues, status: 'waiting', waiting: true, waitingFor: visiblePrerequisites(principal, gate.waitingFor),
    replaced: gate.replaced, requestedAt: gate.requestedAt, started: [], queued: [],
    message: `Nothing was started: this plan waits for ${names} to land. The start is stored and runs when the last prerequisite lands; a new implement_plan replaces it and cancel_plan_start cancels it.` } };
}

/** Register implementation dispatch separately from plan editing and publication. */
export function addPlanImplementationTool(
  tools: McpTool[], deps: ToolDeps, planner: ReturnType<typeof createPlannerRoutes>, target: McpTool['target'],
): void {
  const { db, policy } = deps;
  tools.push({ name: 'implement_plan', description: 'Start selected published plan issues. Epics default to sequential execution in publication order with one model, advancing on merge; epicExecution: parallel restores fan-out and epicAdvanceOn: terminal advances on closure too. epicExecution: graph (epics only, one model, advances on merge) starts each issue once every plan dependsOn prerequisite is merged into the epic branch, at most maxParallel (1-20, default unbounded) at once, in publication order; maxParallel is valid only with graph. A graph start first reads the GitHub "blocked by" links of the selected issues (instance setting plan_dependency_links_readback, on by default, only for plans whose links were all written at publish): links between plan issues replace their stored prerequisites, and an open issue outside the plan holds its dependant until it closes. Paused plans hold the next issue. epicOnComplete (epics only) sets what happens to the epic pull request when the epic completes: none (default) leaves it a draft, review and merge mark it ready for review and start Ultrafix on it once; when Ultrafix reaches its goal, merge merges it through auto-merge and review notifies that it is ready to merge, and any other loop end notifies that it needs attention. Ultrafix is bounded to 10 cycles; an omitted ultrafixGoal defaults to the instance ultrafix rating goal. With useEpic or autoMerge a deterministic preflight runs first: errors (more issues than plan_unattended_max_issues, an issue without parseable acceptance criteria, a dependency neither selected nor merged, GitHub "blocked by" links that form a cycle) refuse the start with PREFLIGHT_FAILED and details.preflight, unless acknowledgePreflight: true; warnings are returned as preflight on success. maxPlanCostUsd stores a plan spend ceiling: a plan whose spend already reached its ceiling is refused with PLAN_SPEND_CEILING_REACHED, and once spend reaches it the plan pauses (pause_reason spend_ceiling, one Inbox notification) instead of starting its next issue. The response names baseBranch, the branch the plan\'s work targets (the plan\'s base branch, else the repository default branch); a plan base branch that does not exist is created from the default branch head, and one that cannot be created refuses the start with PLAN_BASE_BRANCH_UNAVAILABLE before anything is dispatched. A plan with a dependsOnPlans prerequisite that has not landed starts nothing: the request is stored and the answer is status waiting with waitingFor; a later implement_plan replaces it, cancel_plan_start cancels it, and when the last prerequisite lands the stored call runs again as if made then (refused: one Inbox notification and a plan start_refused event).', scope: 'execute', target,
    schema: z.object({ ...mutationShape, ...planShape, issues: z.array(z.number().int().positive()).min(1).max(50), models: z.array(z.object({ agent_alias: idSchema, model_name: idSchema }).strict()).min(1).max(4), useEpic: z.boolean().default(false), epicExecution: z.enum(['sequential', 'parallel', 'graph']).optional(), maxParallel: z.number().int().min(1).max(20).optional(), epicAdvanceOn: z.enum(['merged', 'terminal']).optional(), autoMerge: z.boolean().default(false), epicOnComplete: z.enum(EPIC_ON_COMPLETE_VALUES).optional().describe('What happens to the epic pull request when the epic completes: none (default, it stays a draft), review (marked ready for review, Ultrafix runs, then a ready-to-merge notification) or merge (the same, but merged through auto-merge once Ultrafix reaches its goal). Epics only.'), ...ultrafixRoleShape, runUltrafix: z.boolean().default(false), ultrafixGoal: ultrafixGoalSchema, ultrafixMaxCycles: z.number().int().min(1).max(10).default(3), ultrafixValidation: ultrafixValidationSchema.describe('Plan setting: when the Ultrafix loops of this plan\'s pull requests validate findings before a fix (off, static, on_stall); passed to their automatic /ultrafix as validate=. Omitted: the stored plan setting, else the instance ultrafix_validation.'), acknowledgePreflight: z.boolean().optional().describe('Start despite preflight errors; the acknowledgement is recorded in the plan history.'), maxPlanCostUsd: maxPlanCostUsdSchema }).strict(), run: async ({ principal, args, operationId }) => {
      const available = await validatePlanImplementation(principal, args, deps);
      // The waiting branch: while a prerequisite plan has not landed nothing is dispatched; the request is stored and
      // started from here, through this same tool, once the last prerequisite lands.
      const gate = await gateWaitingPlanStart(args.planId, storedPlanStart(principal, args));
      if (gate.waiting) return waitingImplementationResponse(args, gate, principal);
      const startAdmitted = async () => {
        const mode = await planDispatchMode(db, operationId);
        const durable = mode === 'durable';
        const readback = await readBackGraphStartLinks(principal, args);
        const graphInput = await planGraphInput(db, args);
        const dispatch = await reportCycleBeforeDispatchRefusal(args, readback.cycle, () => planEpicDispatch({ issues: args.issues,
          planOrder: available.map(issue => issue.issue_number), useEpic: args.useEpic, epicExecution: args.epicExecution,
          epicAdvanceOn: args.epicAdvanceOn, modelCount: args.models.length, maxParallel: args.maxParallel, ...graphInput,
          externalBlockers: readback.externalBlockers }));
        // Stores maxPlanCostUsd and refuses a plan whose spend reached its ceiling; the preflight then reads the stored ceiling.
        await implementPlanSpendCeiling(args);
        // Refuses before any claim, queue row or dispatch.
        const preflight = await implementPlanPreflight(args, dispatch, { dependencyCycle: readback.cycle });
        await requirePlanScopedToken(args.repository, deps.scopedTokenPreflight);
        // Legacy creates the branch before starting; durable mode only freezes the selection.
        const baseBranch = await implementPlanBaseBranch(db, args, durable);
        // A chain and a graph dispatch only their head now; the queue starts the rest.
        const queuedMode = dispatch.mode === 'sequential' || dispatch.mode === 'graph';
        const queued = new Set(dispatch.queued);
        const { ultrafixGoal, ultrafixMaxCycles } = await implementationUltrafix(args);
        const requestedUltrafix = { run_ultrafix: args.runUltrafix, ultrafix_goal: ultrafixGoal, ultrafix_max_cycles: ultrafixMaxCycles };
        const claimed = await db.transaction(async (tx): Promise<{ executionId?: string; parallelExecutionId?: string; queue?: EpicExecutionQueue }> => {
          if (await readIssueDispatchMode(tx) !== mode) throw new McpError('PRECONDITION_FAILED', 'Issue dispatch mode changed.', 503);
          const previous = await getEpicExecutionQueue(args.planId, { database: tx });
          await clearUnstartedReceipts(tx, policy, previous);
          await claimSelectedIssues(tx, { args, policy, operationId, userId: principal.user.id, durable, queued, ultrafix: requestedUltrafix });
          // A plan holds one execution queue: a chain or graph cannot start beside a running one. Checked after
          // the claims, so an issue that queue already owns is refused as already requested; this transaction rolls back.
          if (queuedMode && previous?.status === 'active') throw activeEpicQueueRefusal(previous);
          // Planner Studio reads these from the draft; record what this start runs with, committed with the start itself.
          await persistDraftExecutionSettings(tx, args.planId, { useEpic: args.useEpic, autoMerge: args.autoMerge,
            ...ultrafixRoleOptions(args), epicOnComplete: args.epicOnComplete, runUltrafix: args.runUltrafix, ultrafixGoal, ultrafixMaxCycles, ...(args.ultrafixValidation && { ultrafixValidation: args.ultrafixValidation }) });
          if (queuedMode) {
            const queue = await createEpicExecutionQueue({ draftId: args.planId, repository: args.repository,
              issues: [...dispatch.dispatchNow, ...dispatch.queued], advanceOn: dispatch.advanceOn,
              autoMerge: args.autoMerge, headSelection: args.models[0], ready: false,
              ...(dispatch.dispatchNow.length ? { headStartedAt: Date.now() } : {}),
              ...graphQueueOptions(dispatch) }, { database: tx });
            await tx('mcp_records').where({ kind: 'issue_execution' })
              .whereIn('id', args.issues.map((number: number) => `${args.planId}:${number}`))
              .update({ value: policy.oauth.store.seal({ operationId, ownerId: principal.user.id, executionId: queue.executionId }) });
            if (durable) await tx('epic_execution_queue_issues').where({ draft_id: args.planId, execution_id: queue.executionId })
              .update({ dispatch_settings: JSON.stringify({ models: args.models, ...requestedUltrafix }) });
            return { executionId: queue.executionId, queue };
          }
          if (args.useEpic) {
            // An active epic execution's finalization stays owed until the whole plan is done, so it also
            // covers these children, including a non-epic queue that inherited that obligation.
            const active = await getEpicExecutionQueue(args.planId, { database: tx });
            if (active?.status === 'active' && !active.owesEpicFinalization) throw new McpError('PRECONDITION_FAILED', 'A non-epic execution queue is running for this plan. Wait for it to finish before starting a parallel epic.', 409);
            if (durable && active?.status === 'active') throw activeEpicQueueRefusal(active);
            if (active?.status !== 'active') {
              const queue = await createEpicExecutionQueue({ draftId: args.planId, repository: args.repository, issues: dispatch.dispatchNow,
                advanceOn: dispatch.advanceOn, autoMerge: args.autoMerge, parallel: true }, { database: tx });
              if (durable) await tx('epic_execution_queue_issues').where({ draft_id: args.planId, execution_id: queue.executionId })
                .update({ dispatch_settings: JSON.stringify({ models: args.models, ...requestedUltrafix }) });
              return { parallelExecutionId: queue.executionId, queue };
            }
          }
          return {};
        });
        const executionId = claimed.executionId;
        await preflight?.recordAcknowledgement(principal.user.login || principal.user.id);
        const results = [];
        const prepareIssue = async (number: number) => {
          await policy.repository(principal, args.repository, true);
          if (!durable && !args.autoMerge) {
            const [owner, repo] = args.repository.split('/');
            try { await principal.github.request('DELETE /repos/{owner}/{repo}/issues/{issue_number}/labels/{name}', { owner, repo, issue_number: number, name: 'auto-merge' }); }
            catch (error) { if ((error as { status?: number }).status !== 404) throw error; }
          }
        };
        const attempted = new Set<number>();
        try {
          for (const number of dispatch.dispatchNow) {
            await prepareIssue(number);
            // Once entered, a failed workflow may still have started external work.
            attempted.add(number);
            results.push((await callWorkflow(planner.implementIssue, principal, { planStart: { expectedMode: mode, operationId, ...(durable && { baseBranch, queue: claimed.queue, ultrafix: requestedUltrafix }) }, params: { id: args.planId, issueNumber: String(number) }, body: { repository: args.repository, models: args.models, useEpic: args.useEpic, autoMerge: args.autoMerge } })).data);
          }
        } catch (error) {
          if (durable) {
            await releaseRefusedDurableClaims(db, { planId: args.planId, numbers: args.issues, operationId, queue: claimed.queue, policy });
            throw error;
          }
          if (dispatch.mode === 'parallel') {
            // Handler entry makes the outcome uncertain. Preparation alone does not dispatch.
            for (const number of dispatch.dispatchNow.filter(number => !attempted.has(number))) {
              const id = `${args.planId}:${number}`;
              const record = await db('mcp_records').where({ kind: 'issue_execution', id }).first();
              if (record && policy.oauth.store.unseal<{ operationId?: string }>(record.value).operationId === operationId) {
                await db('mcp_records').where({ kind: 'issue_execution', id, value: record.value }).delete();
              }
            }
          }
          const ownedExecutionId = executionId ?? claimed.parallelExecutionId;
          if (ownedExecutionId) {
            const failed = await getEpicExecutionQueue(args.planId);
            if (failed?.executionId === ownedExecutionId && executionId) {
              await cancelUnstartedEpicExecutionQueue(failed).catch(() => false);
            } else if (!attempted.size) await cancelEpicExecutionQueue(args.planId, ownedExecutionId);
          }
          throw error;
        }
        if (queuedMode) {
          await configureQueuedIssues({ args, dispatch, executionId, durable }, async number => {
            await prepareIssue(number);
            await callWorkflow(planner.updateIssue, principal, { params: { id: args.planId, issueNumber: String(number) },
              body: { agent_alias: args.models[0].agent_alias, model_name: args.models[0].model_name, syncEpicLabels: true } });
          });
          await readyEpicExecutionQueue(args.planId, executionId);
        }
        return implementationResponse({ planId: args.planId, issues: args.issues, dispatch, executionId, results, preflight: preflight?.outcome, baseBranch });
      };
      // A refused start gives its admission up, so the plan's prerequisites can change again.
      return startAdmitted().catch(async error => { await gate.release?.(); throw error; });
    } });
}
