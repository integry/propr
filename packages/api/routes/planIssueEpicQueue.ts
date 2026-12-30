import * as core from '@propr/core';
import { parseDependsOnIssues, parseUnresolvedDependsOn } from '@propr/shared';
import { getLlmLabel, getOrCreateEpicLabel } from './planIssueHelpers.js';
import { persistEffectiveUltrafixSettings } from './planIssueConfigSync.js';
import type { ImplementationSettingsOverrides } from './planIssueRouteUtils.js';

export class EpicQueueRequestError extends Error {
  readonly status: number = 409;
}

/**
 * How a REST epic request schedules its issues: a chain (the default) or the plan's dependency graph.
 * `advanceOn`: when a sequential epic starts its next issue; absent keeps the REST default (on any
 * terminal outcome). A graph advances on merge only.
 */
export interface EpicScheduling { mode: 'sequential' | 'graph'; maxParallel?: number; advanceOn?: 'merged' | 'terminal' }

/** An invalid combination of epic scheduling options in a REST implement request. */
export class EpicSchedulingError extends EpicQueueRequestError {
  override readonly status = 400;
}

const MAX_EPIC_PARALLEL = 20;
/** Rejects scheduling options that do not combine; the default stays a sequential epic. */
export function parseEpicScheduling(body: { epicExecution?: unknown; maxParallel?: unknown; epicAdvanceOn?: unknown }, useEpic: boolean, modelCount: number): EpicScheduling {
  const { epicExecution, maxParallel, epicAdvanceOn } = body;
  if (epicExecution !== undefined && epicExecution !== 'sequential' && epicExecution !== 'graph') {
    throw new EpicSchedulingError('epicExecution must be "sequential" or "graph"');
  }
  const mode = epicExecution ?? 'sequential';
  if (mode === 'graph' && !useEpic) throw new EpicSchedulingError('epicExecution "graph" requires useEpic: true');
  if (mode === 'graph' && modelCount > 1) {
    throw new EpicSchedulingError('Graph epics require one model per issue: comparing models would create multiple PRs into the same epic branch');
  }
  const advanceOn = parseEpicAdvanceOn(epicAdvanceOn, mode, useEpic);
  const scheduling: EpicScheduling = advanceOn ? { mode, advanceOn } : { mode };
  if (maxParallel === undefined) return scheduling;
  if (mode !== 'graph') throw new EpicSchedulingError('maxParallel applies only to epicExecution "graph"');
  if (typeof maxParallel !== 'number' || !Number.isInteger(maxParallel) || maxParallel < 1 || maxParallel > MAX_EPIC_PARALLEL) {
    throw new EpicSchedulingError(`maxParallel must be an integer from 1 to ${MAX_EPIC_PARALLEL}`);
  }
  return { ...scheduling, maxParallel };
}

/** `epicAdvanceOn` of a REST epic request: `merged` or `terminal`; a graph advances on merge only. */
function parseEpicAdvanceOn(value: unknown, mode: EpicScheduling['mode'], useEpic: boolean): EpicScheduling['advanceOn'] {
  if (value === undefined || value === null) return undefined;
  if (value !== 'merged' && value !== 'terminal') throw new EpicSchedulingError('epicAdvanceOn must be "merged" or "terminal"');
  if (!useEpic) throw new EpicSchedulingError('epicAdvanceOn applies only to an epic (useEpic: true)');
  if (mode === 'graph' && value !== 'merged') throw new EpicSchedulingError('epicExecution "graph" advances only on merge: omit epicAdvanceOn or use "merged"');
  return value;
}

/**
 * A graph epic starts with the first pending issue whose prerequisites are merged; the others
 * keep publication order and start as their prerequisites merge, within the limit.
 */
function graphExecutionOrder(issues: core.PlanIssue[], pending: core.PlanIssue[], issueNumber: number,
  externalBlockers?: ReadonlyMap<number, readonly core.EpicExternalBlocker[]>) {
  // A prerequisite whose publication failed can never merge, so its dependant is not independent.
  const unpublished = pending.flatMap(issue => {
    const ids = parseUnresolvedDependsOn((issue as core.PlanIssue & { depends_on_issues?: unknown }).depends_on_issues);
    return ids.length ? [`#${issue.issue_number} depends on ${ids.map(id => `"${id}"`).join(', ')}`] : [];
  });
  if (unpublished.length) {
    throw new EpicQueueRequestError(`A graph epic needs every prerequisite published, but ${unpublished.join('; ')}, which has no issue because its publication failed. Run the remaining issues as a sequential epic.`);
  }
  const dependsOn = new Map(issues.map(issue => [issue.issue_number,
    parseDependsOnIssues((issue as core.PlanIssue & { depends_on_issues?: unknown }).depends_on_issues)]));
  const merged = new Set(issues.filter(issue => issue.status === core.PlanIssueStatus.MERGED).map(issue => issue.issue_number));
  const issueNumbers = pending.map(issue => issue.issue_number);
  const ordered = core.orderGraphExecution({ issues: issueNumbers, dependsOn, mergedOutside: merged, externalBlockers });
  // Every issue that could start waits only for open issues outside the plan: the execution is created
  // without dispatching anything, and the recovery sweep starts each issue once its outside blockers close.
  const graph = ordered.order === null ? core.orderGraphExecution({ issues: issueNumbers, dependsOn, mergedOutside: merged }) : ordered;
  if (graph.order === null) throw new EpicQueueRequestError('No pending issue is ready: every one waits for a prerequisite that is not merged.');
  if (graph.head !== issueNumber) throw new EpicQueueRequestError(`Implement issue #${graph.head}, the first pending issue whose prerequisites are merged, to start the epic.`);
  return { order: graph.order, dependsOn, externalBlockers: externalBlockers ? new Map(externalBlockers) : undefined,
    waitsExternally: ordered.order === null };
}

/**
 * The preflight of an unattended start, given the issues the start would run. It throws to
 * refuse the start; it is called before any queue row is created or anything is dispatched.
 */
export type StartPreflight = (selected: number[], options?: { dependencyCycle?: readonly number[] | null }) => Promise<void>;

/**
 * A plan whose epic execution is running keeps running as that epic: an individual-task request
 * (useEpic false) would start an issue outside the epic branch, contradicting the running execution.
 */
export async function assertConsistentWithRunningEpic(draftId: string, useEpic: boolean): Promise<void> {
  if (useEpic) return;
  const running = await core.getEpicExecutionQueue(draftId);
  if (running?.status === 'active' && running.useEpic) {
    throw new EpicQueueRequestError('This plan is running as an epic. Add the remaining issues to the epic with Queue remaining, or wait for the epic to finish before starting individual tasks.');
  }
}

/**
 * A graph epic reads the GitHub "blocked by" links of its pending issues first; they may rewire the stored
 * prerequisites (the issues are read again then). Other starts read nothing.
 */
async function readBackGraphLinks(draftId: string, issues: core.PlanIssue[], scheduling: EpicScheduling | undefined, request?: core.GitHubRequest):
  Promise<{ issues: core.PlanIssue[]; readback: Partial<core.PlanDependencyReadbackResult> }> {
  if (scheduling?.mode !== 'graph') return { issues, readback: {} };
  const readback = await core.readBackPlanDependencyLinks(draftId,
    { issues: issues.filter(issue => issue.status === core.PlanIssueStatus.PENDING).map(issue => issue.issue_number), request });
  return { issues: readback.changed?.length ? await core.getPlanIssuesByDraft(draftId) : issues, readback };
}

/** Creates a requested epic execution; a plan that already runs one is refused as a request error. */
async function createRequestedEpicQueue(input: Parameters<typeof core.createEpicExecutionQueue>[0]): Promise<core.EpicExecutionQueue> {
  try {
    return await core.createEpicExecutionQueue(input);
  } catch (error) {
    if ((error as Error).message.includes('active epic execution queue')) throw new EpicQueueRequestError((error as Error).message);
    throw error;
  }
}

/**
 * The order an epic start runs its pending issues in; the requested issue must head it. A graph's ordering judges the
 * stored prerequisites, which a read-back that found a cycle in the GitHub links left unchanged: when that ordering
 * refuses the start, the preflight runs first so the refusal names the cycle. An acknowledged one still meets the refusal.
 */
async function orderEpicStart(params: { issues: core.PlanIssue[]; published: core.PlanIssue[]; issueNumber: number;
  scheduling?: EpicScheduling; readback: Partial<core.PlanDependencyReadbackResult>; preflight?: StartPreflight }) {
  const { issues, published, issueNumber, readback } = params;
  try {
    const graph = params.scheduling?.mode === 'graph' ? graphExecutionOrder(issues, published, issueNumber, readback.externalBlockers) : null;
    const pending = graph ? graph.order.map(number => published.find(issue => issue.issue_number === number)!) : published;
    if (pending[0]?.issue_number !== issueNumber) {
      throw new EpicQueueRequestError('Implement the first pending issue to start the epic.');
    }
    return { graph, pending };
  } catch (error) {
    if (readback.cycle?.length && error instanceof EpicQueueRequestError) {
      await params.preflight?.(published.map(issue => issue.issue_number), { dependencyCycle: readback.cycle });
    }
    throw error;
  }
}

/** UI/API epic requests claim the remaining published issues before dispatching the head. */
export async function enqueueEpicImplementation(params: {
  draftId: string;
  issueNumber: number;
  repository: string;
  autoMerge: boolean;
  contextConfig: Record<string, unknown> | null;
  headSelection?: { agent_alias: string; model_name: string };
  scheduling?: EpicScheduling;
  dependencyRequest?: core.GitHubRequest;
  preflight?: StartPreflight;
  implement: (queue?: core.EpicExecutionQueue) => Promise<unknown>;
}): Promise<unknown> {
  const {
    db,
    getEpicExecutionQueue,
    getPlanIssuesByDraft,
    isInProgressStatus,
    PlanIssueStatus,
    readyEpicExecutionQueue,
  } = core;
  const { draftId, issueNumber, repository, autoMerge } = params;
  const existing = await getEpicExecutionQueue(draftId);
  if (existing?.status === 'active') throw new EpicQueueRequestError('An active epic execution queue already exists for this plan.');
  const loaded = await getPlanIssuesByDraft(draftId);
  if (loaded.some(issue => isInProgressStatus(issue.status))) {
    throw new EpicQueueRequestError('Wait for the running plan issues to finish before implementing the remaining epic.');
  }
  const { issues, readback } = await readBackGraphLinks(draftId, loaded, params.scheduling, params.dependencyRequest);
  const published = issues.filter(issue => issue.status === PlanIssueStatus.PENDING).sort((left, right) => left.id - right.id);
  const { graph, pending } = await orderEpicStart({ issues, published, issueNumber, scheduling: params.scheduling, readback,
    preflight: params.preflight });
  await params.preflight?.(pending.map(issue => issue.issue_number), { dependencyCycle: readback.cycle });
  if (graph?.waitsExternally) {
    return startExternallyWaitingGraph({ draftId, repository, autoMerge, contextConfig: params.contextConfig, scheduling: params.scheduling,
      headSelection: params.headSelection, pending, dependsOn: graph.dependsOn, externalBlockers: graph.externalBlockers });
  }
  // Like the retired UI chain, a closed or failed issue does not hold the remaining sequential epic, unless the
  // request asks to advance on merge only. A graph waits for merged prerequisites, so it advances on merge only.
  const queue = await createRequestedEpicQueue({ draftId, repository, issues: pending.map(issue => issue.issue_number),
    advanceOn: graph ? 'merged' : params.scheduling?.advanceOn ?? 'terminal', autoMerge, headSelection: params.headSelection, ready: false, headStartedAt: Date.now(),
    ...(graph ? { mode: 'graph' as const, maxParallel: params.scheduling?.maxParallel ?? null, dependsOn: graph.dependsOn,
      externalBlockers: graph.externalBlockers } : {}) });
  // A rejected implementation can already have published labels or queued work.
  // Keep recovery and finalization owed when the external outcome is uncertain.
  let result: unknown;
  try { result = await params.implement(queue); }
  catch (error) {
    await core.cancelUnstartedEpicExecutionQueue(queue).catch(() => false);
    throw error;
  }
  // Every durable child owns its own GitHub setup. The immutable head
  // reservation also provides the deterministic epic ref before GitHub has it.
  if (await core.readIssueDispatchMode(core.db) === 'durable') {
    await readyEpicExecutionQueue(draftId, queue.executionId);
    return result;
  }
  // The head establishes the epic branch. Configure successors without starting them,
  // preserving each issue's selected model and effective ultrafix settings.
  const draft = await db('task_drafts').where({ draft_id: draftId }).first('context_config');
  const context = typeof draft.context_config === 'string' ? JSON.parse(draft.context_config) : draft.context_config;
  if (typeof context?.epicLabel !== 'string') throw new Error('Epic branch selector is missing for queued issues');
  await configureQueuedSuccessors({ draftId, executionId: queue.executionId, repository, issues: pending.slice(1), epicLabel: context.epicLabel,
    autoMerge, contextConfig: params.contextConfig });
  await readyEpicExecutionQueue(draftId, queue.executionId);
  return result;
}

/**
 * A graph epic none of whose issues can start yet because each ready one waits for an open issue outside the plan.
 * Its execution is created without dispatching anything. Legacy setup establishes the branch here; durable setup waits for
 * an owned child. The recovery sweep starts each issue once its outside
 * blockers close. Setup that fails withdraws the execution, which never dispatched.
 */
async function startExternallyWaitingGraph(params: {
  draftId: string; repository: string; autoMerge: boolean; contextConfig: Record<string, unknown> | null; scheduling?: EpicScheduling;
  headSelection?: { agent_alias: string; model_name: string }; pending: core.PlanIssue[];
  dependsOn: Map<number, number[]>; externalBlockers?: ReadonlyMap<number, readonly core.EpicExternalBlocker[]>;
}): Promise<unknown> {
  const { draftId, repository, autoMerge, pending } = params;
  // No headStartedAt: nothing is dispatched by this request.
  const queue = await createRequestedEpicQueue({ draftId, repository, issues: pending.map(issue => issue.issue_number),
    advanceOn: 'merged', autoMerge, headSelection: params.headSelection, ready: false,
    mode: 'graph', maxParallel: params.scheduling?.maxParallel ?? null, dependsOn: params.dependsOn, externalBlockers: params.externalBlockers });
  try {
    const mode = await core.readIssueDispatchMode(core.db);
    if (mode === 'transition') throw new EpicQueueRequestError('Issue dispatch is paused for cutover');
    if (mode === 'legacy') {
      const epicLabel = await establishPlanEpic(draftId, repository, pending[0].issue_number);
      // The requested issue keeps the model the request selected, as a dispatched head would.
      const issues = pending.map((issue, index) => index === 0 && params.headSelection ? { ...issue, ...params.headSelection } : issue);
      await configureQueuedSuccessors({ draftId, executionId: queue.executionId, repository, issues, epicLabel, autoMerge, contextConfig: params.contextConfig });
    }
  } catch (error) {
    await core.withdrawUnstartedEpicExecutionQueue(draftId, queue.executionId);
    throw error;
  }
  await core.readyEpicExecutionQueue(draftId, queue.executionId);
  return { success: true, executionId: queue.executionId, started: [], queued: pending.map(issue => issue.issue_number), waitingOnExternal: true,
    message: 'Every issue that could start waits for an open issue outside the plan. The epic execution is queued; each issue starts once its outside blockers close.' };
}

/**
 * Creates (or reuses) the plan's epic branch and label without starting an issue, and returns the label once it is
 * stored on the plan: the queue's later dispatches read it from there, and without it they would target the default branch.
 */
export async function establishPlanEpic(draftId: string, repository: string, firstIssueNumber: number): Promise<string> {
  const [owner, repo] = repository.split('/');
  const read = async () => {
    const draft = await core.db('task_drafts').where({ draft_id: draftId }).first('name', 'context_config');
    const raw = draft?.context_config;
    const context = (typeof raw === 'string' ? JSON.parse(raw || '{}') : raw ?? {}) as Record<string, unknown>;
    return { name: typeof draft?.name === 'string' ? draft.name : '', context };
  };
  const { name, context } = await read();
  const correlationId = `epic-establish-${draftId}`;
  await getOrCreateEpicLabel({ draftId, owner, repo, planName: name || 'Unnamed Plan', firstIssueNumber, contextConfig: context,
    correlationId, labelLogger: core.logger.withCorrelation(correlationId), db: core.db });
  const stored = (await read()).context.epicLabel;
  if (typeof stored !== 'string' || !stored) throw new Error('Epic branch selector could not be stored for the queued epic');
  return stored;
}

/**
 * Non-epic auto-merge requests queue the remaining pending issues behind the requested one,
 * so each merge (or failed task) starts the next issue as the retired UI chain did.
 */
export async function enqueueAutoMergeImplementation(params: {
  draftId: string;
  issueNumber: number;
  repository: string;
  contextConfig: Record<string, unknown> | null;
  headSelection?: { agent_alias: string; model_name: string };
  preflight?: StartPreflight;
  implement: (queue?: core.EpicExecutionQueue) => Promise<unknown>;
}): Promise<unknown> {
  const { createEpicExecutionQueue, getEpicExecutionQueue, getPlanIssuesByDraft, PlanIssueStatus } = core;
  const { draftId, issueNumber, repository } = params;
  // An active queue already owns progression and skips issues started out of band.
  if ((await getEpicExecutionQueue(draftId))?.status === 'active') return params.implement();
  const issues = await getPlanIssuesByDraft(draftId);
  const head = issues.find(issue => issue.issue_number === issueNumber);
  const successors = issues.filter(issue => issue.status === PlanIssueStatus.PENDING && issue.issue_number !== issueNumber)
    .sort((left, right) => left.id - right.id);
  if (head?.status !== PlanIssueStatus.PENDING) return params.implement();
  // A lone auto-merge start runs unattended too, so it gets the same preflight as a chain.
  await params.preflight?.([issueNumber, ...successors.map(issue => issue.issue_number)]);
  if (!successors.length) return params.implement();
  let queue: core.EpicExecutionQueue;
  try {
    queue = await createEpicExecutionQueue({ draftId, repository, issues: [issueNumber, ...successors.map(issue => issue.issue_number)],
      advanceOn: 'terminal', autoMerge: true, useEpic: false, headSelection: params.headSelection, ready: false, headStartedAt: Date.now() });
  } catch (error) {
    if (!(error as Error).message.includes('active epic execution queue')) throw error;
    return params.implement();
  }
  let result: unknown;
  try { result = await params.implement(queue); }
  catch (error) {
    await core.cancelUnstartedEpicExecutionQueue(queue).catch(() => false);
    throw error;
  }
  await configureQueuedSuccessors({ draftId, executionId: queue.executionId, repository, issues: successors, autoMerge: true, contextConfig: params.contextConfig });
  await core.readyEpicExecutionQueue(draftId, queue.executionId);
  return result;
}

/** Persist each successor's model and ultrafix settings, then sync selectors without a processing label. */
async function configureQueuedSuccessors(params: {
  draftId: string; executionId: string; repository: string; issues: core.PlanIssue[]; epicLabel?: string; autoMerge: boolean;
  contextConfig: Record<string, unknown> | null;
}): Promise<void> {
  const { draftId, repository, epicLabel, autoMerge } = params;
  const mode = await core.readIssueDispatchMode(core.db);
  if (mode === 'transition') throw new EpicQueueRequestError('Issue dispatch is paused for cutover');
  if (mode === 'durable') return; // each child binds and publishes its own selection
  const octokit = await core.getAuthenticatedOctokit();
  const canConfigure = async () => {
    const current = await core.getEpicExecutionQueue(draftId);
    return current?.executionId === params.executionId && current.status === 'active' && !current.ready;
  };
  if (!await canConfigure()) throw new Error('Queue setup ownership was lost');
  const successors = await persistEffectiveUltrafixSettings({ draftId, issues: params.issues, contextConfig: params.contextConfig });
  for (const issue of successors) {
    const selection = issue.agent_alias && issue.model_name ? issue : await core.resolvePlanIssueDefaultSelection(issue);
    if (!await canConfigure()) throw new Error('Queue setup ownership was lost');
    await core.updatePlanIssue(draftId, issue.issue_number, { agent_alias: selection.agent_alias, model_name: selection.model_name });
    await syncQueuedEpicIssueSelectors({ draftId, repository, issueNumber: issue.issue_number,
      epicLabel, autoMerge, selection, octokit, canConfigure });
  }
}

/** Synchronize selectors without publishing the processing label. */
export async function syncQueuedEpicIssueSelectors(params: {
  draftId: string; repository: string; issueNumber: number; epicLabel?: string; autoMerge: boolean;
  selection: { agent_alias: string | null; model_name: string | null };
  canConfigure?: () => Promise<boolean>;
  octokit?: Awaited<ReturnType<typeof core.getAuthenticatedOctokit>>;
}): Promise<void> {
  const { draftId, repository, issueNumber, epicLabel, autoMerge, selection } = params;
  const octokit = params.octokit ?? await core.getAuthenticatedOctokit();
  const [owner, repo] = repository.split('/');
  const modelLabel = await getLlmLabel(selection.model_name, selection.agent_alias);
  if (!modelLabel) throw new Error(`Model selector is missing for queued issue #${issueNumber}`);
  const githubIssue = await octokit.request('GET /repos/{owner}/{repo}/issues/{issue_number}', { owner, repo, issue_number: issueNumber });
  const labels = githubIssue.data.labels.map(label => typeof label === 'string' ? label : label.name);
  const stale = labels.filter((label): label is string => !!label && (
    (label.startsWith('base-') && label !== epicLabel)
    || (label.startsWith('llm-') && label !== modelLabel) || (!autoMerge && label === 'auto-merge')));
  if (params.canConfigure && !await params.canConfigure()) throw new Error('Queue setup ownership was lost');
  const synced = await core.safeUpdateLabels({ octokit, owner, repo, issueNumber,
    logger: core.logger.withCorrelation(`epic-setup-${draftId}`) }, stale,
  [...(epicLabel ? [epicLabel] : []), modelLabel, ...(autoMerge ? ['auto-merge'] : [])]);
  if (!synced.success) throw new Error(`Failed to configure queued issue #${issueNumber}: ${synced.errors.join('; ')}`);
}

/**
 * Queues every pending issue behind the issues already in flight, without starting anything now.
 * The running issues head the queue, so each pending issue starts when the one before it finishes.
 * An active queue that does not yet own every pending issue is extended in place.
 */
export async function enqueueRemainingBehindRunning(params: {
  draftId: string;
  repository: string;
  useEpic: boolean;
  autoMerge: boolean;
  contextConfig: Record<string, unknown> | null;
  preflight?: StartPreflight;
  /** When the epic starts its next issue; absent: on any terminal outcome. */
  advanceOn?: 'merged' | 'terminal';
}): Promise<{ queued: number[]; alreadyQueued: boolean }> {
  const { createEpicExecutionQueue, getEpicExecutionQueue, getPlanIssuesByDraft, isInProgressStatus, PlanIssueStatus } = core;
  const { draftId, repository, useEpic, autoMerge, contextConfig } = params;
  if (!useEpic && !autoMerge) {
    throw new EpicQueueRequestError('Individual tasks only chain automatically when auto-merge is enabled.');
  }
  // Successors of an epic must target the branch the running head established.
  const epicLabel = typeof contextConfig?.epicLabel === 'string' ? contextConfig.epicLabel : undefined;
  if (useEpic && !epicLabel) {
    throw new EpicQueueRequestError('The running issues are not part of an epic yet; wait for them to finish before queueing the epic.');
  }
  const issues = await getPlanIssuesByDraft(draftId);
  const byId = (left: core.PlanIssue, right: core.PlanIssue) => left.id - right.id;
  const pending = issues.filter(issue => issue.status === PlanIssueStatus.PENDING).sort(byId);
  if (!pending.length) throw new EpicQueueRequestError('There are no pending issues to queue.');

  const existing = await getEpicExecutionQueue(draftId);
  if (existing?.status === 'active') return extendActiveQueue({ queue: existing, pending, epicLabel, contextConfig, preflight: params.preflight });

  const running = issues.filter(issue => isInProgressStatus(issue.status)).sort(byId);
  if (!running.length) throw new EpicQueueRequestError('Nothing is running; implement the first pending issue to start the queue.');
  await params.preflight?.([...running, ...pending].map(issue => issue.issue_number));
  let queue: core.EpicExecutionQueue;
  try {
    // The in-flight head is never dispatched by the queue: it advances when that issue finishes.
    queue = await createEpicExecutionQueue({ draftId, repository, issues: [...running, ...pending].map(issue => issue.issue_number),
      advanceOn: useEpic ? params.advanceOn ?? 'terminal' : 'terminal', autoMerge, useEpic, ready: false });
  } catch (error) {
    if ((error as Error).message.includes('active epic execution queue')) throw new EpicQueueRequestError((error as Error).message);
    throw error;
  }
  try {
    await configureQueuedSuccessors({ draftId, executionId: queue.executionId, repository, issues: pending, epicLabel: useEpic ? epicLabel : undefined,
      autoMerge, contextConfig });
  } catch (error) {
    // Nothing was dispatched, so a failed setup can be withdrawn and requested again.
    await core.cancelEpicExecutionQueue(draftId, queue.executionId);
    throw error;
  }
  // Starts nothing while the head runs; a head that finished meanwhile advances to the first pending issue.
  await core.readyEpicExecutionQueue(draftId, queue.executionId);
  return { queued: pending.map(issue => issue.issue_number), alreadyQueued: false };
}

/** An active queue that does not yet own every pending issue is extended in place. */
async function extendActiveQueue(params: {
  queue: core.EpicExecutionQueue; pending: core.PlanIssue[]; epicLabel?: string; contextConfig: Record<string, unknown> | null;
  preflight?: StartPreflight;
}): Promise<{ queued: number[]; alreadyQueued: boolean }> {
  const { queue, pending } = params;
  if (queue.mode === 'graph') throw new EpicQueueRequestError('A dependency-graph execution already owns this plan\'s issues; it starts each one as its prerequisites merge.');
  if (queue.parallel || !queue.ready) throw new EpicQueueRequestError('An execution is already being set up for this plan.');
  const owned = new Set(queue.items.filter(item => item.state !== 'done' && item.state !== 'skipped').map(item => item.issueNumber));
  const missing = pending.filter(issue => !owned.has(issue.issue_number));
  if (!missing.length) return { queued: pending.map(issue => issue.issue_number), alreadyQueued: true };
  // The queue's unfinished issues and the ones appended run as one unattended execution.
  await params.preflight?.([...owned, ...missing.map(issue => issue.issue_number)]);
  await appendToActiveQueue({ queue, issues: missing, epicLabel: queue.useEpic ? params.epicLabel : undefined, contextConfig: params.contextConfig });
  return { queued: pending.map(issue => issue.issue_number), alreadyQueued: false };
}

async function appendToActiveQueue(params: {
  queue: core.EpicExecutionQueue; issues: core.PlanIssue[]; epicLabel?: string; contextConfig: Record<string, unknown> | null;
}): Promise<void> {
  const { queue, epicLabel } = params;
  const mode = await core.readIssueDispatchMode(core.db);
  if (mode === 'transition') throw new EpicQueueRequestError('Issue dispatch is paused for cutover');
  if (mode === 'durable') {
    if (!await core.appendEpicQueueIssues(queue, params.issues.map(issue => issue.issue_number))) throw new EpicQueueRequestError('The plan execution changed; refresh and queue again.');
    return;
  }
  const octokit = await core.getAuthenticatedOctokit();
  const owned = async () => {
    const current = await core.getEpicExecutionQueue(queue.draftId);
    return current?.executionId === queue.executionId && current.status === 'active';
  };
  const successors = await persistEffectiveUltrafixSettings({ draftId: queue.draftId, issues: params.issues, contextConfig: params.contextConfig });
  for (const issue of successors) {
    const selection = issue.agent_alias && issue.model_name ? issue : await core.resolvePlanIssueDefaultSelection(issue);
    if (!await owned()) throw new EpicQueueRequestError('The plan execution changed; refresh and queue again.');
    await core.updatePlanIssue(queue.draftId, issue.issue_number, { agent_alias: selection.agent_alias, model_name: selection.model_name });
    await syncQueuedEpicIssueSelectors({ draftId: queue.draftId, repository: queue.repository, issueNumber: issue.issue_number,
      epicLabel, autoMerge: queue.autoMerge, selection, octokit, canConfigure: owned });
  }
  // Compare-and-swap on the per-issue rows so a concurrent advance or completion is not overwritten.
  const appended = await core.appendEpicQueueIssues(queue, params.issues.map(issue => issue.issue_number));
  if (!appended) throw new EpicQueueRequestError('The plan execution changed; refresh and queue again.');
}

export async function dispatchAdmittedImplementation({ enqueueEpics, useEpic, autoMerge, scheduling, queued, implement, dependencyRequest }: {
  enqueueEpics: boolean; useEpic: boolean; autoMerge: boolean; scheduling: ReturnType<typeof parseEpicScheduling>;
  queued: Parameters<typeof enqueueAutoMergeImplementation>[0]; implement: () => Promise<unknown>; dependencyRequest: () => core.GitHubRequest;
}): Promise<unknown> {
  if (enqueueEpics) await assertConsistentWithRunningEpic(queued.draftId, useEpic);
  return enqueueEpics && useEpic ? enqueueEpicImplementation({ ...queued, autoMerge, scheduling, dependencyRequest: dependencyRequest() })
    : enqueueEpics && autoMerge ? enqueueAutoMergeImplementation(queued) : implement();
}

/**
 * Per-request useEpic/autoMerge/epicOnComplete overrides describe how this start runs; store them on the draft so
 * Planner Studio shows the most recent start's settings. The start already happened, so a failure only logs.
 */
export async function recordStartedImplementationSettings(draftId: string, overrides: ImplementationSettingsOverrides): Promise<void> {
  if (overrides.useEpic === undefined && overrides.autoMerge === undefined && overrides.epicOnComplete === undefined) return;
  try {
    const { persistDraftExecutionSettings } = await import('./plannerExecutionSettings.js');
    await persistDraftExecutionSettings(core.db, draftId, overrides);
  } catch (error) {
    core.logger.warn({ draftId, err: error instanceof Error ? error.message : String(error) }, 'Failed to record execution settings for the started plan');
  }
}
