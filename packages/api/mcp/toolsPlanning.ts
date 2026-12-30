import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { assertDraftPublicationEditable, DraftPublicationError, isUnsupportedIssueTypeError, epicTrackingSetupComplete, ensureEpicTrackingIssue, syncEpicTrackingIssue, loadEpicTrackingIssueEnabled, getConfigWithClient, DEPENDENCY_LINKS_READBACK_KEY, listPlanPrerequisites, readPlanWaitingState, getEpicExecutionQueue, readPlanDependencyReadbackSummary, readPlanPreflight, summarizeEpicQueue, storedEpicTrackingIssue, summarizePlanDependencyLinks } from '@propr/core';
import { planItemIssueType, resolveEpicOnComplete, withPlanIssueDependencies } from '@propr/shared';
import type { createPlannerRoutes } from '../routes/plannerRoutes.js';
import { McpError } from './config.js';
import { callWorkflow } from './adapter.js';
import { type McpTool, type ToolDeps, addPlanImplementationTool, TERMINAL_PLAN_STATUSES, planScopeShape, planShape, mutationShape, pageShape, repositorySchema, textSchema, idSchema, ok, workflow, markMergedPullRequests } from './tools.js';
import { planRelationLimit, summarizePlan } from './listSummaries.js';
import { getCurrentPlanCause, getPlanRevision, listPlanRevisions, restorePlanRevision } from '../routes/plannerHelpers/planRevisions.js';
import { classifyError, type McpErrorStage } from './errorEnvelope.js';
import { planStorageUpdates } from '../routes/plannerHelpers/validation.js';
import { readPlanSpendForResponse } from '../routes/planSpendRead.js';
import { readPlanPauseAndCeiling } from '../routes/planSpendCeilingGate.js';
import { linkPublishedDependencies, prepareMcpPlan, publicationPlanItems, recordPublishedDependencies, scopedPlanDependencyRead, validatePublicationPlan } from './planItems.js';
import { activePublication as parseActivePublication, findMarkedIssue, parseContextConfig, partialPublication, publicationLeaseLapsed, publicationLeaseLapsesAt, publicationSummary, publicationOwner, publicationOwnerStopped, withinPublicationLease, PUBLICATION_LEASE_EXPIRED, PUBLICATION_LEASE_MS, type ActivePublication, type PublishedIssue } from './planPublication.js';
import { McpOperations } from './operations.js';
import { addPlanQueueTools } from './toolsPlanQueue.js';
import { addCancelPlanStartTool, applyPlanPrerequisites, dependsOnPlansSchema } from './toolsPlanPrerequisites.js';
import { addDeletePlanTool } from './toolsPlanDelete.js';
import { applyMcpDeferredGeneration, deferredGenerationShape, deferredGenerationSummary } from './toolsPlanDeferredGeneration.js';
import { visiblePrerequisites, visibleWaitingState } from './planPrerequisiteVisibility.js';

export { planEpicDispatch } from './epicDispatchPolicy.js';

const target = { table: 'task_drafts', column: 'draft_id', arg: 'planId', owner: 'user_id' };
const columns = ['draft_id', 'repository', 'name', 'initial_prompt', 'plan_json', 'plan_cause', 'attachments', 'context_config', 'status', 'mcp_revision', 'paused', 'paused_at', 'pause_reason', 'pause_details', 'landed_at', 'created_at', 'updated_at'];

type PublicationStep = 'authorize' | 'create_issue' | 'load_issues' | 'record_issue' | 'verify_claim' | 'complete';

function issueUrlMatches(raw: unknown, repository: string, number: number): boolean {
  if (typeof raw !== 'string' || !Number.isSafeInteger(number) || number <= 0) return false;
  try {
    const url = new URL(raw);
    return url.origin === 'https://github.com' && url.pathname.toLowerCase() === `/${repository}/issues/${number}`.toLowerCase() && !url.search && !url.hash;
  } catch { return false; }
}

function failureStage(step: PublicationStep, stage: McpErrorStage | null): McpErrorStage {
  if (step === 'authorize') return 'authorization';
  if (['load_issues', 'record_issue', 'verify_claim', 'complete'].includes(step)) return 'database';
  if (step === 'create_issue') return 'github';
  if (stage) return stage;
  return 'github';
}

export function addPlanningTools(tools: McpTool[], deps: ToolDeps, planner: ReturnType<typeof createPlannerRoutes>): void {
  const planTask = z.object({ id: idSchema.optional(), title: z.string().min(1).max(256), body: textSchema, implementation: textSchema, notes: textSchema.optional(),
    issueType: idSchema.optional(), blockedByIssues: z.array(idSchema).max(20).optional(),
    dependsOn: z.array(idSchema).max(20).optional().describe('Ids of other items in this plan that must be implemented first.') }).strict();
  const plan = z.array(planTask).min(1).max(50);
  
  const { db, policy } = deps;
  const deferredShape = deferredGenerationShape(idSchema);
  tools.push({ name: 'list_plans', description: 'List compact plan summaries with issue progress, agent assignments and pull requests. Filter with status to see only one lifecycle state, such as review or executing; active covers every plan that has not merged or failed.', scope: 'read', readOnly: true,
    schema: z.object({ repository: repositorySchema, ...planScopeShape, ...pageShape }).strict(), run: async ({ principal, args }) => {
      const query = db('task_drafts').where({ repository: args.repository, user_id: principal.user.id });
      // The lifecycle filter runs in the query, before paging, so offset and limit page the filtered set.
      if (args.status === 'active') query.whereRaw(`coalesce(status, 'draft') not in (${TERMINAL_PLAN_STATUSES.map(() => '?').join(', ')})`, [...TERMINAL_PLAN_STATUSES]);
      else if (args.status && args.status !== 'all') query.where('status', args.status);
      const rows = await query
        .select('draft_id', 'repository', 'name', 'initial_prompt', 'context_config', 'generation_trace',
          'refinement_result', 'status', 'mcp_revision', 'paused', 'created_at', 'updated_at')
        .orderBy('created_at', 'desc').orderBy('draft_id', 'desc').offset(args.offset).limit(args.limit);
      const planIds = rows.map(row => row.draft_id);
      const issueRows = planIds.length
        ? await db('plan_issues').whereIn('draft_id', planIds)
          .select('draft_id', 'pr_number', 'status', 'agent_alias', 'model_name').orderBy('id')
        : [];
      const issuesByPlan = new Map<string, Record<string, unknown>[]>();
      for (const issue of issueRows) {
        const issues = issuesByPlan.get(issue.draft_id) ?? [];
        issues.push(issue);
        issuesByPlan.set(issue.draft_id, issues);
      }
      const now = Date.now();
      const relationLimit = planRelationLimit(rows.length);
      const plans = rows.map(row => summarizePlan(row, issuesByPlan.get(row.draft_id) ?? [], now, relationLimit));
      const pullRequests = plans.flatMap(plan => plan.pull_requests as Record<string, unknown>[]);
      await markMergedPullRequests(db, args.repository, pullRequests, { number: 'number', state: 'state' });
      return ok({ plans, nextOffset: rows.length === args.limit ? args.offset + args.limit : null });
    } });
  tools.push({ name: 'get_plan', description: 'Read your plan, revision and published issue/task handles, and spend: what the plan has cost so far in USD (planning, implementation attempts and pull request work as model cost, plus breakdown.computeUsd: the list price of the measured compute usage of the plan runs, counted in the total and by the spend ceiling; per issue; lowerBound while a linked task runs or has no recorded cost). spendCeiling is the ceiling that applies (maxPlanCostUsd on the plan, else the instance default_max_plan_cost_usd) with spentUsd, remainingUsd and reached, or null without one; pause_reason is spend_ceiling (with pause_details: spentUsd, ceilingUsd) when the ceiling paused the plan, null for a manual pause. For a published, unfinished plan, preflight lists the errors and warnings an epic or auto-merge start of its pending issues would report (assumes names the issues and mode). epicOnComplete is the epic finalization policy of the plan (none, review or merge; set with implement_plan). dependencyLinksReadback says whether a graph epic reads the GitHub "blocked by" links back (authoritative: github) or keeps the stored dependencies (authoritative: database, with the reason, e.g. links that failed at publish or plan_dependency_links_readback off); epicQueue.issueStates[].waitingOnExternal lists open issues outside the plan holding an issue, with blockedReason explaining it. baseBranch is the branch the plan\'s work targets (its epic pull request, or the pull requests of a plan without an epic); null means the repository default branch. Several plans can share one base branch as an integration branch; implement_plan creates it from the default branch head when it does not exist. landedAt is when the plan\'s work reached its base branch (its epic pull request merged, or, without an epic, its last issue merged), or null while it has not. dependsOnPlans lists the plans that must land before this plan starts (planId, name, repository, landedAt; one in a repository outside this grant is hidden: true, without details); waitingStart is null, or the start implement_plan stored while a prerequisite had not landed (source, requestedAt, issues, waitingFor: the prerequisites not landed yet). onPrerequisitesLanded is what happens when the last prerequisite lands (none, generate or generate_and_start), executionSettings the stored settings a generate_and_start plan starts with (null without models), and deferredGeneration how far that chain got (null before it ran; step generating, generated, publishing, published, start_requested while the start has not run, done once notified or started, or stopped with failedStep and reason, a refused start included). epicTrackingIssue is the number of the plan\'s GitHub tracking issue (created when an epic plan starts with the instance setting epic_tracking_issue_enabled on; its sub-issues are the plan\'s issues), or null without one. mcp_revision is an MCP-internal optimistic-concurrency token (not shown in the web UI); pass it as expectedRevision to guard later edits.', scope: 'read', readOnly: true, schema: z.object(planShape).strict(), target,
    run: async ({ principal, args }) => {
      const draft = await db('task_drafts').where({ draft_id: args.planId }).first(columns);
      const attachments = JSON.parse(draft.attachments || '[]');
      const spend = await readPlanSpendForResponse(args.planId, db);
      const context = parseContextConfig(draft.context_config);
      const revisions = await listPlanRevisions(db, args.planId);
      return ok({ ...draft, context_config: undefined, plan_cause: undefined, landed_at: undefined, landedAt: draft.landed_at ?? null, epicTrackingIssue: storedEpicTrackingIssue(context), baseBranch: typeof context.baseBranch === 'string' && context.baseBranch.trim() ? context.baseBranch.trim() : null, epicOnComplete: resolveEpicOnComplete(context.epicOnComplete), publication: context.pendingPublicationEpic || context.pendingEpicSetup ? { state: 'pending_epic' } : publicationSummary(context.publication), dependencyLinks: summarizePlanDependencyLinks(context.dependencyLinks),
        // Whether graph epics schedule by the GitHub "blocked by" links (read back) or by the stored copy, and why.
        dependencyLinksReadback: await readPlanDependencyReadbackSummary(args.planId, draft.context_config, db),
        attachments: attachments.map(({ id, originalName, mimeType, size }: Record<string, unknown>) => ({ id, originalName, mimeType, size })),
        plan: draft.plan_json ? JSON.parse(draft.plan_json) : [], plan_json: undefined,
        revisionHistory: {
          count: revisions.length,
          currentCause: draft.plan_cause || 'unknown',
          latest: revisions.slice(0, 10).map(revision => ({
            revisionId: revision.revision_id,
            cause: revision.cause,
            replacedAt: revision.replaced_at,
            issueCount: revision.issue_count,
            titles: revision.titles.slice(0, 5),
          })),
          tools: ['list_plan_revisions', 'get_plan_revision', 'restore_plan_revision'],
        },
        epicQueue: summarizeEpicQueue(await getEpicExecutionQueue(args.planId, { database: db })),
        // What an unattended start of every pending issue would report (null once nothing is pending or the plan finished).
        preflight: await readPlanPreflight(args.planId, draft.status, db),
        issues: (await db('plan_issues').where({ draft_id: args.planId }).limit(100)).map(withPlanIssueDependencies),
        // Linked plans outside this grant's repositories are counted but not described.
        dependsOnPlans: visiblePrerequisites(principal, await listPlanPrerequisites(args.planId, { database: db })),
        waitingStart: visibleWaitingState(principal, await readPlanWaitingState(args.planId, { database: db })),
        ...deferredGenerationSummary(draft.context_config),
        spend, ...await readPlanPauseAndCeiling(draft, db, spend?.totalUsd) });
    } });
  // A plan created with items is ready to review: 'draft' means "no plan yet"
  // everywhere else (Studio shows only the prompt for it).
  tools.push({ name: 'create_plan', description: 'Create a draft plan only. This does not publish issues or start execution. With plan items the draft opens in Studio at Review. dependsOnPlans names plans that must land before this one starts: implement_plan then waits for them. onPrerequisitesLanded (generate or generate_and_start, with executionSettings) generates a plan created without items when the last of them lands.', scope: 'plan',
    schema: z.object({ ...mutationShape, repository: repositorySchema, name: z.string().min(1).max(256), prompt: textSchema, plan: plan.optional(), todoIds: z.array(z.uuid()).max(20).optional(), dependsOnPlans: dependsOnPlansSchema.optional(), ...deferredShape }).strict(),
    run: async ({ principal, args }) => {
      const id = randomUUID(), status = args.plan?.length ? 'review' : 'draft';
      const prepared = args.plan ? prepareMcpPlan(args.plan) : undefined;
      await db.transaction(async tx => {
        const todoIds = [...new Set<string>(args.todoIds || [])];
        if (todoIds.length && (await tx('repo_todos').where({ user_id: principal.user.id, repository: args.repository }).whereIn('todo_id', todoIds)).length !== todoIds.length) throw new McpError('NOT_FOUND', 'Selected TODOs must belong to you in this repository.', 404);
        await tx('task_drafts').insert({ draft_id: id, user_id: principal.user.id, repository: args.repository, name: args.name, initial_prompt: args.prompt,
          plan_json: prepared ? prepared.serialized : null, plan_cause: prepared ? 'manual_edit' : null, status });
        if (todoIds.length) await tx('repo_todos').whereIn('todo_id', todoIds).update({ linked_draft_id: id, updated_at: tx.fn.now() });
        if (args.dependsOnPlans?.length) await applyPlanPrerequisites(id, args.dependsOnPlans, principal, tx);
        if (args.onPrerequisitesLanded !== undefined || args.executionSettings !== undefined) await applyMcpDeferredGeneration(id, args, principal, tx);
      });
      const created = args.onPrerequisitesLanded !== undefined || args.executionSettings !== undefined
        ? deferredGenerationSummary((await db('task_drafts').where({ draft_id: id }).first('context_config'))?.context_config) : {};
      return ok({ planId: id, revision: 0, status, ...(args.dependsOnPlans ? { dependsOnPlans: visiblePrerequisites(principal, await listPlanPrerequisites(id, { database: db })) } : {}), ...created });
    } });
  tools.push({ name: 'update_plan', description: 'Update a draft using its exact revision. Read the plan again on a conflict. dependsOnPlans replaces the plans that must land before this plan starts; it can be changed alone on a published plan until the plan starts. onPrerequisitesLanded and executionSettings set what happens when the last prerequisite lands (see create_plan); removing every prerequisite of a plan set to generate is refused (PLAN_DEFERRED_GENERATION_NO_PREREQUISITES).', scope: 'plan', target,
    schema: z.object({ ...mutationShape, ...planShape, expectedRevision: z.number().int().min(0), name: z.string().min(1).max(256).optional(), prompt: textSchema.optional(), plan: plan.optional(), dependsOnPlans: dependsOnPlansSchema.optional(), ...deferredShape }).strict(),
    run: async ({ principal, args }) => {
      const prepared = args.plan === undefined ? undefined : prepareMcpPlan(args.plan);
      // Content edits need an idle plan; prerequisites alone may change on a published plan that has not started.
      const editsContent = args.name !== undefined || args.prompt !== undefined || args.plan !== undefined;
      await db.transaction(async tx => {
        if (editsContent && await tx('task_drafts').where({ draft_id: args.planId, user_id: principal.user.id, mcp_revision: args.expectedRevision }).first('draft_id')) {
          try { await assertDraftPublicationEditable(tx, args.planId, principal.user.id, { planJson: args.plan }); }
          catch (error) {
            if (error instanceof DraftPublicationError) throw new McpError(error.code ?? 'PRECONDITION_FAILED', error.message, error.status);
            throw error;
          }
        }
        const query = tx('task_drafts').where({ draft_id: args.planId, user_id: principal.user.id, mcp_revision: args.expectedRevision });
        if (editsContent || args.dependsOnPlans === undefined) query.whereIn('status', ['draft', 'review', 'approved', 'failed']);
        const changed = await query.update({
          ...(args.name !== undefined ? { name: args.name } : {}), ...(args.prompt !== undefined ? { initial_prompt: args.prompt } : {}),
          ...(prepared !== undefined ? planStorageUpdates(tx, prepared, 'manual_edit') : {}),
          ...(args.plan?.length ? { status: tx.raw('CASE WHEN ?? = ? THEN ? ELSE ?? END', ['status', 'draft', 'review', 'status']) } : {}),
          updated_at: tx.fn.now(), mcp_revision: args.expectedRevision + 1,
        });
        if (!changed) throw new McpError('STALE_REVISION', 'Plan changed or an operation is active. Read it again before updating.', 409);
        if (args.dependsOnPlans !== undefined) await applyPlanPrerequisites(args.planId, args.dependsOnPlans, principal, tx);
        // Also checks a prerequisite change against a stored setting: a deferred plan keeps at least one prerequisite.
        if (args.dependsOnPlans !== undefined || args.onPrerequisitesLanded !== undefined || args.executionSettings !== undefined) {
          await applyMcpDeferredGeneration(args.planId, args, principal, tx);
        }
      });
      const deferred = args.onPrerequisitesLanded !== undefined || args.executionSettings !== undefined
        ? deferredGenerationSummary((await db('task_drafts').where({ draft_id: args.planId }).first('context_config'))?.context_config) : {};
      return ok({ planId: args.planId, revision: args.expectedRevision + 1,
        ...(args.dependsOnPlans !== undefined ? { dependsOnPlans: visiblePrerequisites(principal, await listPlanPrerequisites(args.planId, { database: db })) } : {}), ...deferred });
    } });
  addCancelPlanStartTool(tools, deps, target);
  tools.push({ name: 'list_plan_revisions', description: 'List earlier versions of your plan, newest first, with their task titles. Every generation, refinement, edit or restore keeps the plan it replaced.', scope: 'read', readOnly: true,
    schema: z.object(planShape).strict(), target, run: async ({ args }) => {
      const revisions = await listPlanRevisions(db, args.planId);
      return ok({ planId: args.planId,
        currentCause: revisions[0]?.currentCause ?? await getCurrentPlanCause(db, args.planId), revisions });
    } });
  tools.push({ name: 'get_plan_revision', description: 'Read the full tasks of one earlier plan version from list_plan_revisions.', scope: 'read', readOnly: true,
    schema: z.object({ ...planShape, revisionId: z.number().int().positive() }).strict(), target, run: async ({ args }) => {
      const revision = await getPlanRevision(db, args.planId, args.revisionId);
      if (!revision) throw new McpError('NOT_FOUND', 'Plan revision not found.', 404);
      return ok(revision);
    } });
  tools.push({ name: 'restore_plan_revision', description: 'Make an earlier plan version current again at an exact revision. The replaced plan stays in the history, so a restore can be undone. Published or busy plans cannot be restored.', scope: 'plan', target,
    schema: z.object({ ...mutationShape, ...planShape, expectedRevision: z.number().int().min(0), revisionId: z.number().int().positive() }).strict(), run: async ({ args }) => {
      const result = await restorePlanRevision(db, args.planId, args.revisionId, { expectedRevision: args.expectedRevision });
      if (!result.restored && result.reason === 'not_found') throw new McpError('NOT_FOUND', 'Plan revision not found.', 404);
      if (!result.restored) throw new McpError('STALE_REVISION', 'Plan changed, is busy or was already published. Read it again before restoring.', 409);
      return ok({ planId: args.planId, revision: result.revision, status: 'review', plan: result.plan });
    } });
  addDeletePlanTool(tools, deps, target);
  workflow(tools, { name: 'generate_plan', description: 'Start generating a plan with a configured model. Poll the plan for progress.', scope: 'plan', target,
    schema: z.object({ ...mutationShape, ...planShape, generationModel: idSchema, baseBranch: idSchema.optional(), granularity: z.enum(['single', 'balanced', 'granular']).default('balanced') }).strict() }, planner.generate, args => ({ body: { draftId: args.planId, generationModel: args.generationModel, baseBranch: args.baseBranch, granularity: args.granularity } }));
  tools.push({ name: 'refine_plan', description: 'Refine your current plan with an instruction and exact revision.', scope: 'plan', target,
    schema: z.object({ ...mutationShape, ...planShape, expectedRevision: z.number().int().min(0), instruction: textSchema, generationModel: idSchema.optional() }).strict(), run: async ({ principal, args }) => {
      const draft = await db('task_drafts').where({ draft_id: args.planId, mcp_revision: args.expectedRevision }).first();
      if (!draft) throw new McpError('STALE_REVISION', 'Plan revision changed.', 409);
      const response = await callWorkflow(planner.refine, principal, { body: { draftId: args.planId, expectedRevision: args.expectedRevision, plan: JSON.parse(draft.plan_json), instruction: args.instruction, generationModel: args.generationModel } });
      return { status: response.status, data: { ...response.data as Record<string, unknown>, planId: args.planId } };
    } });
  const pauseDescriptions = {
    pause: 'Pause implementation scheduling for your plan: no new issue starts until resume_plan. Running tasks and open pull requests continue. Returns pauseReason (null for a manual pause).',
    resume: 'Resume implementation scheduling for your plan. A plan paused by its spend ceiling (pauseReason spend_ceiling) is refused with PLAN_SPEND_CEILING_REACHED while its spend is still at or above the ceiling; raise or clear maxPlanCostUsd (update the plan execution settings) first.',
  };
  for (const action of ['pause', 'resume'] as const) workflow(tools, { name: `${action}_plan`, description: pauseDescriptions[action], scope: 'execute', target, schema: z.object({ ...mutationShape, ...planShape }).strict() }, action === 'pause' ? planner.pauseDraftExecution : planner.resumeDraftExecution, (args, principal) => ({ params: { id: args.planId },
    ...(action === 'resume' ? { planDependencyRequest: scopedPlanDependencyRead(principal, args.repository, (target, write) => policy.repository(principal, target, write)) } : {}) }));

  tools.push({ name: 'publish_plan', description: 'Publish your approved plan as GitHub issues without starting implementation. Requires the exact revision.', scope: 'publish', target,
    // eslint-disable-next-line complexity -- publication recovery deliberately keeps claim, adoption and failure transitions in one auditable operation.
    schema: z.object({ ...mutationShape, ...planShape, expectedRevision: z.number().int().min(0), resume: z.boolean().default(false) }).strict(), run: async ({ principal, args, operationId }) => {
      const draft = await db('task_drafts').where({ draft_id: args.planId, mcp_revision: args.expectedRevision }).first();
      if (!draft) throw new McpError('STALE_REVISION', 'Plan revision changed.', 409);
      const initialContext = parseContextConfig(draft.context_config);
      const publicationTask = initialContext.mode === 'import'
        ? planTask.extend({ body: textSchema.or(z.literal('')), implementation: textSchema.or(z.literal('')) })
        : planTask;
      const publicationPlan = z.array(publicationTask.extend({ issue_number: z.number().int().positive().optional(), issue_url: z.string().url().optional() })).min(1).max(50);
      // Older drafts get item ids here. The claim below stores them before any
      // issue records one, so an interrupted attempt's resume reads the same ids.
      const storedTasks = validatePublicationPlan(draft.plan_json, publicationPlan);
      const tasks = publicationPlanItems(storedTasks);
      const [owner, repo] = args.repository.split('/');
      // Epic helpers update the context themselves. Compare the current snapshot
      // when releasing the obligation so a concurrent change cannot be erased.
      const epicClaimLost = () => new McpError('PUBLICATION_CLAIM_LOST', 'Epic publication no longer owns this plan revision.', 409);
      const finishEpic = async (token: string, planJson: string, children: number[]) => {
        // Context-only writes advance MCP's edit revision; the exact published plan bytes and
        // unique server-owned token are the stable revision identity for this continuation.
        const pending = () => db('task_drafts').where({ draft_id: args.planId, user_id: principal.user.id, repository: args.repository, status: 'executed', plan_json: planJson })
          .whereRaw("json_extract(context_config, '$.pendingPublicationEpic') = ?", [token]);
        const snapshot = await pending().first('context_config');
        if (!snapshot) throw epicClaimLost();
        const trackingDeps = { database: db, fence: (row: Record<string, unknown>) => row.draft_id === args.planId && row.user_id === principal.user.id &&
          row.repository === args.repository && row.status === 'executed' && row.plan_json === planJson && parseContextConfig(row.context_config).pendingPublicationEpic === token,
          request: async (route: string, params: Record<string, unknown>) => {
          const before = await pending().first('context_config');
          await policy.repository(principal, args.repository, !route.startsWith('GET '));
          if (!before || !await pending().where({ context_config: before.context_config }).first('draft_id')) throw epicClaimLost();
          return withinPublicationLease(Date.now() + PUBLICATION_LEASE_MS, signal => principal.github.request(route, { ...params, request: { signal } }));
        } };
        let trackingIssue = storedEpicTrackingIssue(snapshot.context_config);
        if (trackingIssue === null) {
          trackingIssue = await ensureEpicTrackingIssue({ draftId: args.planId, owner, repo, publication: true }, { ...trackingDeps, enabled: true });
        } else {
          await syncEpicTrackingIssue(args.planId, trackingDeps);
        }
        const latest = await pending().first('context_config');
        if (!latest) throw epicClaimLost();
        const context = parseContextConfig(latest.context_config);
        if (epicTrackingSetupComplete(context, children)) {
          delete context.pendingPublicationEpic;
          const cleared = await pending().where({ context_config: latest.context_config }).update({ context_config: JSON.stringify(context) });
          if (!cleared && !await pending().first('draft_id')) throw epicClaimLost();
          return Boolean(cleared);
        }
        return false;
      };
      if (args.resume && draft.status === 'executed' && typeof initialContext.pendingPublicationEpic === 'string') {
        const rows = await db('plan_issues').where({ draft_id: args.planId }).select('repository', 'issue_number', 'plan_item_id');
        const issues = storedTasks.map(task => ({ number: Number(task.issue_number), url: task.issue_url, title: task.title }));
        if (rows.length !== storedTasks.length || new Set(issues.map(issue => issue.number)).size !== issues.length || storedTasks.some((task, index) => {
          const issue = issues[index];
          return !Number.isSafeInteger(issue.number) || issue.number <= 0 || !task.id ||
            !issueUrlMatches(issue.url, args.repository, issue.number) || rows.filter(row => row.repository === args.repository &&
              row.issue_number === issue.number && row.plan_item_id === task.id).length !== 1;
        })) throw new McpError('PRECONDITION_FAILED', 'Epic publication receipts no longer match the exact published plan; inspect the linked issues before retrying.', 409);
        const finished = await finishEpic(initialContext.pendingPublicationEpic, String(draft.plan_json), issues.map(issue => issue.number));
        return ok({ planId: args.planId, issues, resumed: true, adopted: [], ...(!finished && { pendingEpicSetup: true }), dependencyLinks: initialContext.dependencyLinks });
      }
      if (initialContext.pendingPublicationEpic != null || initialContext.pendingEpicSetup === true) {
        throw new McpError('PRECONDITION_FAILED', 'An Epic publication is unfinished. Resume its exact publication or deliberately revise before publishing again.', 409);
      }
      const assignedItemIds = tasks.some((task, index) => task.id !== storedTasks[index]?.id);
      const partial = args.resume ? partialPublication(initialContext.publication) : undefined;
      const active = args.resume ? parseActivePublication(initialContext.publication) : undefined;
      // A persisted callback result, an OS-verified dead process or a lapsed
      // claim lease permits marker reconciliation. Lifecycle timeout or
      // cancellation alone cannot prove that an invocation has stopped making
      // external requests; the lease can, because its owner aborts each issue
      // POST at the lease deadline. It is the only proof available after the
      // runtime restarted into a fresh PID namespace.
      const stoppedActiveAttempt = active ? await db('mcp_operations').where({
        id: active.attemptId, owner_id: principal.user.id, tool: 'publish_plan', repository: args.repository,
      }).whereIn('state', ['completed', 'failed', 'cancelled', 'unknown']).whereNotNull('result')
        .where('updated_at', '>=', Date.parse(active.claimedAt)).first('id') : undefined;
      // Settle the prior attempt's own receipt for anyone polling it. This only
      // reclassifies a result-less receipt as unknown; it never writes a result,
      // so it cannot supply the stopped-attempt evidence read above.
      if (active) await new McpOperations(db).markInterruptedInvocations(principal, active.attemptId);
      const priorPublication = partial ?? (active && (stoppedActiveAttempt || publicationOwnerStopped(active.owner)
        || publicationLeaseLapsed(active)) ? active : undefined);
      const previousStatus = String(draft.status || 'draft');
      if (args.resume && draft.status === 'executing' && active && !priorPublication) {
        // The owner may renew again, so the lapse time is a lower bound and this
        // stays non-retryable: a later resume needs a new idempotency key.
        throw new McpError('PRECONDITION_FAILED', 'Plan is not recoverable yet. Its prior publication attempt may still be running; resume with a new idempotencyKey once its claim has lapsed.', 409, {
          stage: 'precondition', details: { claimLapsesAt: new Date(publicationLeaseLapsesAt(active)).toISOString() },
        });
      }
      if (args.resume && (draft.status !== 'executing' || !priorPublication)) {
        throw new McpError('PRECONDITION_FAILED', 'Plan is not recoverable. Resume requires a partial publication or an active publication whose prior attempt has stopped.', 409);
      }
      const originalOperationId = priorPublication?.operationId ?? String(operationId);
      const claimedAt = Date.now();
      const activePublication: ActivePublication = { state: 'active', operationId: originalOperationId,
        attemptId: String(operationId), created: priorPublication?.created ?? [], claimedAt: new Date(claimedAt).toISOString(),
        renewedAt: new Date(claimedAt).toISOString(), owner: publicationOwner() };
      const activeContext: Record<string, unknown> = { ...initialContext, publication: activePublication };
      // The stored context and revision are this attempt's claim token. Each
      // lease renewal replaces both, so later claim predicates read the current values.
      let activeContextJson = JSON.stringify(activeContext);
      let leaseDeadline = claimedAt + PUBLICATION_LEASE_MS;
      const claim = db('task_drafts').where({ draft_id: args.planId, mcp_revision: args.expectedRevision });
      if (args.resume) claim.andWhere({ status: 'executing', context_config: draft.context_config });
      else claim.whereIn('status', ['draft', 'review', 'approved']);
      let claimedRevision = args.expectedRevision + 1;
      const claimed = await claim.update({ status: 'executing', context_config: activeContextJson,
        ...(assignedItemIds ? { plan_json: JSON.stringify(tasks) } : {}), updated_at: db.fn.now(), mcp_revision: claimedRevision });
      if (!claimed) throw new McpError('PRECONDITION_FAILED', args.resume
        ? 'Plan is no longer available to resume. Read it again and confirm its publication is still recoverable.'
        : 'Plan is already published or busy.', 409);
      const created = new Map<number, PublishedIssue>((priorPublication?.created ?? []).map(issue => [issue.index, issue]));
      const adopted: number[] = [];

      const ownsClaim = () => db('task_drafts').where({ draft_id: args.planId, status: 'executing',
        mcp_revision: claimedRevision, context_config: activeContextJson }).first('draft_id');
      const claimLost = () => new McpError('PUBLICATION_CLAIM_LOST',
        'The publication attempt no longer owns this plan. Inspect its current state before recovery.', 409,
        { stage: 'database', retryable: false });
      const assertClaim = async (): Promise<void> => {
        if (!await ownsClaim()) throw claimLost();
      };
      // Renewal doubles as the claim check: one statement proves this attempt
      // still owns the draft and restarts the lease that bounds its next issue
      // POST. A takeover compares the stored context and revision too, so it
      // cannot act on a lease that was renewed after it was read. The revision
      // is advanced here because the draft trigger would advance it regardless.
      const renewClaim = async (): Promise<void> => {
        const renewedAt = Date.now();
        const renewedContextJson = JSON.stringify({ ...activeContext,
          publication: { ...activePublication, renewedAt: new Date(renewedAt).toISOString() } });
        const renewed = await db('task_drafts').where({ draft_id: args.planId, status: 'executing',
          mcp_revision: claimedRevision, context_config: activeContextJson })
          .update({ context_config: renewedContextJson, mcp_revision: claimedRevision + 1 });
        if (!renewed) throw claimLost();
        activeContextJson = renewedContextJson;
        claimedRevision += 1;
        leaseDeadline = renewedAt + PUBLICATION_LEASE_MS;
      };

      const fail = async (error: unknown, failure: { index: number; title: string; step: PublicationStep;
        sideEffectsPossible?: boolean }): Promise<never> => {
        const classified = classifyError(error, { sideEffectsPossible: false });
        const outcomeUncertain = failure.sideEffectsPossible === true && classified.status >= 500;
        const cause = { code: classified.code, message: classified.message };
        const createdIssues = [...created.values()].sort((left, right) => left.index - right.index);
        const details = { failedIndex: failure.index, failedTitle: failure.title,
          step: failure.step, createdIssues, cause };
        if (!createdIssues.length && !args.resume && !outcomeUncertain) {
          const released = await db('task_drafts').where({ draft_id: args.planId, status: 'executing',
            mcp_revision: claimedRevision, context_config: activeContextJson })
            .update({ status: previousStatus, context_config: JSON.stringify(initialContext), updated_at: db.fn.now() });
          if (!released) await assertClaim();
          // The claim and its renewals advanced the revision, so a retry with the
          // caller's expectedRevision would fail as stale. Report the current one.
          const currentRevision = await db('task_drafts').where({ draft_id: args.planId }).first('mcp_revision').then(row => row?.mcp_revision, () => undefined);
          throw new McpError('PUBLISH_FAILED', `Plan publication failed while processing task ${failure.index + 1}.`, 409, {
            stage: failureStage(failure.step, classified.stage), retryable: classified.retryable, details: { ...details, currentRevision },
          });
        }
        const context: Record<string, unknown> = { ...activeContext };
        context.publication = { state: 'partial', operationId: originalOperationId, created: createdIssues,
          failedIndex: failure.index, failedAt: new Date().toISOString(), cause };
        const preserved = await db('task_drafts').where({ draft_id: args.planId, status: 'executing',
          mcp_revision: claimedRevision, context_config: activeContextJson })
          .update({ context_config: JSON.stringify(context), updated_at: db.fn.now() });
        if (!preserved) await assertClaim();
        throw new McpError('PUBLISH_PARTIAL', `Plan publication stopped after creating ${createdIssues.length} issue(s). Call publish_plan again with resume: true.`, 409, {
          stage: failureStage(failure.step, classified.stage), retryable: false, details,
        });
      };
      const requireClaim = async (failure: { index: number; title: string }, renew = false): Promise<void> => {
        try { await (renew ? renewClaim() : assertClaim()); }
        catch (error) {
          if (error instanceof McpError && error.code === 'PUBLICATION_CLAIM_LOST') throw error;
          await fail(error, { ...failure, step: 'verify_claim' });
        }
      };

      const recordIssue = async (number: number, index: number): Promise<void> => {
        // The authority check and insert share one statement, including after
        // a GitHub await. Losing the claim cannot append rows to a newer attempt.
        const inserted = await db.raw(`insert into \`plan_issues\` (draft_id, repository, issue_number, plan_item_id)
          select draft_id, ?, ?, ? from task_drafts
          where draft_id = ? and status = 'executing' and mcp_revision = ? and context_config = ?
          returning id`, [args.repository, number, String(tasks[index]?.id ?? '') || null, args.planId, claimedRevision, activeContextJson]);
        if (!inserted.length) await assertClaim();
      };
      const recordedRows: Array<{ issue_number: number; repository: string; plan_item_id: string | null }> = await (async () => {
        try { return await db('plan_issues').where({ draft_id: args.planId }).select('issue_number', 'repository', 'plan_item_id').orderBy('id'); }
        catch (error) {
          const firstMissing = tasks.findIndex((_task, index) => !created.has(index));
          const index = partial?.failedIndex ?? Math.max(firstMissing, 0);
          return fail(error, { index, title: String(tasks[index]?.title || `Task ${index + 1}`), step: 'load_issues' });
        }
      })();
      const recorded = new Set<number>();
      const invalidReceipt = () => new McpError('PRECONDITION_FAILED', 'Publication receipts do not match exact plan items. No new issue was created.', 409);
      try {
        if (created.size !== (priorPublication?.created.length ?? 0)) throw invalidReceipt();
        const receiptNumbers = new Set<number>();
        for (const [index, receipt] of created) {
          if (!tasks[index] || !issueUrlMatches(receipt.url, args.repository, receipt.number) || receiptNumbers.has(receipt.number)) throw invalidReceipt();
          receiptNumbers.add(receipt.number);
        }
        for (const row of recordedRows) {
          if (row.repository !== args.repository || !Number.isSafeInteger(row.issue_number) || row.issue_number <= 0 || recorded.has(row.issue_number)) throw invalidReceipt();
          const number = row.issue_number;
          const receipt = [...created.values()].find(issue => issue.number === number);
          const linked = tasks.flatMap((task, index) => task.issue_number === number && issueUrlMatches(task.issue_url, args.repository, number) ? [index] : []);
          const index = row.plan_item_id !== null ? tasks.findIndex(task => task.id === row.plan_item_id) : receipt?.index ?? (linked.length === 1 ? linked[0] : -1);
          // A legacy row is safe only when a durable per-item receipt or explicit persisted task link establishes its identity.
          if (index < 0 || (receipt && receipt.index !== index) || (created.has(index) && created.get(index)!.number !== number)) throw invalidReceipt();
          if (!created.has(index)) created.set(index, { index, number, url: `https://github.com/${args.repository}/issues/${number}` });
          recorded.add(number);
        }
      } catch (error) {
        const index = Math.max(0, tasks.findIndex((_task, candidate) => !created.has(candidate)));
        await fail(error, { index, title: String(tasks[index]?.title || `Task ${index + 1}`), step: 'load_issues' });
      }
      for (const issue of [...created.values()].sort((left, right) => left.index - right.index)) {
        if (recorded.has(issue.number)) continue;
        try {
          await recordIssue(issue.number, issue.index);
          recorded.add(issue.number);
        } catch (error) {
          await fail(error, { index: issue.index,
            title: String(tasks[issue.index]?.title || `Task ${issue.index + 1}`), step: 'record_issue' });
        }
      }

      for (const [index, task] of tasks.entries()) {
        if (created.has(index)) continue;
        // Never retry an uncertain POST: the durable operation and draft
        // claim and marker recovery prevent a replay after an uncertain response.
        try { await policy.repository(principal, args.repository, true); }
        catch (error) { await fail(error, { index, title: String(task.title), step: 'authorize' }); }
        // One renewal per task, placed directly before its issue is created or adopted.
        await requireClaim({ index, title: String(task.title) }, !args.resume);
        let issue: { number: number; url: string; title: string; id?: number } | undefined;
        if (args.resume) {
          try {
            const floor = [...created.values()].reduce<number | undefined>((highest, candidate) =>
              highest === undefined || candidate.number > highest ? candidate.number : highest, undefined);
            const lookup = await findMarkedIssue(principal, args.repository,
              { operationId: originalOperationId, index, afterIssueNumber: floor });
            if (lookup.state === 'found') issue = lookup.issue;
            else if (lookup.state === 'incomplete') throw new McpError('MARKER_LOOKUP_INCOMPLETE',
              'Recovery could not search the complete publication window. No new issue was created.', 409,
              { stage: 'github', retryable: false });
          }
          catch (error) { await fail(error, { index, title: String(task.title), step: 'create_issue' }); }
          await requireClaim({ index, title: String(task.title) }, true);
        }
        if (!issue) {
          const createIssue = (type?: string) => withinPublicationLease(leaseDeadline, signal => principal.github.request('POST /repos/{owner}/{repo}/issues', { owner, repo, title: String(task.title),
            body: `${task.body}${task.implementation ? `\n\n## Implementation\n${task.implementation}` : ''}${task.notes ? `\n\n## Notes\n${task.notes}` : ''}\n\n<!-- propr-mcp:${originalOperationId}:${index} -->`, labels: ['propr-planned'],
            ...(type ? { type } : {}), request: { signal } }));
          const createFailure = (error: unknown) => {
            const sent = !(error instanceof McpError && error.code === PUBLICATION_LEASE_EXPIRED);
            return fail(error, { index, title: String(task.title), step: sent ? 'create_issue' : 'verify_claim', sideEffectsPossible: sent });
          };
          const response = await createIssue(planItemIssueType(task)).catch(async error => {
            if (!isUnsupportedIssueTypeError(error)) return createFailure(error);
            try { await policy.repository(principal, args.repository, true); }
            catch (authError) { return fail(authError, { index, title: String(task.title), step: 'authorize' }); }
            await requireClaim({ index, title: String(task.title) });
            return createIssue().catch(createFailure);
          });
          issue = { number: response.data.number, url: response.data.html_url, title: response.data.title, ...(typeof response.data.id === 'number' ? { id: response.data.id } : {}) };
        } else adopted.push(index);
        if (!issue) throw new McpError('INTERNAL_ERROR', 'Issue publication returned no result.', 500, { stage: 'internal' });
        const published = { index, number: issue.number, url: issue.url, ...(issue.id !== undefined ? { id: issue.id } : {}) };
        created.set(index, published);
        try {
          await recordIssue(issue.number, index);
          recorded.add(issue.number);
        } catch (error) { await fail(error, { index, title: String(task.title), step: 'record_issue' }); }
      }
      try {
        const claim = { planId: args.planId, repository: args.repository, revision: claimedRevision, contextConfig: activeContextJson };
        if (!await recordPublishedDependencies(db, claim, tasks, tasks.map((_task, index) => created.get(index)?.number))) await assertClaim();
      } catch (error) {
        if (error instanceof McpError && error.code === 'PUBLICATION_CLAIM_LOST') throw error;
        const index = tasks.length - 1;
        await fail(error, { index, title: String(tasks[index]?.title || `Task ${index + 1}`), step: 'record_issue' });
      }
      // Second pass, once every issue exists: GitHub "blocked by" links. Best
      // effort; only losing the claim (or failing to renew it) stops publication.
      const dependencyLinks = await linkPublishedDependencies({ principal, authorizeRepository: (repository, write) => policy.repository(principal, repository, write), repository: args.repository, tasks, issues: created, leaseDeadline: () => leaseDeadline,
        renewClaim: () => requireClaim({ index: tasks.length - 1, title: String(tasks.at(-1)?.title || `Task ${tasks.length}`) }, true) });
      const issues = tasks.map((task, index) => ({ ...created.get(index)!, title: String(task.title) }))
        .map(({ number, url, title }) => ({ number, url, title }));
      const finalContext: Record<string, unknown> = { ...activeContext };
      delete finalContext.publication;
      // A new publication writes its own links: an earlier read-back no longer vouches for the stored dependencies.
      delete finalContext[DEPENDENCY_LINKS_READBACK_KEY];
      if (dependencyLinks) finalContext.dependencyLinks = dependencyLinks; else delete finalContext.dependencyLinks;
      const linkedTasks = tasks.map((task, index) => ({ ...task,
        issue_number: created.get(index)!.number, issue_url: created.get(index)!.url }));
      const needsEpic = storedEpicTrackingIssue(finalContext) !== null || (tasks.length > 1 && finalContext.useEpic === true
        && await loadEpicTrackingIssueEnabled((key, fallback) => getConfigWithClient(key, fallback, db)));
      if (needsEpic) finalContext.pendingPublicationEpic = activePublication.attemptId;
      const completed = await (async () => {
        try {
          return await db('task_drafts').where({ draft_id: args.planId, status: 'executing',
            mcp_revision: claimedRevision, context_config: activeContextJson }).update({
            status: 'executed', context_config: JSON.stringify(finalContext), plan_json: JSON.stringify(linkedTasks), updated_at: db.fn.now(),
          });
        } catch (error) {
          const index = tasks.length - 1;
          return fail(error, { index, title: String(tasks[index]?.title || `Task ${index + 1}`), step: 'complete' });
        }
      })();
      if (!completed) await requireClaim({ index: tasks.length - 1, title: String(tasks.at(-1)?.title || `Task ${tasks.length}`) });
      const finished = !needsEpic || await finishEpic(activePublication.attemptId, JSON.stringify(linkedTasks), issues.map(issue => issue.number));
      return ok({ planId: args.planId, issues, resumed: Boolean(args.resume), adopted, ...(!finished && { pendingEpicSetup: true }), ...(dependencyLinks ? { dependencyLinks } : {}) });
    } });

  addPlanImplementationTool(tools, deps, planner, target);
  addPlanQueueTools(tools, deps, target);
}
