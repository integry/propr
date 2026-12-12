/**
 * Persistence for parsed review scores and pull request outcomes.
 *
 * Every `/review` and Ultrafix review cycle that yields a parsed score writes
 * one `review_scores` row. The implementer is resolved once, at write time,
 * from the task that opened the pull request, so analytics can join a score
 * with the model that wrote the code and with what that work cost.
 */

import type { Knex } from 'knex';
import { appendRepositoryEvent } from './repositoryEventJournal.js';

export const REVIEW_SCORE_SOURCES = ['review', 'ultrafix'] as const;
export type ReviewScoreSource = typeof REVIEW_SCORE_SOURCES[number];

/** Task types that act on an existing pull request rather than open one. */
export const PULL_REQUEST_TASK_TYPES = ['pr-comment', 'review', 'merge_conflict'] as const;

export interface ReviewScoreInput {
    repository: string;
    prNumber: number;
    /** The review task that produced the score. */
    taskId: string;
    reviewerAgent: string | null;
    reviewerModel: string | null;
    score: number;
    blockerCount: number;
    /** Blocker counts keyed by finding category; null when not recorded. */
    blockerCategoryCounts?: Readonly<Record<string, number>> | null;
    suggestionCount: number;
    source: ReviewScoreSource;
    /** Ultrafix cycle number; null for a plain `/review`. */
    cycleNumber: number | null;
    /** Ultrafix target score in effect; null for a plain `/review`. */
    goal: number | null;
    /**
     * Whether the review job as a whole reached the Ultrafix goal, judged as the
     * loop judges it; the same for every reviewer of one job, null without a goal.
     */
    goalReached?: boolean | null;
    headSha: string | null;
    createdAt?: Date;
    /**
     * Epic progress when the reviewed pull request is an epic PR whose plan
     * resolved; absent for any other pull request. A partial review (the epic
     * was incomplete) never records `goalReached` true.
     */
    epic?: ReviewScoreEpicProgress | null;
    verifiedCompleteGoal?: number;
    subReviewCoverage?: { covered: number; reviews: ReadonlyArray<{ pr: number; head: string; task: string; files: number }>; uncovered: readonly string[] };
}

/** Progress of the epic a review judged, recorded with each of its score rows. */
export interface ReviewScoreEpicProgress {
    /** True when some plan issue was neither merged nor skipped: the review judged the progress so far. */
    partial: boolean;
    mergedCount: number;
    totalCount: number;
    /** Issue numbers merged into the epic branch when the review ran. */
    mergedIssues: readonly number[];
}

export interface ReviewScoreRow {
    id: number;
    repository_id: string;
    pr_number: number;
    task_id: string;
    implementation_task_id: string | null;
    implementer_agent: string | null;
    implementer_model: string | null;
    /** Effective reasoning level of the implementation execution; null when unknown. */
    implementer_reasoning_level: string | null;
    reviewer_agent: string | null;
    reviewer_model: string | null;
    score: number;
    blocker_count: number;
    /** JSON object of blocker counts by category; null for rows written before categories. */
    blocker_categories: string | null;
    suggestion_count: number;
    cycle_number: number | null;
    goal: number | null;
    goal_reached: boolean | number | null;
    source: ReviewScoreSource;
    head_sha: string | null;
    created_at: string;
    /** Null when the exact complete manual-review goal is not known. */
    verified_complete_goal?: number | null;
    sub_pr_coverage?: string | null;
    /** Null for rows written before epic progress and for reviews of non-epic pull requests. */
    epic_partial?: boolean | number | null;
    epic_merged_count?: number | null;
    epic_total_count?: number | null;
    /** JSON array of the issue numbers merged into the epic branch when reviewed. */
    epic_merged_issues?: string | null;
}

/** The merged issue numbers a stored epic review recorded; null when it recorded none. */
export function parseEpicMergedIssues(value: unknown): number[] | null {
    if (value === null || value === undefined) return null;
    let parsed: unknown = value;
    if (typeof value === 'string') {
        try {
            parsed = JSON.parse(value);
        } catch {
            return null;
        }
    }
    if (!Array.isArray(parsed)) return null;
    return parsed.filter((number): number is number => typeof number === 'number' && Number.isSafeInteger(number) && number > 0);
}

export interface ImplementationTask {
    taskId: string;
    agent: string | null;
    model: string | null;
    /** Effective reasoning level the implementation ran with; null when unknown. */
    reasoningLevel: string | null;
}

function parseJson(value: unknown): Record<string, unknown> {
    if (value && typeof value === 'object') return value as Record<string, unknown>;
    if (typeof value !== 'string') return {};
    try {
        const parsed: unknown = JSON.parse(value);
        return parsed && typeof parsed === 'object' ? parsed as Record<string, unknown> : {};
    } catch {
        return {};
    }
}

const text = (value: unknown): string | null =>
    typeof value === 'string' && value.trim() ? value.trim() : null;

/**
 * The task that opened the pull request: the earliest task recorded with this
 * PR number that is not itself a PR follow-up. Its model is the one the
 * executions recorded (so it matches the overview's model keys), falling back
 * to the model the task was created with. Its reasoning level is the one that
 * same execution recorded; null when that execution did not record one.
 */
export async function resolveImplementationTask(
    database: Knex, repository: string, prNumber: number,
): Promise<ImplementationTask | null> {
    const task = await database('tasks')
        .where({ repository, pr_number: prNumber })
        .where(query => query.whereNull('task_type').orWhereNotIn('task_type', [...PULL_REQUEST_TASK_TYPES]))
        .whereNot('task_id', 'like', 'pr-comment%')
        .orderBy([{ column: 'created_at', order: 'asc' }, { column: 'task_id', order: 'asc' }])
        .select('task_id', 'model_name', 'initial_job_data')
        .first() as { task_id: string; model_name: string | null; initial_job_data: unknown } | undefined;
    if (!task) return null;
    const execution = await database('llm_executions')
        .where({ task_id: task.task_id })
        .whereNotNull('model_name')
        .orderBy('start_time', 'asc')
        .select('model_name', 'reasoning_level')
        .first() as { model_name: string; reasoning_level?: string | null } | undefined;
    const jobData = parseJson(task.initial_job_data);
    return {
        taskId: task.task_id,
        agent: text(jobData.agentAlias) ?? text(jobData.agent),
        model: text(execution?.model_name) ?? text(task.model_name) ?? text(jobData.model),
        reasoningLevel: text(execution?.reasoning_level),
    };
}

function assertScoreInput(input: ReviewScoreInput): void {
    if (!Number.isInteger(input.score) || input.score < 1 || input.score > 10) {
        throw new RangeError(`review score must be an integer from 1 to 10, got ${input.score}`);
    }
    if (!Number.isSafeInteger(input.prNumber) || input.prNumber <= 0) {
        throw new RangeError('review score prNumber must be a positive integer');
    }
    if (!REVIEW_SCORE_SOURCES.includes(input.source)) {
        throw new RangeError(`review score source must be one of: ${REVIEW_SCORE_SOURCES.join(', ')}`);
    }
    if (input.epic) {
        const { mergedCount, totalCount } = input.epic;
        if (!Number.isSafeInteger(mergedCount) || !Number.isSafeInteger(totalCount) || mergedCount < 0 || totalCount < mergedCount) {
            throw new RangeError('review score epic counts must be non-negative integers with merged <= total');
        }
    }
    const counts = Object.values(input.blockerCategoryCounts ?? {});
    if (counts.some(count => !Number.isSafeInteger(count) || count < 0)) {
        throw new RangeError('review score blocker category counts must be non-negative integers');
    }
}

function coverageProofColumns(input: ReviewScoreInput) {
    return {
        ...(input.verifiedCompleteGoal && { verified_complete_goal: input.verifiedCompleteGoal }),
        ...(input.subReviewCoverage && { sub_pr_coverage: JSON.stringify(input.subReviewCoverage) }),
    };
}

/**
 * Write one row per parsed score. All rows of one call describe the same pull
 * request, so the implementation task is resolved once.
 */
export async function recordReviewScores(database: Knex, inputs: readonly ReviewScoreInput[]): Promise<number> {
    if (inputs.length === 0) return 0;
    inputs.forEach(assertScoreInput);
    const implementations = new Map<string, ImplementationTask | null>();
    const rows: Array<Omit<ReviewScoreRow, 'id' | 'goal_reached'> & { goal_reached: boolean | null }> = [];
    for (const input of inputs) {
        const key = `${input.repository}#${input.prNumber}`;
        if (!implementations.has(key)) {
            implementations.set(key, await resolveImplementationTask(database, input.repository, input.prNumber));
        }
        const implementation = implementations.get(key) ?? null;
        rows.push({
            repository_id: input.repository,
            pr_number: input.prNumber,
            task_id: input.taskId,
            implementation_task_id: implementation?.taskId ?? null,
            implementer_agent: implementation?.agent ?? null,
            implementer_model: implementation?.model ?? null,
            implementer_reasoning_level: implementation?.reasoningLevel ?? null,
            reviewer_agent: input.reviewerAgent,
            reviewer_model: input.reviewerModel,
            score: input.score,
            blocker_count: input.blockerCount,
            blocker_categories: input.blockerCategoryCounts ? JSON.stringify(input.blockerCategoryCounts) : null,
            suggestion_count: input.suggestionCount,
            cycle_number: input.cycleNumber,
            goal: input.goal,
            // A partial epic review judged only the progress so far: it never reaches the goal.
            goal_reached: input.epic?.partial ? false : input.goalReached ?? null,
            source: input.source,
            head_sha: input.headSha,
            // ISO text, so period bounds compare exactly as the other stats do.
            created_at: (input.createdAt ?? new Date()).toISOString(),
            ...coverageProofColumns(input),
            ...(input.epic && {
                epic_partial: input.epic.partial,
                epic_merged_count: input.epic.mergedCount,
                epic_total_count: input.epic.totalCount,
                epic_merged_issues: JSON.stringify([...input.epic.mergedIssues]),
            }),
        });
    }
    // The journal events commit with the scores they describe.
    await database.transaction(async trx => {
        const inserted = await trx('review_scores').insert(rows).returning('id') as Array<{ id: number } | number>;
        for (const [index, row] of rows.entries()) {
            const id = inserted[index];
            const scoreId = typeof id === 'number' ? id : id?.id;
            await appendRepositoryEvent(trx, {
                repository: row.repository_id, domain: 'pull_request', type: 'review_scored', entityId: row.pr_number,
                prNumber: row.pr_number, headSha: row.head_sha, occurredAt: row.created_at,
                payload: { score: row.score, goal: row.goal, goalReached: row.goal_reached, source: row.source,
                    cycle: row.cycle_number, reviewerModel: row.reviewer_model,
                    ...(row.sub_pr_coverage && { coverage: 'sub_pr_reviews' }),
                    ...(row.epic_partial !== undefined && {
                        epicPartial: Boolean(row.epic_partial),
                        epicMergedCount: row.epic_merged_count ?? null,
                        epicTotalCount: row.epic_total_count ?? null,
                    }) },
                dedupeKey: scoreId === undefined ? null : `pr:${row.pr_number}:review_scored:${scoreId}`,
            });
        }
    });
    return rows.length;
}

/** Score history of one pull request, oldest first. */
export async function loadPullRequestScoreHistory(
    database: Knex, repository: string, prNumber: number,
): Promise<ReviewScoreRow[]> {
    return await database('review_scores')
        .where({ repository_id: repository, pr_number: prNumber })
        .orderBy([{ column: 'created_at', order: 'asc' }, { column: 'id', order: 'asc' }])
        .select('*') as ReviewScoreRow[];
}

/**
 * The newest score row of each of the given pull requests of one repository,
 * keyed by pull request number; a pull request never scored has no entry.
 */
export async function loadLatestReviewScores(
    database: Knex, repository: string, prNumbers: readonly number[],
): Promise<Map<number, ReviewScoreRow>> {
    const latest = new Map<number, ReviewScoreRow>();
    const numbers = [...new Set(prNumbers)];
    if (numbers.length === 0) return latest;
    // One row per pull request: the newest by creation time, then id.
    const newest = database('review_scores as newer')
        .select('newer.id')
        .where('newer.repository_id', repository)
        .whereRaw('?? = ??', ['newer.pr_number', 'scored.pr_number'])
        .orderBy([{ column: 'newer.created_at', order: 'desc' }, { column: 'newer.id', order: 'desc' }])
        .limit(1);
    const rows = await database('review_scores as scored')
        .where('scored.repository_id', repository)
        .whereIn('scored.pr_number', numbers)
        .where('scored.id', newest)
        .select('scored.*') as ReviewScoreRow[];
    for (const row of rows) latest.set(Number(row.pr_number), row);
    return latest;
}

/** The newest earlier review of a pull request: the head it saw and the epic merged set it recorded. */
export interface PreviousReview {
    headSha: string;
    /** Plan issues merged into the epic branch when that review ran; null when it recorded none. */
    mergedIssues: number[] | null;
}

/**
 * The newest review recorded for a pull request with a head SHA, whatever that
 * head is (a repeat review at an unchanged head compares against the review
 * just before it), with the epic merged set read from that same row. Null when
 * no review of the pull request recorded a head.
 */
export async function findPreviousReview(database: Knex, repository: string, prNumber: number): Promise<PreviousReview | null> {
    const row = await database('review_scores')
        .where({ repository_id: repository, pr_number: prNumber })
        .whereNotNull('head_sha')
        .orderBy([{ column: 'created_at', order: 'desc' }, { column: 'id', order: 'desc' }])
        .first('head_sha', 'epic_merged_issues') as { head_sha: string | null; epic_merged_issues?: string | null } | undefined;
    if (!row?.head_sha) return null;
    return { headSha: row.head_sha, mergedIssues: parseEpicMergedIssues(row.epic_merged_issues) };
}

/** The fields of a stored score row that identify its review round and its verdict. */
export interface ReviewRoundRow {
    task_id: string;
    score: number;
    blocker_count: number;
    head_sha: string | null;
    cycle_number?: number | null;
}

/** The newest review round of a pull request, summarized as one verdict. */
export interface ReviewRoundSummary<T extends ReviewRoundRow = ReviewRoundRow> {
    /** The lowest score of the round: one reviewer's clean score never covers another's lower one. */
    score: number;
    /** Blockers reported by all reviewers of the round together. */
    blockerCount: number;
    headSha: string | null;
    /** The round's rows, oldest first. */
    rows: T[];
}

/**
 * The newest review round in a score history (oldest first): every row the
 * newest row's review job wrote for the same head (and Ultrafix cycle). One
 * `/review` that asks several models writes one row per reviewer, in posting
 * order; the round's verdict must not depend on which reviewer posted last,
 * so it reports the lowest score and every blocker. A later review of a
 * newer head is a new job, so it replaces the round.
 */
export function latestReviewRound<T extends ReviewRoundRow>(history: readonly T[]): ReviewRoundSummary<T> | null {
    const latest = history.at(-1);
    if (!latest) return null;
    // A row without its task is a round of its own: nothing ties it to another row.
    const rows = !latest.task_id ? [latest] : history.filter(row => row.task_id === latest.task_id
        && (row.head_sha ?? null) === (latest.head_sha ?? null)
        && (row.cycle_number ?? null) === (latest.cycle_number ?? null));
    return {
        score: Math.min(...rows.map(row => row.score)),
        blockerCount: rows.reduce((total, row) => total + (Number(row.blocker_count) || 0), 0),
        headSha: latest.head_sha ?? null,
        rows,
    };
}

export interface PullRequestOutcomeEvent {
    repository: string;
    prNumber: number;
    action: 'closed' | 'reopened';
    merged: boolean;
    mergedAt?: string | null;
    closedAt?: string | null;
}

const isoOrNow = (value: string | null | undefined): string => {
    const parsed = value ? new Date(value) : new Date();
    return (Number.isNaN(parsed.getTime()) ? new Date() : parsed).toISOString();
};

/**
 * Record a pull request's final outcome on its `notification_pull_request_state`
 * row. A reopened pull request is open again, so its outcome is cleared; a
 * merge is final and is never cleared.
 */
export async function recordPullRequestOutcome(database: Knex, event: PullRequestOutcomeEvent): Promise<void> {
    const identity = { repository: event.repository, pr_number: event.prNumber };
    if (event.action === 'reopened') {
        await database('notification_pull_request_state').where(identity).whereNull('merged_at')
            .update({ outcome: null, closed_at: null });
        return;
    }
    const closedAt = isoOrNow(event.closedAt ?? event.mergedAt);
    const values: Record<string, unknown> = {
        outcome: event.merged ? 'merged' : 'closed',
        closed_at: closedAt,
        ...(event.merged && { merged_at: isoOrNow(event.mergedAt ?? event.closedAt) }),
    };
    await database.transaction(async trx => {
        await trx('notification_pull_request_state')
            .insert({ ...identity, merged_at: null, ...values })
            .onConflict(['repository', 'pr_number'])
            .merge(values);
        await appendPullRequestOutcomeEvent(trx, { ...event, closedAt });
    });
}

/**
 * Journal a merge or a close. A merge happens once; a pull request can be
 * closed, reopened and closed again, so each close is keyed by its time.
 */
export async function appendPullRequestOutcomeEvent(database: Knex, event: {
    repository: string; prNumber: number; merged: boolean; closedAt?: string | null; mergedAt?: string | null;
}): Promise<void> {
    const at = event.merged ? isoOrNow(event.mergedAt ?? event.closedAt) : isoOrNow(event.closedAt);
    await appendRepositoryEvent(database, {
        repository: event.repository, domain: 'pull_request', type: event.merged ? 'merged' : 'closed',
        entityId: event.prNumber, prNumber: event.prNumber, occurredAt: at,
        dedupeKey: event.merged ? `pr:${event.prNumber}:merged` : `pr:${event.prNumber}:closed:${at}`,
    });
}
