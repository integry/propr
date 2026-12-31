import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { assertDraftPublicationEditable, DraftPublicationError, listPlanPrerequisites, readPlanWaitingState, getEpicExecutionQueue, readPlanDependencyReadbackSummary, readPlanPreflight, summarizeEpicQueue, storedEpicTrackingIssue, summarizePlanDependencyLinks } from '@propr/core';
import { resolveEpicOnComplete, withPlanIssueDependencies } from '@propr/shared';
import type { createPlannerRoutes } from '../routes/plannerRoutes.js';
import { McpError } from './config.js';
import { callWorkflow } from './adapter.js';
import { type McpTool, type ToolDeps, addPlanImplementationTool, TERMINAL_PLAN_STATUSES, planScopeShape, planShape, mutationShape, pageShape, repositorySchema, textSchema, idSchema, ok, workflow, markMergedPullRequests } from './tools.js';
import { planRelationLimit, summarizePlan } from './listSummaries.js';
import { getCurrentPlanCause, getPlanRevision, listPlanRevisions, restorePlanRevision } from '../routes/plannerHelpers/planRevisions.js';
import { planStorageUpdates } from '../routes/plannerHelpers/validation.js';
import { readPlanSpendForResponse } from '../routes/planSpendRead.js';
import { readPlanPauseAndCeiling } from '../routes/planSpendCeilingGate.js';
import { prepareMcpPlan, scopedPlanDependencyRead } from './planItems.js';
import { parseContextConfig, publicationSummary } from './planPublication.js';
import { addPublishPlanTool, createPlanTaskSchema } from './toolsPlanPublish.js';
import { addPlanQueueTools } from './toolsPlanQueue.js';
import { addCancelPlanStartTool, applyPlanPrerequisites, dependsOnPlansSchema } from './toolsPlanPrerequisites.js';
import { addDeletePlanTool } from './toolsPlanDelete.js';
import { applyMcpDeferredGeneration, deferredGenerationShape, deferredGenerationSummary } from './toolsPlanDeferredGeneration.js';
import { visiblePrerequisites, visibleWaitingState } from './planPrerequisiteVisibility.js';

export { planEpicDispatch } from './epicDispatchPolicy.js';

const target = { table: 'task_drafts', column: 'draft_id', arg: 'planId', owner: 'user_id' };
const columns = ['draft_id', 'repository', 'name', 'initial_prompt', 'plan_json', 'plan_cause', 'attachments', 'context_config', 'status', 'mcp_revision', 'paused', 'paused_at', 'pause_reason', 'pause_details', 'landed_at', 'created_at', 'updated_at'];

export function addPlanningTools(tools: McpTool[], deps: ToolDeps, planner: ReturnType<typeof createPlannerRoutes>): void {
  const task = createPlanTaskSchema();
  // Retain the existing 50-item limit, including issue types and all internal
  // prerequisites. Rich external-blocker lists add a key and up to 20 elements per
  // task; cap that input variant to retain the MCP tool-input budget headroom.
  // Both variants are strict: a large plan cannot silently lose blockedByIssues.
  const maxPlanItems = 50;
  const plan = z.union([
    z.array(task.omit({ blockedByIssues: true })).min(1).max(maxPlanItems),
    z.array(task).min(1).max(29),
  ], {
    // Both branches reject oversized plans, so Zod otherwise reports only "Invalid input".
    error: ({ input }) => Array.isArray(input) && input.length > maxPlanItems
      ? `A plan may contain at most ${maxPlanItems} items.`
      : undefined,
  }).describe('Up to 50 items, including issueType; up to 29 items when any item supplies blockedByIssues (up to 20 per item). Omit empty blockedByIssues lists for larger plans.');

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
  tools.push({ name: 'get_plan', description: 'Read your plan, revision and published issue/task handles, and spend: what the plan has cost so far in USD (planning, implementation attempts and pull request work as model cost, plus breakdown.computeUsd: the list price of the measured compute usage of the plan runs, counted in the total and by the spend ceiling; per issue; lowerBound while a linked task runs or has no recorded cost). spendCeiling is the ceiling that applies (maxPlanCostUsd on the plan, else the instance default_max_plan_cost_usd) with spentUsd, remainingUsd and reached, or null without one; pause_reason is spend_ceiling (with pause_details: spentUsd, ceilingUsd) when the ceiling paused the plan, null for a manual pause. For a published, unfinished plan, preflight lists the errors and warnings an epic or auto-merge start of its pending issues would report (assumes names the issues and mode). epicOnComplete is the epic finalization policy of the plan (none, review or merge; set with implement_plan). dependencyLinksReadback says whether a graph epic reads the GitHub "blocked by" links back (authoritative: github) or keeps the stored dependencies (authoritative: database, with the reason, e.g. links that failed at publish or plan_dependency_links_readback off); epicQueue.issueStates[].waitingOnExternal lists open issues outside the plan holding an issue, with blockedReason explaining it. baseBranch is the branch the plan\'s work targets (its epic pull request, or the pull requests of a plan without an epic); null means the repository default branch. Several plans can share one base branch as an integration branch; implement_plan creates it from the default branch head when it does not exist. landedAt is when the plan\'s work reached its base branch (its epic pull request merged, or, without an epic, its last issue merged), or null while it has not. dependsOnPlans lists the plans that must land before this plan starts (planId, name, repository, landedAt; one in a repository outside this grant is hidden: true, without details); waitingStart is null, or the start implement_plan stored while a prerequisite had not landed (source, requestedAt, issues, waitingFor: the prerequisites not landed yet). onPrerequisitesLanded is what happens when the last prerequisite lands (none, generate or generate_and_start), executionSettings the stored settings a generate_and_start plan starts with (null without models), and deferredGeneration how far that chain got (null before it ran; step generating, generated, publishing, published, start_requested while the start has not run, done once notified or started, or stopped with failedStep and reason, a refused start included). epicTrackingIssue is the number of the plan\'s GitHub tracking issue (created at publication when Epic mode was selected, or when an epic plan starts, with epic_tracking_issue_enabled on; its task list shows the plan\'s issues and the available native sub-issue links), or null without one. mcp_revision is an MCP-internal optimistic-concurrency token (not shown in the web UI); pass it as expectedRevision to guard later edits.', scope: 'read', readOnly: true, schema: z.object(planShape).strict(), target,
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
  tools.push({ name: 'create_plan', description: 'Create a draft plan only. This does not publish issues or start execution. With plan items the draft opens in Studio at Review. Up to 50 items including issueType, or 29 if any supplies blockedByIssues (up to 20 per item). dependsOnPlans names plans that must land before this one starts: implement_plan then waits for them. onPrerequisitesLanded (generate or generate_and_start, with executionSettings) generates a plan created without items when the last of them lands.', scope: 'plan',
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
  tools.push({ name: 'update_plan', description: 'Update a draft using its exact revision. Read the plan again on a conflict. Up to 50 items including issueType, or 29 if any supplies blockedByIssues (up to 20 per item). dependsOnPlans replaces the plans that must land before this plan starts; it can be changed alone on a published plan until the plan starts. onPrerequisitesLanded and executionSettings set what happens when the last prerequisite lands (see create_plan); removing every prerequisite of a plan set to generate is refused (PLAN_DEFERRED_GENERATION_NO_PREREQUISITES).', scope: 'plan', target,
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

  addPublishPlanTool(tools, deps, target);

  addPlanImplementationTool(tools, deps, planner, target);
  addPlanQueueTools(tools, deps, target);
}
