import { loadEpicTrackingIssueEnabled } from '../config/configManagerEpicTrackingIssue.js';
import { randomUUID } from 'node:crypto';
import type { Knex } from 'knex';
import { db } from '../db/connection.js';
import { getAuthenticatedOctokit } from '../auth/githubAuth.js';
import logger from '../utils/logger.js';
import { generateAndSaveTaskTitle } from './taskExecutionHelpers.js';
import { resolveEpicTitleGenerationModel } from './epicTitleModel.js';
import { getEventPublisher } from '../utils/eventPublisher.js';
import { loadSummarizationSettings } from '../config/configManager.js';
import { resolveConfiguredModel } from '../config/configuredModel.js';
import { type PlanTask, type CreatedIssue } from './githubIssueService.js';
import { publishPlanTask, type PublishFailure } from './taskExecutionPublishTask.js';
import { recordPlanIssueDependencies } from '../config/planIssueDependencies.js';
import { syncPlanDependencyLinks, type GitHubRequest, type PlanDependencyLinksResult } from './planDependencyLinks.js';
import { ensureEpicTrackingIssue, epicTrackingSetupComplete, storedEpicTrackingIssue, syncEpicTrackingIssue } from './taskPlanning/epicTrackingIssue.js';
import { DEPENDENCY_LINKS_READBACK_KEY } from './taskPlanning/planDependencyReadback.js';
import { lockPlanRow } from './taskPlanning/planStartAdmission.js';
import { MARKER_KEY, PUBLICATION_RECEIPT_KEY, markerOf } from './taskPlanning/planDeferredGenerationSetting.js';
import {
  assertExecutionPublicationClaim, claimDraftPublication, DraftPublicationError, inspectPublication, parseContextConfig, parsePublicationPlan,
  type ExecutionPublicationClaim, type TaskDraft, type TaskExecutionContextConfig
} from './taskExecutionPublication.js';
export { parseContextConfig } from './taskExecutionPublication.js';

// Re-export Epic PR functions from separate module
export {
  ensureEpicPR,
  generateEpicBranchName,
  isEpicBranch,
  extractFirstIssueIdFromEpicBranch,
  EPIC_BRANCH_PATTERN,
  type EpicPRResult,
  type EnsureEpicPROptions
} from './epicPRService.js';

// Re-export types from githubIssueService for backwards compatibility
export type { CreatedIssue as IssueLink } from './githubIssueService.js';

export interface ExecutionResult {
  success: boolean;
  pendingEpicSetup?: boolean;
  alreadyExecuted?: boolean;
  results?: CreatedIssue[];
}

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

interface ValidatedDraftData {
  draft: TaskDraft;
  planJson: PlanTask[];
  owner: string;
  repoName: string;
  contextConfig: TaskExecutionContextConfig;
  reused: Map<number, CreatedIssue>;
}

export function buildExecutionContextConfig(
  existingConfig: TaskExecutionContextConfig,
  results: CreatedIssue[],
  failures: PublishFailure[]
): TaskExecutionContextConfig {
  const updatedConfig: TaskExecutionContextConfig = {
    ...existingConfig,
    executionResults: results,
    executedAt: new Date().toISOString()
  };

  if (failures.length > 0) {
    updatedConfig.executionFailures = failures;
  } else {
    delete updatedConfig.executionFailures;
  }

  return updatedConfig;
}

async function validateAndPrepareDraft(draftId: string, userId: string, claim?: ExecutionPublicationClaim): Promise<ValidatedDraftData> {
  const draft = claim ? await assertExecutionPublicationClaim(db, draftId, userId, claim)
    : await db<TaskDraft>('task_drafts').where({ draft_id: draftId }).first();
  if (!draft) throw new Error('Draft not found');
  if (draft.user_id !== userId) throw new Error('Unauthorized');
  if (draft.status !== 'executing') throw new Error(`Draft must be in 'executing' status. Current status: ${draft.status}`);

  const planJson = parsePublicationPlan(draft);
  const [owner, repoName] = draft.repository.split('/');
  if (!owner || !repoName) throw new Error(`Invalid repository format: ${draft.repository}`);
  const contextConfig = parseContextConfig(draft.context_config);
  const inspectionContext = { ...contextConfig };
  if (claim && 'deferred' in claim) delete inspectionContext[MARKER_KEY];
  if (claim && 'token' in claim) delete inspectionContext.restPublicationAttempt;
  const previousStatus = claim && 'previousStatus' in claim ? claim.previousStatus : draft.status;
  const inspection = await inspectPublication(db, { ...draft, status: previousStatus }, planJson, inspectionContext);
  if (inspection.complete) throw new Error('The publication already has all its issues; no new issue was created.');
  return { draft, planJson, owner, repoName, contextConfig, reused: inspection.reused };
}

/** Creates the GitHub issue of each plan item in order. */
async function publishPlanTasks(context: Omit<Parameters<typeof publishPlanTask>[0], 'task' | 'taskIndex'> & {
  planJson: PlanTask[];
  reused: Map<number, CreatedIssue>;
  beforeCreate: () => Promise<unknown>;
}): Promise<void> {
  const { planJson } = context;
  for (let i = 0; i < planJson.length; i++) {
    const existing = context.reused.get(i);
    if (existing) {
      context.results.push(existing);
      // Advance the same per-item progress cursor without creating or commenting on the issue.
      await context.eventPublisher.publishDraftUpdate({
        draftId: context.draftId, step: 'execution', status: 'in_progress',
        data: { createdCount: context.results.length, totalCount: context.totalCount, failedCount: context.failures.length,
          lastCreatedIssue: { number: existing.number, url: existing.url, title: existing.title }, reused: true },
      });
      continue;
    }
    await context.beforeCreate();
    const issue = await publishPlanTask({ ...context, task: planJson[i], taskIndex: i, beforeFallback: context.beforeCreate });
    if (issue) {
      // Update the task with issue information
      planJson[i].issue_number = issue.number;
      planJson[i].issue_url = issue.url;
    }

    if (i < planJson.length - 1) {
      await sleep(1000);
    }
  }
}

/** A confirmed GitHub issue is still an uncertain publication when its local tracking row is absent. */
async function recordUntrackedIssues(
  trx: Knex.Transaction, draft: TaskDraft, plan: PlanTask[], failures: PublishFailure[],
): Promise<Set<number>> {
  const rows = await trx('plan_issues').where({ draft_id: draft.draft_id }).select('issue_number', 'repository');
  const untracked = new Set<number>();
  for (const [taskIndex, task] of plan.entries()) {
    if (task.issue_number === undefined) continue;
    const matches = rows.filter(row => row.issue_number === task.issue_number);
    if (matches.length === 1 && matches[0].repository === draft.repository) continue;
    untracked.add(taskIndex);
    failures.push({
      taskIndex, taskId: task.id, title: task.title, creationRejected: false,
      error: `GitHub issue #${task.issue_number} was created, but its local tracking could not be recorded. Inspect the linked issue before publishing again.`,
    });
  }
  return untracked;
}

async function resolveExecutionClaim(draftId: string, userId: string, correlationId: string | undefined,
  admittedClaim: ExecutionPublicationClaim | undefined): Promise<ExecutionPublicationClaim | { alreadyExecuted: true; status: string } | undefined> {
  if (admittedClaim) return admittedClaim;
  // The legacy asynchronous entrypoint supplied a correlation id; it must not
  // be mistaken for a deliberate new publication or infer a replacement lease.
  if (correlationId !== undefined) throw new DraftPublicationError(409,
    'The publication no longer owns this plan. Inspect its issues before publishing again.', 'PUBLICATION_CLAIM_LOST');
  const current = await db<TaskDraft>('task_drafts').where({ draft_id: draftId }).first('status');
  if (current?.status === 'executing') return undefined;
  return claimDraftPublication(db, draftId, userId, { token: randomUUID(), deliberateRepublish: true });
}

interface PublishedPlanContext {
  octokit: Awaited<ReturnType<typeof getAuthenticatedOctokit>>;
  draft: TaskDraft; owner: string; repoName: string; results: CreatedIssue[];
  correlatedLogger: Pick<typeof logger, 'info' | 'warn' | 'debug'>; draftId: string; userId: string; claim?: ExecutionPublicationClaim;
}

async function syncPublishedDependencies({ octokit, draft, owner, repoName, planJson, results, correlatedLogger, draftId, userId, claim, externalIssueRequest }: PublishedPlanContext & { planJson: PlanTask[]; externalIssueRequest?: GitHubRequest }): Promise<PlanDependencyLinksResult | null | undefined> {
  let dependencyLinks: PlanDependencyLinksResult | null | undefined;

  // Second pass: link each issue on GitHub as blocked by its prerequisites.
  // Best effort; failures are recorded per link and never fail the publication.
  try {
    dependencyLinks = await syncPlanDependencyLinks({
      request: (route, parameters) => {
        const repository = `${parameters.owner}/${parameters.repo}`;
        if (repository.toLowerCase() === draft.repository.toLowerCase()) return octokit.request(route, parameters);
        if (!externalIssueRequest || !route.startsWith('GET ')) throw new Error('External prerequisite repository is not authorized by the caller');
        return externalIssueRequest(route, parameters);
      },
      owner,
      repo: repoName,
      plan: planJson,
      issueNumbers: planJson.map(task => task.issue_number),
      issueIds: new Map(results.flatMap(issue => issue.id === undefined ? [] : [[issue.number, issue.id] as [number, number]])),
      logger: correlatedLogger,
      beforeIssue: async () => { if (claim) await assertExecutionPublicationClaim(db, draftId, userId, claim); },
    });
  } catch (linkError) {
    correlatedLogger.warn({ draftId, err: (linkError as Error).message }, 'Failed to sync GitHub dependency links');
  }

  return dependencyLinks;
}

async function syncPublishedEpic({ octokit, draft, owner, repoName, results, correlatedLogger, draftId, userId, claim, enabled }: PublishedPlanContext & { enabled: boolean }): Promise<void> {
  if (!results.length) return;
  const current = claim ? await db!.transaction(trx => assertExecutionPublicationClaim(trx, draftId, userId, claim))
    : await db!('task_drafts').where({ draft_id: draftId }).first('*');
  const config = parseContextConfig(current.context_config);
  const fence = (row: Record<string, unknown>) => {
    if (row.user_id !== userId || row.repository !== draft.repository || row.status !== 'executing' || row.plan_json !== current.plan_json) return false;
    const context = parseContextConfig(row.context_config as TaskDraft['context_config']);
    if (claim && 'token' in claim) return context.restPublicationAttempt === claim.token && !context.restPublicationStopped;
    if (claim && 'deferred' in claim) {
      const marker = markerOf(context);
      return marker?.step === 'publishing' && marker.runId === claim.deferred.runId && marker.publishingAt === claim.deferred.publishingAt && !marker.publicationStopped;
    }
    return true;
  };
  const deps = { fence, request: async (route: string, parameters: Record<string, unknown>) => {
    const current = await db!('task_drafts').where({ draft_id: draftId }).first('*');
    if (!current || !fence(current)) throw new DraftPublicationError(409, 'Epic publication no longer owns this plan revision.', 'PUBLICATION_CLAIM_LOST');
    return octokit.request(route, parameters);
  }, log: correlatedLogger };
  if (enabled && config.useEpic && storedEpicTrackingIssue(config) === null) {
    await ensureEpicTrackingIssue({ draftId, owner, repo: repoName, publication: true }, { ...deps, enabled: true });
  } else {
    await syncEpicTrackingIssue(draftId, deps);
  }

}

async function emitExecutionCompletion({ draftId, eventPublisher, pendingEpicSetup, trackingFailures, failures, results, totalCount }: {
  draftId: string; eventPublisher: ReturnType<typeof getEventPublisher>; pendingEpicSetup: boolean; trackingFailures: number; failures: PublishFailure[]; results: CreatedIssue[]; totalCount: number;
}): Promise<void> {
  // Emit completion event
  await eventPublisher.publishDraftUpdate({
    draftId,
    step: 'execution',
    status: pendingEpicSetup || trackingFailures || failures.length === totalCount ? 'failed' : 'completed',
    ...((trackingFailures || pendingEpicSetup) ? { draftStatus: 'failed' as const } : {}),
    data: {
      createdCount: results.length - trackingFailures,
      ...(pendingEpicSetup ? { pendingEpicSetup: true, error: 'Epic setup is incomplete. Retry finalize to attach the published issues.' } : {}),
      ...(trackingFailures ? { error: 'GitHub issues were created but some local tracking could not be recorded. Inspect the linked issues before publishing again.' } : {}),
      totalCount,
      failedCount: failures.length,
      results: results.map(r => ({
        number: r.number,
        url: r.url,
        title: r.title
      }))
    }
  });

}

export async function executeDraft(draftId: string, userId: string, correlationId?: string, admittedClaim?: ExecutionPublicationClaim & { externalIssueRequest?: GitHubRequest }): Promise<ExecutionResult> {
  const correlatedLogger = correlationId ? logger.withCorrelation(correlationId) : logger;
  const eventPublisher = getEventPublisher();

  correlatedLogger.info({ draftId }, 'Starting draft execution');

  let validatedData;
  let claim: ExecutionPublicationClaim | undefined;
  try {
    const admitted = await resolveExecutionClaim(draftId, userId, correlationId, admittedClaim);
    if (admitted && 'alreadyExecuted' in admitted && admitted.alreadyExecuted) return { success: true, alreadyExecuted: true };
    claim = admitted;
    validatedData = await validateAndPrepareDraft(draftId, userId, claim);
  } catch (error) {
    // A retired publisher must not emit a failure for the plan's newer revision.
    if (error instanceof DraftPublicationError && error.code === 'PUBLICATION_CLAIM_LOST') throw error;
    // Emit failure event if validation fails
    await eventPublisher.publishDraftUpdate({
      draftId,
      step: 'execution',
      status: 'failed',
      data: {
        error: error instanceof Error ? error.message : 'Validation failed'
      }
    });
    throw error;
  }

  const { draft, planJson, owner, repoName, contextConfig, reused } = validatedData;
  const totalCount = planJson.length;

  // Emit initial progress event
  await eventPublisher.publishDraftUpdate({
    draftId,
    step: 'execution',
    status: 'in_progress',
    data: {
      createdCount: 0,
      totalCount,
      failedCount: 0
    }
  });

  try {
    const summarizationSettings = await loadSummarizationSettings();
    const titleGenerationModel = await resolveConfiguredModel(
      resolveEpicTitleGenerationModel(summarizationSettings.agent_alias),
    );
    await generateAndSaveTaskTitle({
      draftId,
      planJson,
      model: titleGenerationModel,
      owner,
      repoName,
      oldName: draft.name,
      correlationId,
      db
    });
  } catch (err) {
    correlatedLogger.warn({ err: (err as Error).message }, 'Failed to generate task title, keeping original name');
  }

  const octokit = await getAuthenticatedOctokit();
  const results: CreatedIssue[] = [];
  const failures: PublishFailure[] = [];

  correlatedLogger.info({ draftId, taskCount: planJson.length }, 'Creating GitHub issues');

  await publishPlanTasks({
    octokit, owner, repoName, draftId, repository: draft.repository, contextConfig, planJson, totalCount,
    results, failures, eventPublisher, correlatedLogger, correlationId, reused,
    beforeCreate: async () => claim ? assertExecutionPublicationClaim(db, draftId, userId, claim) : undefined,
  });

  const dependencyLinks = await syncPublishedDependencies({ octokit, draft, owner, repoName, planJson, results, correlatedLogger, draftId, userId, claim, externalIssueRequest: admittedClaim?.externalIssueRequest });

  const enabled = results.length > 0 && await loadEpicTrackingIssueEnabled();
  await syncPublishedEpic({ octokit, draft, owner, repoName, results, correlatedLogger, draftId, userId, claim, enabled });

  // The publication owns only its results and dependency receipt. Merge them into the
  // latest context so a setting or tracking issue saved during publication is not lost.
  const { trackingFailures, pendingEpicSetup } = await db!.transaction(async trx => {
    const current = claim ? await assertExecutionPublicationClaim(trx, draftId, userId, claim)
      : await lockPlanRow<{ context_config?: unknown }>(trx, draftId, ['context_config']);
    if (!current) throw new Error('Draft no longer exists');
    const untracked = await recordUntrackedIssues(trx, draft, planJson, failures);
    const updatedConfig = buildExecutionContextConfig(parseContextConfig(current.context_config as TaskDraft['context_config']), results, failures);
    const tracking = storedEpicTrackingIssue(updatedConfig);
    const pendingEpicSetup = results.length > 0 && (tracking !== null || (enabled && updatedConfig.useEpic === true)) &&
      !epicTrackingSetupComplete(updatedConfig, results.map(issue => issue.number));
    if (pendingEpicSetup) updatedConfig.pendingEpicSetup = true;
    else delete updatedConfig.pendingEpicSetup;
    delete updatedConfig[DEPENDENCY_LINKS_READBACK_KEY];
    if (dependencyLinks) updatedConfig.dependencyLinks = dependencyLinks;
    else delete updatedConfig.dependencyLinks;
    if (claim && 'token' in claim) delete updatedConfig.restPublicationAttempt;
    // Only the terminal transaction for this exact deferred claim proves its issue calls are complete.
    delete updatedConfig[PUBLICATION_RECEIPT_KEY];
    if (claim && 'deferred' in claim) updatedConfig[PUBLICATION_RECEIPT_KEY] = { ...claim.deferred };
    // Prerequisites resolve to issue numbers once the new and reused issues are known.
    const trackedPlan = planJson.map((task, index) => untracked.has(index) ? { ...task, issue_number: undefined } : task);
    await recordPlanIssueDependencies(draftId, trackedPlan, trx);
    await trx('task_drafts').where({ draft_id: draftId }).update({
      status: untracked.size || pendingEpicSetup ? 'failed' : 'executed', plan_json: JSON.stringify(planJson),
      context_config: JSON.stringify(updatedConfig), updated_at: trx.fn.now(),
    });
    return { trackingFailures: untracked.size, pendingEpicSetup };
  }).catch((error: unknown) => {
    if (error instanceof DraftPublicationError) throw error;
    // A DB error may contain a full SQL statement with plan/context values. The user
    // needs to know the remote work is uncertain, not see that raw statement.
    throw new Error('Publication could not record its GitHub issue results. Inspect GitHub and plan links before publishing again.', { cause: error });
  });


  await emitExecutionCompletion({ draftId, eventPublisher, pendingEpicSetup, trackingFailures, failures, results, totalCount });

  correlatedLogger.info({
    draftId,
    issuesCreated: results.length - reused.size,
    issuesReused: reused.size,
    issuesFailed: failures.length
  }, trackingFailures ? 'Draft publication requires tracking reconciliation' : 'Draft execution completed');

  // The result records known remote issues even when the publication needs local reconciliation.
  return { success: !pendingEpicSetup && results.length > 0, results, ...(pendingEpicSetup ? { pendingEpicSetup: true } : {}) };
}
