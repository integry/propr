/**
 * Database reads behind the plan spend reader (`planSpend.ts`). Every read is
 * one query over the whole plan, so the number of queries does not grow with
 * the number of plan issues.
 *
 * Linking rules:
 *
 * - Implementation tasks are matched on `tasks.repository` + `tasks.issue_number`
 *   (never `plan_issues.task_id`, which only holds the latest attempt), and
 *   replacement attempts through `tasks.lineage_root_task_id`.
 * - Pull request tasks are matched on `tasks.repository` and the pull request
 *   number in `tasks.pr_number`, or in `tasks.issue_number` for the pull
 *   request task types (as `pullRequestsWithOpenTasks` does).
 * - The epic pull request is the one whose head is the plan's epic branch
 *   (`context_config.epicLabel` is `base-<epic branch>`, as the epic review
 *   context resolves it). Its number is the one recorded on the plan when
 *   ProPR created or found it (`context_config.epicPrNumber`), otherwise the
 *   one a recorded follow-up or merge conflict run targeted on that branch.
 */

import type { Knex } from 'knex';

/** Task types whose PR number lives in `tasks.issue_number`. */
export const PULL_REQUEST_TASK_TYPES = ['pr-comment', 'review', 'merge_conflict'];
export const TERMINAL_TASK_STATES = ['completed', 'failed', 'cancelled'];

export interface PlanSpendDraftRow {
    draft_id: string;
    repository: string;
    context_config?: unknown;
}

export interface PlanSpendIssueRow {
    id: number;
    repository: string;
    issue_number: number;
    pr_number: number | null;
    created_at: unknown;
}

export interface PlanSpendTaskRow {
    task_id: string;
    task_type: string;
    repository: string;
    issue_number: number | null;
    pr_number: number | null;
    created_at: unknown;
    lineage_root_task_id: string | null;
    /** Latest recorded state; null when the task has no history. */
    state: string | null;
}

export interface TaskCostRow {
    totalUsd: number;
    /** Execution rows recorded for the task. */
    runs: number;
    /** Execution rows that carry a cost. */
    costed: number;
    /**
     * Compute cost of the task's runs (`llm_executions.compute_cost_usd`): the
     * list price of the sandbox's measured usage. Runs without a known rate add
     * nothing; they do not make the total a lower bound.
     */
    computeUsd?: number;
}

const normalizeRepository = (repository: string): string => repository.toLowerCase();

function parseJson(value: unknown): unknown {
    if (typeof value !== 'string') return value;
    try { return JSON.parse(value); } catch { return null; }
}

function contextConfigOf(draft: PlanSpendDraftRow): Record<string, unknown> {
    const parsed = parseJson(draft.context_config);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
}

/** The plan's epic branch, from its recorded epic label; null for a plan without an epic. */
export function planEpicBranch(draft: PlanSpendDraftRow): string | null {
    const label = contextConfigOf(draft).epicLabel;
    return typeof label === 'string' && label.startsWith('base-') && label.length > 5 ? label.slice(5) : null;
}

function recordedEpicPullRequest(draft: PlanSpendDraftRow): number | null {
    const value = Number(contextConfigOf(draft).epicPrNumber);
    return Number.isSafeInteger(value) && value > 0 ? value : null;
}

/** Epoch ms of a stored timestamp; SQLite's default timestamps carry no zone and are UTC. */
export function storedTime(value: unknown): number {
    if (value instanceof Date) return value.getTime();
    if (typeof value === 'number') return value;
    if (typeof value !== 'string') return Number.NaN;
    return Date.parse(/(Z|[+-]\d\d:?\d\d)$/.test(value) ? value.replace(' ', 'T') : `${value.replace(' ', 'T')}Z`);
}

export async function loadPlanDraft(database: Knex, draftId: string): Promise<PlanSpendDraftRow | null> {
    const row = await database('task_drafts').where({ draft_id: draftId }).first('draft_id', 'repository', 'context_config');
    return (row as PlanSpendDraftRow | undefined) ?? null;
}

export async function loadPlanIssues(database: Knex, draftId: string): Promise<PlanSpendIssueRow[]> {
    const rows = await database('plan_issues').where({ draft_id: draftId })
        .orderBy('created_at', 'asc').orderBy('id', 'asc')
        .select('id', 'repository', 'issue_number', 'pr_number', 'created_at') as PlanSpendIssueRow[];
    return rows.map(row => ({ ...row, issue_number: Number(row.issue_number), pr_number: row.pr_number === null ? null : Number(row.pr_number) }));
}

/**
 * The epic pull request number of a plan with an epic branch: the number
 * recorded on the plan, else the pull request a follow-up or merge conflict
 * run on the epic branch targeted; null when neither is known.
 */
export async function resolvePlanEpicPullRequest(database: Knex, draft: PlanSpendDraftRow): Promise<number | null> {
    const branch = planEpicBranch(draft);
    if (!branch) return null;
    const recorded = recordedEpicPullRequest(draft);
    if (recorded !== null) return recorded;
    const repository = normalizeRepository(draft.repository);
    const handoff = await database('pr_followup_handoffs')
        .whereRaw('lower(repository) = ?', [repository])
        .where(scope => scope.where('head_ref', branch).orWhere('branch_name', branch))
        .orderBy('pull_request', 'desc').first('pull_request') as { pull_request?: number } | undefined;
    if (handoff?.pull_request) return Number(handoff.pull_request);
    const safeJson = "CASE WHEN json_valid(initial_job_data) THEN initial_job_data ELSE '{}' END";
    const conflict = await database('tasks')
        .whereRaw('lower(repository) = ?', [repository])
        .where('task_type', 'merge_conflict')
        .whereRaw(`json_extract(${safeJson}, '$.headBranch') = ?`, [branch])
        .orderBy('created_at', 'desc')
        .first(database.raw(`COALESCE(pr_number, json_extract(${safeJson}, '$.pullRequestNumber'), issue_number) AS pr`)) as { pr?: number | null } | undefined;
    return conflict?.pr ? Number(conflict.pr) : null;
}

const SAFE_CONTEXT_CONFIG = "CASE WHEN json_valid(context_config) THEN context_config ELSE '{}' END";

/**
 * Records the epic pull request number on the plans whose epic branch it is
 * (`context_config.epicPrNumber`), so the plan spend can attribute the work on
 * it without a GitHub call. Returns the number of plans updated.
 */
export async function recordPlanEpicPullRequest(
    database: Knex, { repository, epicBranch, prNumber }: { repository: string; epicBranch: string; prNumber: number },
): Promise<number> {
    if (!epicBranch || !Number.isSafeInteger(prNumber) || prNumber <= 0) return 0;
    return database('task_drafts')
        .whereRaw('lower(repository) = ?', [normalizeRepository(repository)])
        .whereRaw(`json_extract(${SAFE_CONTEXT_CONFIG}, '$.epicLabel') = ?`, [`base-${epicBranch}`])
        .where(changed => changed.whereRaw(`json_extract(${SAFE_CONTEXT_CONFIG}, '$.epicPrNumber') IS NULL`)
            .orWhereRaw(`json_extract(${SAFE_CONTEXT_CONFIG}, '$.epicPrNumber') != ?`, [prNumber]))
        .update({ context_config: database.raw(`json_set(${SAFE_CONTEXT_CONFIG}, '$.epicPrNumber', ?)`, [prNumber]) });
}

function latestTaskState(database: Knex) {
    return function joinLatest(this: Knex.JoinClause): void {
        this.on('tasks.task_id', '=', 'task_history.task_id')
            .andOn('task_history.history_id', '=', database.raw('(SELECT MAX(th2.history_id) FROM task_history th2 WHERE th2.task_id = tasks.task_id)'));
    };
}

const TASK_COLUMNS = ['tasks.task_id', 'tasks.task_type', 'tasks.repository', 'tasks.issue_number', 'tasks.pr_number',
    'tasks.created_at', 'tasks.lineage_root_task_id', 'task_history.state'];

/** Numbers of one repository a plan's tasks may carry. */
export interface RepositoryNumbers {
    issues: number[];
    pullRequests: number[];
}

/**
 * Candidate tasks of a plan: tasks in the plan's repositories whose issue or
 * pull request number is one of the plan's, plus every replacement attempt
 * whose lineage root is among them. The caller applies the linking rules.
 */
export async function loadCandidateTasks(database: Knex, numbers: ReadonlyMap<string, RepositoryNumbers>): Promise<PlanSpendTaskRow[]> {
    const scopes = [...numbers].filter(([, wanted]) => wanted.issues.length > 0 || wanted.pullRequests.length > 0);
    if (scopes.length === 0) return [];
    const direct = await database('tasks').leftJoin('task_history', latestTaskState(database)).select(TASK_COLUMNS)
        .where(outer => {
            for (const [repository, wanted] of scopes) {
                outer.orWhere(scope => scope.whereRaw('lower(tasks.repository) = ?', [normalizeRepository(repository)])
                    .where(match => match
                        .whereIn('tasks.issue_number', [...wanted.issues, ...wanted.pullRequests])
                        .orWhereIn('tasks.pr_number', wanted.pullRequests)));
            }
        }) as PlanSpendTaskRow[];
    if (direct.length === 0) return direct;
    const known = new Set(direct.map(row => row.task_id));
    const replacements = await database('tasks').leftJoin('task_history', latestTaskState(database)).select(TASK_COLUMNS)
        .whereIn('tasks.lineage_root_task_id', [...known])
        .whereNotIn('tasks.task_id', [...known]) as PlanSpendTaskRow[];
    return [...direct, ...replacements];
}

/** Recorded execution costs by task: their sum, and how many runs were recorded with and without a cost. */
export async function loadTaskCosts(database: Knex, taskIds: readonly string[]): Promise<Map<string, TaskCostRow>> {
    const costs = new Map<string, TaskCostRow>();
    if (taskIds.length === 0) return costs;
    const rows = await database('llm_executions').whereIn('task_id', [...new Set(taskIds)]).groupBy('task_id')
        .select('task_id')
        .sum({ total: 'cost_usd' })
        .count({ runs: '*' })
        .count({ costed: 'cost_usd' })
        .sum({ compute: 'compute_cost_usd' }) as Array<{ task_id: string; total: number | string | null; runs: number | string; costed: number | string; compute: number | string | null }>;
    for (const row of rows) {
        const total = Number(row.total ?? 0);
        const compute = Number(row.compute ?? 0);
        costs.set(row.task_id, {
            totalUsd: Number.isFinite(total) ? total : 0, runs: Number(row.runs) || 0, costed: Number(row.costed) || 0,
            computeUsd: Number.isFinite(compute) ? compute : 0,
        });
    }
    return costs;
}

/** Cost of the plan's generation and refinement calls. */
export async function loadPlanningCost(database: Knex, draftId: string): Promise<number> {
    const row = await database('llm_logs')
        .where(scope => scope.where('plan_draft_id', draftId)
            // Rows written before the work-reference columns carry only `draft_id`.
            .orWhere(legacy => legacy.whereNull('plan_draft_id').where('draft_id', draftId).where('execution_type', 'like', 'plan-%')))
        .sum({ total: 'cost_usd' }).first() as { total?: number | string | null } | undefined;
    const total = Number(row?.total ?? 0);
    return Number.isFinite(total) ? total : 0;
}

export interface TasklessPullRequestCost {
    repository: string;
    prNumber: number;
    totalUsd: number;
    /** Runs (task ids) on the pull request with a log recorded without a cost: the total is a lower bound. */
    missingCostTaskCount: number;
    /**
     * Compute cost of those runs: `llm_executions.compute_cost_usd` of their
     * task-less execution rows, found through the session id their log shares.
     */
    computeUsd?: number;
}

/** Logs of agent runs on the plan's pull requests whose task id has no `tasks` row. */
function tasklessPullRequestLogs(database: Knex, scopes: ReadonlyArray<[string, RepositoryNumbers]>): Knex.QueryBuilder {
    return database('llm_logs')
        .whereNotNull('llm_logs.task_id')
        .whereNotExists(function existingTask(this: Knex.QueryBuilder) {
            this.select(database.raw('1')).from('tasks').whereRaw('tasks.task_id = llm_logs.task_id');
        })
        .where(outer => {
            for (const [repository, wanted] of scopes) {
                outer.orWhere(scope => scope.whereRaw('lower(llm_logs.work_repository) = ?', [normalizeRepository(repository)])
                    .whereIn('llm_logs.pr_number', wanted.pullRequests));
            }
        });
}

/**
 * Compute cost of the task-less runs on the plan's pull requests, by
 * repository and pull request. Their `llm_executions` row (recorded with a
 * null `task_id`, so never read by `loadTaskCosts`) carries no repository or
 * pull request; it is found through the agent session id its `llm_logs` row
 * shares. Each execution row is counted once per pull request, however many
 * log rows its session has.
 */
async function loadTasklessPullRequestCompute(database: Knex, scopes: ReadonlyArray<[string, RepositoryNumbers]>): Promise<Map<string, number>> {
    const sessions = tasklessPullRequestLogs(database, scopes)
        .whereNotNull('llm_logs.session_id').whereNot('llm_logs.session_id', 'unknown')
        .distinct(database.raw('lower(llm_logs.work_repository) AS repository'), 'llm_logs.pr_number', 'llm_logs.session_id')
        .as('runs');
    const rows = await database.from(sessions)
        .join('llm_executions', 'llm_executions.session_id', 'runs.session_id')
        .whereNull('llm_executions.task_id')
        .groupBy('runs.repository', 'runs.pr_number')
        .select('runs.repository', 'runs.pr_number')
        .sum({ compute: 'llm_executions.compute_cost_usd' }) as Array<{ repository: string; pr_number: number; compute: number | string | null }>;
    const compute = new Map<string, number>();
    for (const row of rows) {
        const usd = Number(row.compute ?? 0);
        if (Number.isFinite(usd) && usd > 0) compute.set(`${row.repository}#${Number(row.pr_number)}`, usd);
    }
    return compute;
}

/**
 * Agent runs on the plan's pull requests that have no `tasks` row. Their
 * `llm_executions` rows carry only a task id (no repository or pull request),
 * so their model cost is read from their `llm_logs` row, which records the
 * repository and the pull request, and their compute cost from the execution
 * rows of the same session (`loadTasklessPullRequestCompute`). Only
 * task-attributed logs whose task id has no `tasks` row are read, so no run is
 * counted twice. Runs logged without a cost are counted, so the reader can
 * report the total as a lower bound.
 */
export async function loadTasklessPullRequestCosts(database: Knex, numbers: ReadonlyMap<string, RepositoryNumbers>): Promise<TasklessPullRequestCost[]> {
    const scopes = [...numbers].filter(([, wanted]) => wanted.pullRequests.length > 0);
    if (scopes.length === 0) return [];
    const [rows, compute] = await Promise.all([
        tasklessPullRequestLogs(database, scopes)
            .groupBy('llm_logs.work_repository', 'llm_logs.pr_number')
            .select('llm_logs.work_repository as repository', 'llm_logs.pr_number as pr_number')
            .sum({ total: 'llm_logs.cost_usd' })
            .select(database.raw('COUNT(DISTINCT CASE WHEN llm_logs.cost_usd IS NULL THEN llm_logs.task_id END) AS missing')) as
            Promise<Array<{ repository: string; pr_number: number; total: number | string | null; missing: number | string | null }>>,
        loadTasklessPullRequestCompute(database, scopes),
    ]);
    return rows.map(row => {
        // Rows differing only in the case of the repository share one compute figure; it goes to the first.
        const key = `${normalizeRepository(row.repository)}#${Number(row.pr_number)}`;
        const computeUsd = compute.get(key) ?? 0;
        compute.delete(key);
        return {
            repository: row.repository, prNumber: Number(row.pr_number), totalUsd: Number(row.total ?? 0) || 0,
            missingCostTaskCount: Number(row.missing ?? 0) || 0, computeUsd,
        };
    });
}
