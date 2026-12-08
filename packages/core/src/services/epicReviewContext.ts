/**
 * The epic review context: whether a pull request is an epic PR and, if so,
 * the state of its plan — every plan issue with its progress, its pull
 * request and that pull request's latest review result.
 *
 * The context is read from the database alone (no GitHub calls). The mapping
 * from rows to the context is pure (`selectEpicReviewDraft`,
 * `buildEpicReviewContext`); `resolveEpicReviewContext` is the thin loader
 * around it and never throws into the review job.
 */

import type { Knex } from 'knex';
import { parseDependsOnIssues } from '@propr/shared';
import { db } from '../db/connection.js';
import logger from '../utils/logger.js';
import { extractFirstIssueIdFromEpicBranch, isEpicBranch } from './epicPRService.js';
import { getEpicExecutionQueue, type EpicQueueIssueState } from './taskPlanning/epicQueueState.js';
import { findPreviousReview, loadLatestReviewScores, type ReviewScoreRow, type ReviewScoreSource } from './reviewScoreStore.js';

/** Progress of one plan issue: `merged` only once its pull request is merged into the epic branch. */
export type EpicReviewIssueProgress = 'merged' | 'in_progress' | 'pending' | 'skipped';

/** The latest recorded review result of a plan issue's pull request. */
export interface EpicReviewIssueResult {
    score: number;
    goal: number | null;
    goalReached: boolean | null;
    blockerCount: number;
    source: ReviewScoreSource;
}

export interface EpicReviewIssue {
    issueNumber: number;
    /** The plan item's title; `#<number>` when the plan no longer has it. */
    title: string;
    /** The plan item's body (the issue's stated outcome); empty when the plan no longer has it. */
    body: string;
    /** Issue numbers this issue depends on (`plan_issues.depends_on_issues`). */
    dependsOn: number[];
    prNumber: number | null;
    progress: EpicReviewIssueProgress;
    /** Null when the issue has no pull request or its pull request was never scored. */
    review: EpicReviewIssueResult | null;
}

export interface EpicReviewContext {
    repository: string;
    prNumber: number;
    epicBranch: string;
    headSha: string | null;
    /** `brief`: the plan brief (`task_drafts.initial_prompt`); absent when the draft row has none. */
    plan: { draftId: string; name: string | null; brief?: string };
    /** One entry per plan issue, in publication order. */
    issues: EpicReviewIssue[];
    /** True only when every issue is `merged` or `skipped`. */
    complete: boolean;
    /**
     * Head SHA of the most recent earlier review of this epic PR, which may equal
     * the current head (a repeat review of an unchanged head); null when there was none.
     */
    previousReviewHeadSha: string | null;
    /**
     * Plan issues merged into the epic branch when the review at
     * `previousReviewHeadSha` ran, as that review recorded them; null when
     * there was no earlier review or it did not record its epic progress.
     */
    previousReviewMergedIssues: number[] | null;
}

export interface EpicReviewPullRequest {
    number: number;
    headBranch: string;
    headSha: string | null;
}

/** A `task_drafts` row that may hold the epic's plan. */
export interface EpicReviewDraftRow {
    draft_id: string;
    name?: string | null;
    context_config?: unknown;
    plan_json?: unknown;
    initial_prompt?: string | null;
}

/** The `plan_issues` columns the context reads. */
export interface EpicReviewPlanIssueRow {
    issue_number: number;
    pr_number: number | null;
    status: string;
    plan_item_id?: string | null;
    depends_on_issues?: unknown;
}

/** The epic queue issue states the context reads, by issue number. */
export interface EpicReviewQueue {
    items: ReadonlyArray<{ issueNumber: number; state: EpicQueueIssueState }>;
}

export interface EpicReviewContextInput {
    repository: string;
    pullRequest: EpicReviewPullRequest;
    draft: EpicReviewDraftRow;
    /** The draft's plan issues, in publication order. */
    planIssues: readonly EpicReviewPlanIssueRow[];
    queue: EpicReviewQueue | null;
    /** Newest `review_scores` row by pull request number. */
    latestReviews: ReadonlyMap<number, Pick<ReviewScoreRow, 'score' | 'goal' | 'goal_reached' | 'blocker_count' | 'source'>>;
    previousReviewHeadSha: string | null;
    /** Merged issues the previous review recorded; omitted or null when unknown. */
    previousReviewMergedIssues?: readonly number[] | null;
}

function parseJson(value: unknown): unknown {
    if (typeof value !== 'string') return value;
    try {
        return JSON.parse(value);
    } catch {
        return null;
    }
}

function contextConfigOf(draft: EpicReviewDraftRow): Record<string, unknown> {
    const parsed = parseJson(draft.context_config);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
}

/** The epic label ProPR recorded on a draft (`base-<epic branch>`), when it has one. */
function epicLabelOf(draft: EpicReviewDraftRow): string | null {
    const label = contextConfigOf(draft).epicLabel;
    return typeof label === 'string' && label ? label : null;
}

export type EpicReviewDraftSelection =
    | { draft: EpicReviewDraftRow }
    /** `ambiguous` when several plans match the branch, as opposed to none. */
    | { draft: null; reason: string; ambiguous: boolean };

/**
 * The draft whose plan the epic branch belongs to, among the drafts holding
 * the branch's first issue. A draft whose recorded epic label names another
 * branch is not this epic's plan. Of several candidates, the one whose label
 * names this branch wins; otherwise the choice is ambiguous and none is made.
 */
export function selectEpicReviewDraft(epicBranch: string, drafts: readonly EpicReviewDraftRow[]): EpicReviewDraftSelection {
    const label = `base-${epicBranch}`;
    const candidates = drafts.filter(draft => {
        const recorded = epicLabelOf(draft);
        return recorded === null || recorded === label;
    });
    if (candidates.length === 0) {
        return { draft: null, reason: drafts.length === 0 ? 'no plan holds the epic branch\'s first issue' : 'no plan recorded this epic branch', ambiguous: false };
    }
    if (candidates.length === 1) return { draft: candidates[0] };
    const labelled = candidates.filter(draft => epicLabelOf(draft) === label);
    if (labelled.length === 1) return { draft: labelled[0] };
    return { draft: null, reason: `several plans match the epic branch (${candidates.map(draft => draft.draft_id).join(', ')})`, ambiguous: true };
}

interface PlanItemText { title: string; body: string }

/** Plan item titles and bodies of a draft, by plan item id and by published issue number. */
function planItemTexts(draft: EpicReviewDraftRow): { byId: Map<string, PlanItemText>; byIssue: Map<number, PlanItemText> } {
    const byId = new Map<string, PlanItemText>();
    const byIssue = new Map<number, PlanItemText>();
    const items = parseJson(draft.plan_json);
    if (!Array.isArray(items)) return { byId, byIssue };
    for (const item of items) {
        if (!item || typeof item !== 'object') continue;
        const { id, title, body, issue_number: issueNumber } = item as { id?: unknown; title?: unknown; body?: unknown; issue_number?: unknown };
        if (typeof title !== 'string' || !title.trim()) continue;
        const text = { title: title.trim(), body: typeof body === 'string' ? body.trim() : '' };
        if (typeof id === 'string' && id) byId.set(id, text);
        if (typeof issueNumber === 'number') byIssue.set(issueNumber, text);
    }
    return { byId, byIssue };
}

/**
 * Progress from the plan status and the issue's state in the epic queue
 * (null when the plan ran without a queue or the queue does not hold it).
 *
 * An issue closed without merge is `skipped` once nothing will deliver it: the
 * queue skipped it, the queue settled it (`done`, as a `terminal` advance policy
 * does for a closed issue), or no queue runs it. A closed issue the queue still
 * holds (blocked under the `merged` advance policy, awaiting a retry or a skip)
 * stays `in_progress`.
 */
export function epicReviewIssueProgress(status: string, queueState: EpicQueueIssueState | null): EpicReviewIssueProgress {
    if (status === 'merged') return 'merged';
    if (queueState === 'skipped') return 'skipped';
    if (status === 'closed' && (queueState === null || queueState === 'done')) return 'skipped';
    if (status === 'pending') return 'pending';
    return 'in_progress';
}

function issueProgressByNumber(planIssues: readonly EpicReviewPlanIssueRow[], queue: EpicReviewQueue | null): Map<number, EpicReviewIssueProgress> {
    const queueStates = new Map((queue?.items ?? []).map(item => [item.issueNumber, item.state]));
    return new Map(planIssues.map(row => {
        const issueNumber = Number(row.issue_number);
        return [issueNumber, epicReviewIssueProgress(row.status, queueStates.get(issueNumber) ?? null)];
    }));
}

function allSettled(progress: Iterable<EpicReviewIssueProgress>): boolean {
    const states = [...progress];
    return states.length > 0 && states.every(state => state === 'merged' || state === 'skipped');
}

/** Whether every plan issue is merged or skipped, from the plan issues and the epic queue alone. */
export function epicPlanComplete(planIssues: readonly EpicReviewPlanIssueRow[], queue: EpicReviewQueue | null): boolean {
    return allSettled(issueProgressByNumber(planIssues, queue).values());
}

function reviewResultOf(row: Pick<ReviewScoreRow, 'score' | 'goal' | 'goal_reached' | 'blocker_count' | 'source'> | undefined): EpicReviewIssueResult | null {
    if (!row) return null;
    return {
        score: Number(row.score),
        goal: row.goal === null || row.goal === undefined ? null : Number(row.goal),
        goalReached: row.goal_reached === null || row.goal_reached === undefined ? null : Boolean(row.goal_reached),
        blockerCount: Number(row.blocker_count) || 0,
        source: row.source,
    };
}

/** Issue numbers of the plan issues merged into the epic branch, in plan order. */
export function epicMergedIssueNumbers(context: Pick<EpicReviewContext, 'issues'>): number[] {
    return context.issues.filter(issue => issue.progress === 'merged').map(issue => issue.issueNumber);
}

/** The epic progress a review of this context records with its scores. */
export function epicReviewScoreProgress(context: EpicReviewContext): {
    partial: boolean; mergedCount: number; totalCount: number; mergedIssues: number[];
} {
    const mergedIssues = epicMergedIssueNumbers(context);
    return { partial: !context.complete, mergedCount: mergedIssues.length, totalCount: context.issues.length, mergedIssues };
}

/** The epic review context of one epic PR from its plan's rows. */
export function buildEpicReviewContext(input: EpicReviewContextInput): EpicReviewContext {
    const texts = planItemTexts(input.draft);
    const progress = issueProgressByNumber(input.planIssues, input.queue);
    const issues = input.planIssues.map((row): EpicReviewIssue => {
        const issueNumber = Number(row.issue_number);
        const prNumber = row.pr_number === null || row.pr_number === undefined ? null : Number(row.pr_number);
        const text = (row.plan_item_id ? texts.byId.get(row.plan_item_id) : undefined) ?? texts.byIssue.get(issueNumber);
        return {
            issueNumber,
            title: text?.title ?? `#${issueNumber}`,
            body: text?.body ?? '',
            dependsOn: parseDependsOnIssues(row.depends_on_issues),
            prNumber,
            progress: progress.get(issueNumber)!,
            review: prNumber === null ? null : reviewResultOf(input.latestReviews.get(prNumber)),
        };
    });
    return {
        repository: input.repository,
        prNumber: input.pullRequest.number,
        epicBranch: input.pullRequest.headBranch,
        headSha: input.pullRequest.headSha,
        plan: { draftId: input.draft.draft_id, name: input.draft.name ?? null, ...(input.draft.initial_prompt && { brief: input.draft.initial_prompt }) },
        issues,
        complete: allSettled(issues.map(issue => issue.progress)),
        previousReviewHeadSha: input.previousReviewHeadSha,
        previousReviewMergedIssues: input.previousReviewHeadSha && input.previousReviewMergedIssues
            ? [...input.previousReviewMergedIssues] : null,
    };
}

/** The plan rows of an epic: its draft, its plan issues in publication order and its epic queue. */
interface EpicPlanRows {
    draft: EpicReviewDraftRow;
    planIssues: EpicReviewPlanIssueRow[];
    queue: EpicReviewQueue | null;
}

/**
 * The plan issues an epic delivers: every plan issue when the plan ran without
 * a queue, otherwise only those its epic execution queue holds. A plan can be
 * executed in part (its other issues run elsewhere, or not at all), and an
 * issue outside the execution is neither awaited nor merged into this epic branch.
 */
export function epicExecutionPlanIssues<T extends Pick<EpicReviewPlanIssueRow, 'issue_number'>>(
    planIssues: readonly T[], queue: EpicReviewQueue | null,
): T[] {
    if (!queue || queue.items.length === 0) return [...planIssues];
    const executed = new Set(queue.items.map(item => Number(item.issueNumber)));
    return planIssues.filter(row => executed.has(Number(row.issue_number)));
}

/**
 * The outcome of looking up an epic branch's plan: its rows; `absent` when the
 * branch names no first issue or no plan with plan issues holds it; `ambiguous`
 * when several plans match and none can be chosen. A failed read throws.
 */
type EpicPlanLookup =
    | { status: 'found'; rows: EpicPlanRows }
    | { status: 'absent' | 'ambiguous'; reason: string };

async function loadEpicPlanRows(
    database: Knex, repository: string, pullRequest: EpicReviewPullRequest,
): Promise<EpicPlanLookup> {
    const epicBranch = pullRequest.headBranch;
    const log = { repository, prNumber: pullRequest.number, epicBranch };
    const firstIssue = extractFirstIssueIdFromEpicBranch(epicBranch);
    if (firstIssue === null) {
        logger.debug(log, 'Epic review context: no first issue in the epic branch name');
        return { status: 'absent', reason: 'no first issue in the epic branch name' };
    }
    const draftIds = database('plan_issues').where({ repository, issue_number: firstIssue }).whereNotNull('draft_id').distinct('draft_id');
    const drafts = await database('task_drafts').where({ repository }).whereIn('draft_id', draftIds)
        .select('draft_id', 'name', 'context_config', 'plan_json', 'initial_prompt') as EpicReviewDraftRow[];
    const selection = selectEpicReviewDraft(epicBranch, drafts);
    if (!selection.draft) {
        logger.debug({ ...log, firstIssue, reason: selection.reason }, 'Epic review context: plan not found');
        // Several candidate plans are not "no plan": the epic has a plan, its progress is just undecidable.
        return { status: selection.ambiguous ? 'ambiguous' : 'absent', reason: selection.reason };
    }
    const draft = selection.draft;
    const allPlanIssues = await database('plan_issues').where({ draft_id: draft.draft_id })
        .orderBy('created_at', 'asc').orderBy('id', 'asc')
        .select('issue_number', 'pr_number', 'status', 'plan_item_id', 'depends_on_issues') as EpicReviewPlanIssueRow[];
    if (allPlanIssues.length === 0) {
        logger.debug({ ...log, draftId: draft.draft_id }, 'Epic review context: plan has no plan issues');
        return { status: 'absent', reason: 'plan has no plan issues' };
    }
    const queue = await getEpicExecutionQueue(draft.draft_id, { database });
    const queueRows = queue ? { items: queue.items } : null;
    const planIssues = epicExecutionPlanIssues(allPlanIssues, queueRows);
    if (planIssues.length === 0) {
        logger.debug({ ...log, draftId: draft.draft_id }, 'Epic review context: the epic queue holds none of the plan issues');
        return { status: 'absent', reason: 'the epic queue holds none of the plan issues' };
    }
    return { status: 'found', rows: { draft, planIssues, queue: queueRows } };
}

async function loadEpicReviewContext(
    database: Knex, repository: string, pullRequest: EpicReviewPullRequest,
): Promise<EpicReviewContext | null> {
    const lookup = await loadEpicPlanRows(database, repository, pullRequest);
    if (lookup.status !== 'found') return null;
    const { rows } = lookup;
    const log = { repository, prNumber: pullRequest.number, epicBranch: pullRequest.headBranch };
    const prNumbers = rows.planIssues.flatMap(issue => issue.pr_number === null || issue.pr_number === undefined ? [] : [Number(issue.pr_number)]);
    const [latestReviews, previousReview] = await Promise.all([
        loadLatestReviewScores(database, repository, prNumbers),
        // Only narrows a repeat review's focus, so a failed read leaves it unknown rather than dropping the plan.
        findPreviousReview(database, repository, pullRequest.number).catch((error: Error) => {
            logger.debug({ ...log, error: error.message }, 'Epic review context: could not read the previous review');
            return null;
        }),
    ]);
    return buildEpicReviewContext({
        repository, pullRequest, ...rows, latestReviews,
        previousReviewHeadSha: previousReview?.headSha ?? null, previousReviewMergedIssues: previousReview?.mergedIssues ?? null,
    });
}

/**
 * Whether an epic branch's plan is complete, read from its plan issues and
 * epic queue alone (never from review history): `complete` or `incomplete`
 * when the plan resolved, `no_plan` when the branch is not an epic branch or
 * no plan exists for it, and `unavailable` when a read failed or several plans
 * match the branch, so completion cannot be determined.
 */
export type EpicPlanCompletion = 'complete' | 'incomplete' | 'no_plan' | 'unavailable';

export async function readEpicPlanCompletion(
    repository: string, pullRequest: Pick<EpicReviewPullRequest, 'number' | 'headBranch'>, { database = db }: { database?: Knex } = {},
): Promise<EpicPlanCompletion> {
    if (!pullRequest.headBranch || !isEpicBranch(pullRequest.headBranch)) return 'no_plan';
    try {
        const lookup = await loadEpicPlanRows(database, repository, { ...pullRequest, headSha: null });
        if (lookup.status === 'ambiguous') {
            logger.warn({ repository, prNumber: pullRequest.number, epicBranch: pullRequest.headBranch, reason: lookup.reason },
                'Epic plan completion: several plans match the epic branch');
            return 'unavailable';
        }
        if (lookup.status !== 'found') return 'no_plan';
        return epicPlanComplete(lookup.rows.planIssues, lookup.rows.queue) ? 'complete' : 'incomplete';
    } catch (error) {
        logger.warn({ repository, prNumber: pullRequest.number, epicBranch: pullRequest.headBranch, error: (error as Error).message },
            'Epic plan completion: could not read the plan');
        return 'unavailable';
    }
}

/**
 * The epic review context of a pull request: null unless its head branch is
 * an epic branch whose plan can be found. Reads only the database; a failed
 * read resolves to null (logged at debug level) rather than failing the review.
 */
export async function resolveEpicReviewContext(
    repository: string, pullRequest: EpicReviewPullRequest, { database = db }: { database?: Knex } = {},
): Promise<EpicReviewContext | null> {
    if (!pullRequest.headBranch || !isEpicBranch(pullRequest.headBranch)) return null;
    try {
        return await loadEpicReviewContext(database, repository, pullRequest);
    } catch (error) {
        logger.debug({ repository, prNumber: pullRequest.number, epicBranch: pullRequest.headBranch, error: (error as Error).message },
            'Epic review context: could not load the plan');
        return null;
    }
}

/** The plan an epic PR belongs to, as its finalization reads it. */
export interface EpicPullRequestPlan {
    draftId: string;
    name: string | null;
    /** The plan's owner, when recorded. */
    userId: string | null;
    /** The plan's execution settings (`task_drafts.context_config`), parsed. */
    contextConfig: Record<string, unknown>;
    /** The plan's epic execution, when it ran with a queue. */
    executionId: string | null;
}

/**
 * The plan of an epic PR, found from its head branch the same way the epic review context
 * finds it: null when the branch is not an epic branch, no plan holds it, or several plans
 * match. A failed read throws.
 */
export async function resolveEpicPullRequestPlan(
    repository: string, pullRequest: Pick<EpicReviewPullRequest, 'number' | 'headBranch'>, { database = db }: { database?: Knex } = {},
): Promise<EpicPullRequestPlan | null> {
    if (!pullRequest.headBranch || !isEpicBranch(pullRequest.headBranch)) return null;
    const lookup = await loadEpicPlanRows(database, repository, { ...pullRequest, headSha: null });
    if (lookup.status !== 'found') return null;
    const { draft } = lookup.rows;
    const owner = await database('task_drafts').where({ draft_id: draft.draft_id }).first('user_id') as { user_id?: unknown } | undefined;
    const queue = await getEpicExecutionQueue(draft.draft_id, { database });
    return {
        draftId: draft.draft_id,
        name: draft.name ?? null,
        userId: typeof owner?.user_id === 'string' && owner.user_id ? owner.user_id : null,
        contextConfig: contextConfigOf(draft),
        executionId: queue?.executionId ?? null,
    };
}
