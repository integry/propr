import type { Knex } from 'knex';
import { normalizePlanItems } from '@propr/shared';
import type { CreatedIssue, PlanTask } from './githubIssueService.js';
import type { TaskDraftConfig } from './planning/planningTypes.js';
import type { PublishFailure } from './taskExecutionPublishTask.js';
import type { PlanDependencyLinksResult } from './planDependencyLinks.js';
import { BODY_ISSUES_KEY, CLAIM_KEY, CLOSED_KEY, CREATION_PENDING_KEY, EPIC_TRACKING_ISSUE_KEY, RETIRED_TRACKING_KEY, SUB_ISSUES_KEY, SUB_ISSUES_UNAVAILABLE_KEY, pendingCreationMarker, pendingCreationSince, retiredTrackingIdentities, storedEpicTrackingIssue, parseContext as parseEpicContext } from './taskPlanning/epicTrackingIssueStore.js';
import { lockPlanRow } from './taskPlanning/planStartAdmission.js';
import { DEPENDENCY_LINKS_READBACK_KEY } from './taskPlanning/planDependencyReadback.js';
import { markerOf, MARKER_KEY, PUBLICATION_RECEIPT_KEY, REQUESTER_KEY, SETTING_KEY, type DeferredMarker, type DeferredPublicationReceipt } from './taskPlanning/planDeferredGenerationSetting.js';

export interface TaskDraft {
  draft_id: string;
  user_id: string;
  repository: string;
  name: string;
  initial_prompt: string;
  plan_json: string | PlanTask[];
  context_config: string | TaskExecutionContextConfig;
  status: string;
  created_at: Date;
  updated_at: Date;
}

export type TaskExecutionContextConfig = Partial<TaskDraftConfig> & {
  useEpic?: boolean;
  pendingEpicSetup?: boolean;
  pendingPublicationEpic?: string;
  epicTrackingIssueSubIssues?: number[];
  autoMerge?: boolean;
  runUltrafix?: boolean;
  ultrafixGoal?: number | null;
  ultrafixMaxCycles?: number | null;
  executionResults?: CreatedIssue[];
  executionFailures?: PublishFailure[];
  executedAt?: string;
  dependencyLinks?: PlanDependencyLinksResult;
  dependencyLinksReadback?: unknown;
  restPublicationAttempt?: string;
  /** Written only after the admitted REST callback stopped. */
  restPublicationStopped?: string;
  publication?: unknown;
  deferredGeneration?: DeferredMarker;
  deferredPublicationReceipt?: DeferredPublicationReceipt;
  onPrerequisitesLanded?: unknown;
  deferredStartRequestedBy?: unknown;
};

const RE_FINALIZABLE_STATUSES = ['approved', 'executed', 'pr_created', 'merged', 'failed'];
const FRESH_STATUSES = ['review', 'approved', 'executing'];
const ALLOWED_STATUSES = ['review', ...RE_FINALIZABLE_STATUSES];

export class DraftPublicationError extends Error {
  constructor(readonly status: number, message: string, readonly code?: string) { super(message); }
}

export function parseContextConfig(contextConfig: string | TaskExecutionContextConfig): TaskExecutionContextConfig {
  if (!contextConfig) return {};
  if (typeof contextConfig !== 'string') return contextConfig ?? {};
  const parsed = JSON.parse(contextConfig) as unknown;
  if (!parsed) return {};
  if (typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as TaskExecutionContextConfig;
  throw new Error('Draft context_config must be a JSON object');
}

export function parsePublicationPlan(draft: TaskDraft): PlanTask[] {
  let storedPlan: PlanTask[];
  try { storedPlan = typeof draft.plan_json === 'string' ? JSON.parse(draft.plan_json) : draft.plan_json; }
  catch { throw new DraftPublicationError(400, 'Draft has an unreadable plan', 'PLAN_INVALID'); }
  if (!Array.isArray(storedPlan) || storedPlan.length === 0) {
    throw new DraftPublicationError(400, 'Draft has no tasks to execute', 'PLAN_INVALID');
  }
  const normalized = normalizePlanItems(storedPlan);
  if (!normalized.ok) throw new DraftPublicationError(400, normalized.message, 'PLAN_INVALID');
  return normalized.plan;
}

function uncertainPublication(): never {
  throw new DraftPublicationError(409,
    'The prior publication cannot be safely resumed. Check the existing GitHub issues and plan links before revising or publishing again; no new issues were created.',
    'PUBLICATION_UNCERTAIN');
}

type LinkedRow = { repository: string; issue_number: number; plan_item_id: string | null };
type LinkedItem = { row: LinkedRow; index: number };

/** Every existing row must map unambiguously to one existing task reference, within this draft's repository. */
function matchRows(rows: LinkedRow[], plan: PlanTask[], repository: string): LinkedItem[] {
  const links: LinkedItem[] = [];
  for (const [index, task] of plan.entries()) {
    if (task.issue_number === undefined && task.issue_url === undefined) continue;
    if (!Number.isSafeInteger(task.issue_number) || Number(task.issue_number) <= 0) uncertainPublication();
    const matching = rows.filter(row => row.issue_number === task.issue_number && row.repository === repository);
    if (matching.length !== 1) uncertainPublication();
    const row = matching[0];
    if (row.plan_item_id !== null && row.plan_item_id !== task.id) uncertainPublication();
    if (links.some(link => link.row.issue_number === row.issue_number)) uncertainPublication();
    links.push({ row, index });
  }
  if (links.length !== rows.length) uncertainPublication();
  return links;
}

export interface PublicationInspection {
  complete: boolean;
  reused: Map<number, CreatedIssue>;
}

function exactResults(links: LinkedItem[], plan: PlanTask[], context: TaskExecutionContextConfig): Map<number, CreatedIssue> {
  const results = context.executionResults;
  if (!Array.isArray(results) || results.length !== links.length) uncertainPublication();
  const reused = new Map<number, CreatedIssue>();
  for (const { row, index } of links) {
    const task = plan[index];
    const receipts = results.filter(result => result && result.number === row.issue_number);
    if (!row.plan_item_id || row.plan_item_id !== task.id || receipts.length !== 1) uncertainPublication();
    const result = receipts[0];
    if (typeof result.url !== 'string' || result.url !== task.issue_url || typeof result.title !== 'string') uncertainPublication();
    // The local row establishes the issue number in this repository. A prior REST id
    // stored in editable context_config is not authority for a GitHub dependency write;
    // let the dependency linker resolve it through the repository's issue endpoint.
    reused.set(index, { number: result.number, url: result.url, title: result.title });
  }
  return reused;
}

/** Missing items are retried only after the previous issue creation was definitely rejected. */
function assertRejectedItems(plan: PlanTask[], reused: Map<number, CreatedIssue>, failures: PublishFailure[] | undefined): void {
  if (!Array.isArray(failures) || failures.length !== plan.length - reused.size) uncertainPublication();
  for (const [index, task] of plan.entries()) {
    if (reused.has(index)) continue;
    const matches = failures.filter(failure => failure && failure.taskId === task.id);
    if (matches.length !== 1 || matches[0].creationRejected !== true) uncertainPublication();
  }
}

function freshPublication(draft: TaskDraft, context: TaskExecutionContextConfig): boolean {
  return FRESH_STATUSES.includes(draft.status) && !hasPublicationContextFields(contextRecord(context)) && !hasDeferredPublicationMarker(contextRecord(context));
}

function hasRestPublicationMarker(context: TaskExecutionContextConfig): boolean {
  return Object.hasOwn(context, 'restPublicationAttempt') || Object.hasOwn(context, 'restPublicationStopped');
}

export async function inspectPublication(
  database: Knex,
  draft: TaskDraft,
  plan: PlanTask[],
  context: TaskExecutionContextConfig,
): Promise<PublicationInspection> {
  if (context.publication != null || context.pendingPublicationEpic != null || hasRestPublicationMarker(context)) uncertainPublication();
  const rows = await database('plan_issues').where({ draft_id: draft.draft_id })
    .select('repository', 'issue_number', 'plan_item_id') as LinkedRow[];
  const links = matchRows(rows, plan, draft.repository);
  // A complete linked plan is a no-op, including legacy plans lacking item-id receipts.
  if (links.length === plan.length && !context.pendingEpicSetup && !context.executionFailures?.length) return { complete: true, reused: new Map() };
  // Only a stopped deferred callback may reuse its definitive per-item receipts.
  // An active, legacy or lease-only marker may represent another ongoing POST.
  if (hasDeferredPublicationMarker(contextRecord(context)) && !verifiedStoppedDeferred(contextRecord(context))) uncertainPublication();
  if (!links.length && freshPublication(draft, context)) return { complete: false, reused: new Map() };
  const reused = exactResults(links, plan, context);
  if (reused.size !== plan.length || context.executionFailures?.length) assertRejectedItems(plan, reused, context.executionFailures);
  return { complete: false, reused };
}

function withoutPublicationResults(context: TaskExecutionContextConfig): TaskExecutionContextConfig {
  const next = { ...context };
  delete next.executionResults;
  delete next.executionFailures;
  delete next.executedAt;
  delete next.restPublicationAttempt;
  delete next.restPublicationStopped;
  delete next.publication;
  delete next[PUBLICATION_RECEIPT_KEY];
  delete next.dependencyLinks;
  delete next[DEPENDENCY_LINKS_READBACK_KEY];
  const record = contextRecord(context);
  const retired = retiredTrackingIdentities(record);
  const tracking = storedEpicTrackingIssue(record);
  const pending = pendingCreationSince(record);
  const marker = pendingCreationMarker(record);
  if (tracking !== null && !retired.some(entry => 'number' in entry && entry.number === tracking)) retired.push({ number: tracking });
  if (pending !== null && !retired.some(entry => 'since' in entry && entry.since === pending && entry.marker === marker)) {
    retired.push({ since: pending, ...(marker ? { marker } : {}) });
  }
  for (const key of EPIC_PUBLICATION_FIELDS) delete (next as Record<string, unknown>)[key];
  if (retired.length) (next as Record<string, unknown>)[RETIRED_TRACKING_KEY] = retired;
  return next;
}

function withoutIssueReferences(plan: PlanTask[]): PlanTask[] {
  return plan.map(task => {
    if (!task || typeof task !== 'object' || Array.isArray(task)) return task;
    const next = { ...task };
    delete next.issue_number;
    delete next.issue_url;
    return next;
  });
}

async function ownedDraft(database: Knex, draftId: string, userId: string): Promise<TaskDraft> {
  const draft = await lockPlanRow(database, draftId, ['*']) as TaskDraft | undefined;
  if (!draft) throw new DraftPublicationError(404, 'Draft not found');
  if (draft.user_id !== userId) throw new DraftPublicationError(403, 'Unauthorized');
  return draft;
}

export interface DraftPublicationClaim {
  alreadyExecuted: false;
  token: string;
  previousStatus: string;
  planJson: string;
  repository: string;
}

export interface DeferredPublicationClaim {
  deferred: DeferredPublicationReceipt;
}

export type ExecutionPublicationClaim = DraftPublicationClaim | DeferredPublicationClaim;

export async function assertDeferredPublicationClaim(database: Knex, draftId: string, userId: string, claim: DeferredPublicationClaim): Promise<TaskDraft> {
  const draft = await ownedDraft(database, draftId, userId);
  const marker = markerOf(contextRecord(draft.context_config));
  if (draft.status !== 'executing' || marker?.step !== 'publishing' || !marker.runId || marker.runId !== claim.deferred.runId ||
      !marker.publishingAt || marker.publishingAt !== claim.deferred.publishingAt || marker.publicationStopped) {
    throw new DraftPublicationError(409, 'The deferred publication no longer owns this plan. Inspect its issues before publishing again.', 'PUBLICATION_CLAIM_LOST');
  }
  return draft;
}

export function assertExecutionPublicationClaim(database: Knex, draftId: string, userId: string, claim: ExecutionPublicationClaim): Promise<TaskDraft> {
  return 'deferred' in claim ? assertDeferredPublicationClaim(database, draftId, userId, claim)
    : assertDraftPublicationClaim(database, draftId, userId, claim);
}

export type PublicationAdmission = DraftPublicationClaim | { alreadyExecuted: true; status: string };

/** Claim under the same lock as the status/plan/ownership check; repeat publication is not a new claim. */
export async function claimDraftPublication(
  database: Knex, draftId: string, userId: string,
  { token, deliberateRepublish = false }: { token: string; deliberateRepublish?: boolean },
): Promise<PublicationAdmission> {
  return database.transaction(async trx => {
    const draft = await ownedDraft(trx, draftId, userId);
    if (draft.status === 'executing') throw new DraftPublicationError(409, 'Draft is already being executed');
    if (!ALLOWED_STATUSES.includes(draft.status)) throw new DraftPublicationError(400, `Cannot execute draft with status: ${draft.status}`);
    let context = parseContextConfig(draft.context_config);
    let plan = parsePublicationPlan(draft);
    const [owner, repo] = draft.repository.split('/');
    if (!owner || !repo) throw new DraftPublicationError(400, `Invalid repository format: ${draft.repository}`);
    const inspection = await inspectPublication(trx, draft, plan, context);
    if (inspection.complete) {
      // Only a deliberate internal re-publication or an explicit revise action detaches old links.
      if (!deliberateRepublish || hasDeferredPublicationMarker(contextRecord(context))) return { alreadyExecuted: true, status: draft.status };
      await trx('plan_issues').where({ draft_id: draftId }).delete();
      plan = withoutIssueReferences(plan);
      context = withoutPublicationResults(context);
    }
    const planJson = JSON.stringify(plan);
    await trx('task_drafts').where({ draft_id: draftId }).update({
      status: 'executing', plan_json: planJson, context_config: JSON.stringify({ ...context, restPublicationAttempt: token }), updated_at: trx.fn.now(),
    });
    return { alreadyExecuted: false, token, previousStatus: inspection.complete ? 'review' : draft.status, planJson, repository: draft.repository };
  });
}

/** A start's exact plan and owner cannot be replaced while its asynchronous publication is in flight. */
export async function assertDraftPublicationClaim(database: Knex, draftId: string, userId: string, claim: DraftPublicationClaim): Promise<TaskDraft> {
  const draft = await ownedDraft(database, draftId, userId);
  const context = parseContextConfig(draft.context_config);
  if (draft.status !== 'executing' || draft.repository !== claim.repository || draft.plan_json !== claim.planJson ||
      context.restPublicationAttempt !== claim.token || context.restPublicationStopped) {
    throw new DraftPublicationError(409, 'The publication no longer owns this plan. Inspect its issues before publishing again.', 'PUBLICATION_CLAIM_LOST');
  }
  return draft;
}

/** The ambiguous attempt stays recorded after failure; it cannot be confused with a never-started plan. */
export async function failDraftPublication(database: Knex, draftId: string, userId: string, claim: DraftPublicationClaim): Promise<void> {
  await database.transaction(async trx => {
    const draft = await trx<TaskDraft>('task_drafts').where({ draft_id: draftId, user_id: userId, status: 'executing' }).first();
    if (!draft) return;
    const context = parseContextConfig(draft.context_config);
    if (context.restPublicationAttempt !== claim.token) return;
    await trx('task_drafts').where({ draft_id: draftId }).update({
      status: 'failed', context_config: JSON.stringify({ ...context, restPublicationStopped: claim.token }), updated_at: trx.fn.now(),
    });
  });
}

const EPIC_PUBLICATION_FIELDS = ['pendingPublicationEpic', 'pendingEpicSetup', EPIC_TRACKING_ISSUE_KEY, CLAIM_KEY, CREATION_PENDING_KEY,
  CLOSED_KEY, SUB_ISSUES_KEY, SUB_ISSUES_UNAVAILABLE_KEY, BODY_ISSUES_KEY] as const;

const PUBLICATION_CONTEXT_FIELDS = [
  'pendingPublicationEpic', 'pendingEpicSetup', CLAIM_KEY, CREATION_PENDING_KEY,
  'executionResults', 'executionFailures', 'executedAt', 'restPublicationAttempt', 'restPublicationStopped',
  'publication', 'dependencyLinks', DEPENDENCY_LINKS_READBACK_KEY, PUBLICATION_RECEIPT_KEY,
] as const;

function contextRecord(raw: unknown): Record<string, unknown> {
  const value = typeof raw === 'string' ? JSON.parse(raw) as unknown : raw;
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

/** Even empty results or a false receipt are evidence: absence of successful issues does not prove no POST occurred. */
function hasPublicationContextFields(context: Record<string, unknown>): boolean {
  return PUBLICATION_CONTEXT_FIELDS.some(key => Object.hasOwn(context, key));
}

function hasIssueReferences(plan: unknown): boolean {
  return Array.isArray(plan) && plan.some(task => task && typeof task === 'object' &&
    (Object.hasOwn(task, 'issue_number') || Object.hasOwn(task, 'issue_url')));
}

function hasDeferredPublicationMarker(context: Record<string, unknown>): boolean {
  const marker = context[MARKER_KEY] as Partial<DeferredMarker> | undefined;
  return Boolean(marker && (['publishing', 'published', 'start_requested'].includes(marker.step ?? '')
    || (marker.step === 'stopped' && ['publish', 'start'].includes(marker.failedStep ?? ''))
    || (marker.step === 'done' && marker.publishingAt)));
}

function storedPublicationEvidence(draft: TaskDraft): boolean {
  // Before durable publication claims existed, REST marked the draft executing
  // before the POST. A legacy executing row may have created an unrecorded issue.
  if (draft.status === 'executing') return true;
  try {
    const context = contextRecord(draft.context_config);
    if (hasPublicationContextFields(context) || EPIC_PUBLICATION_FIELDS.some(key => Object.hasOwn(context, key))) return true;
    // A real deferred publication is marked before its first POST. A stopped deferred
    // marker remains evidence even when the outcome returned the plan to Review.
    if (hasDeferredPublicationMarker(context)) return true;
  } catch {
    // Invalid legacy context on an otherwise idle draft can be repaired.
    if (['executing', 'executed', 'pr_created', 'merged'].includes(draft.status)) return true;
  }
  try {
    const plan = typeof draft.plan_json === 'string' ? JSON.parse(draft.plan_json) as unknown : draft.plan_json;
    return hasIssueReferences(plan);
  } catch {
    return ['executing', 'executed', 'pr_created', 'merged'].includes(draft.status);
  }
}

/** Generic PUT cannot inject or erase publication-owned state, even after an uncertain zero-result attempt. */
export async function assertDraftPublicationEditable(
  database: Knex, draftId: string, userId: string, edits: { planJson?: unknown; contextConfig?: unknown },
): Promise<void> {
  const draft = await ownedDraft(database, draftId, userId);
  const linked = await database('plan_issues').where({ draft_id: draftId }).first('id');
  // The legacy executing state is itself an outstanding claim. Other valid
  // status labels on otherwise evidence-free drafts retain their existing contract.
  if (storedPublicationEvidence(draft) || linked) throw new DraftPublicationError(409,
    'The plan has a publication or unresolved attempt. Inspect its issues and deliberately revise before changing its tasks, status, or stored context.', 'PUBLICATION_BUSY');
  let submittedContext: Record<string, unknown> = {};
  try { submittedContext = contextRecord(edits.contextConfig); } catch { /* The old generic input contract stores invalid context as-is. */ }
  const storedRetired = parseEpicContext(draft.context_config)[RETIRED_TRACKING_KEY];
  if (Object.hasOwn(submittedContext, RETIRED_TRACKING_KEY) && JSON.stringify(submittedContext[RETIRED_TRACKING_KEY]) !== JSON.stringify(storedRetired)) {
    throw new DraftPublicationError(400, 'Retired Epic tracking identities are server-owned fields.', 'PUBLICATION_FIELDS_READ_ONLY');
  }
  if (hasPublicationContextFields(submittedContext) || EPIC_PUBLICATION_FIELDS.some(key => Object.hasOwn(submittedContext, key)) || hasDeferredPublicationMarker(submittedContext) || hasIssueReferences(edits.planJson)) {
    throw new DraftPublicationError(400, 'Publication receipts and GitHub issue references are server-owned fields.', 'PUBLICATION_FIELDS_READ_ONLY');
  }
}

/** Generic editable context replacement cannot erase the server's non-work tombstones. */
export function preserveRetiredEpicTracking(existing: unknown, submitted: unknown): unknown {
  const retired = retiredTrackingIdentities(parseEpicContext(existing));
  if (!retired.length) return submitted;
  // Only a plan with actual tombstones needs an object merge. A caller may submit that
  // object as JSON text; parse it once, never change the legacy no-tombstone representation.
  let value = submitted;
  if (typeof value === 'string') {
    try { value = JSON.parse(value) as unknown; } catch { value = null; }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new DraftPublicationError(400, 'Context must be an object to preserve retired Epic tracking identities.', 'PUBLICATION_FIELDS_READ_ONLY');
  }
  return { ...value, [RETIRED_TRACKING_KEY]: retired };
}

function verifiedStoppedDeferred(context: Record<string, unknown>): boolean {
  const marker = markerOf(context);
  return Boolean(marker?.step === 'stopped' && marker.failedStep === 'publish' &&
    marker.runId.length > 0 && marker.publicationStopped === true);
}

function deferredRevision(context: TaskExecutionContextConfig): { stopped: boolean; retire: boolean } {
  const record = contextRecord(context);
  const marker = markerOf(record);
  const stopped = verifiedStoppedDeferred(record);
  const hasPublication = hasDeferredPublicationMarker(record);
  const settled = stopped || Boolean(marker?.runId && (marker.step === 'done' ||
    (marker.step === 'stopped' && marker.failedStep === 'start')));
  if (hasPublication && !settled) uncertainPublication();
  return { stopped, retire: hasPublication && settled };
}

function prepareRevisionContext(draft: TaskDraft): TaskExecutionContextConfig {
  const context = parseContextConfig(draft.context_config);
  const deferred = deferredRevision(context);
  if (!RE_FINALIZABLE_STATUSES.includes(draft.status) && !(draft.status === 'review' && deferred.stopped)) {
    throw new DraftPublicationError(400, `Cannot revise draft with status '${draft.status}'. Allowed statuses: ${RE_FINALIZABLE_STATUSES.join(', ')}`);
  }
  const stopped = draft.status === 'failed' && typeof context.restPublicationAttempt === 'string' &&
    context.restPublicationAttempt.length > 0 && context.restPublicationStopped === context.restPublicationAttempt;
  if (context.publication != null || (hasRestPublicationMarker(context) && !stopped)) uncertainPublication();
  const revised = withoutPublicationResults(context);
  if (deferred.retire) {
    // Deliberate revision ends the old chain, without an automatic generation/publication rearm.
    delete revised[MARKER_KEY];
    delete revised[SETTING_KEY];
    delete revised[REQUESTER_KEY];
  }
  return revised;
}

/** Revising is the explicit request to detach and later publish a new set of issues, never a retry. */
export async function reviseDraftPublication(database: Knex, draftId: string, userId: string): Promise<{ previousStatus: string; issuesDetached: number }> {
  return database.transaction(async trx => {
    const draft = await ownedDraft(trx, draftId, userId);
    const revised = prepareRevisionContext(draft);
    const raw = typeof draft.plan_json === 'string' ? JSON.parse(draft.plan_json) : draft.plan_json;
    const planJson = Array.isArray(raw) ? JSON.stringify(withoutIssueReferences(raw)) : draft.plan_json;
    const issuesDetached = await trx('plan_issues').where({ draft_id: draftId }).delete();
    await trx('task_drafts').where({ draft_id: draftId }).update({
      status: 'review', plan_json: planJson, context_config: JSON.stringify(revised), updated_at: trx.fn.now(),
    });
    return { previousStatus: draft.status, issuesDetached };
  });
}
