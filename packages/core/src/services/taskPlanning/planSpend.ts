/**
 * Plan spend: what a plan (draft) has cost so far, in USD.
 *
 * - Planning: the plan's generation and refinement calls (`llm_logs` rows of the draft).
 * - Implementation: every implementation attempt of every plan issue, including
 *   retries and provider replacements, not only the task `plan_issues.task_id` holds.
 * - Pull request work: follow-ups, `/fix`, reviews, Ultrafix cycles and merge
 *   conflict resolution on the plan issues' pull requests and on the epic pull request.
 *
 * - Compute: the list price of the sandbox usage of those same runs
 *   (`llm_executions.compute_cost_usd`, see `computeUsage.ts`), its own part of
 *   the breakdown, including pull request runs without a `tasks` row (their
 *   execution rows found through the session id their log records). Idle cost
 *   of a runner is never part of plan spend.
 *
 * Task model costs are the sum of their `llm_executions.cost_usd`. A task still
 * running, with a run whose cost was not recorded, or with no recorded run at
 * all (including a pull request run without a `tasks` row logged without a
 * cost), makes the total a lower bound (`lowerBound`).
 *
 * Not attributed: work on the epic pull request when its number is not known
 * from the database (see `resolvePlanEpicPullRequest`), and lightweight analysis
 * calls that are recorded only in `llm_logs` for a task that has a `tasks` row.
 *
 * The reader issues a fixed number of queries whatever the number of plan issues.
 */

import type { Knex } from 'knex';
import { db } from '../../db/connection.js';
import {
    PULL_REQUEST_TASK_TYPES, TERMINAL_TASK_STATES,
    loadCandidateTasks, loadPlanDraft, loadPlanIssues, loadPlanningCost, loadTaskCosts, loadTasklessPullRequestCosts,
    resolvePlanEpicPullRequest, storedTime,
    type PlanSpendIssueRow, type PlanSpendTaskRow, type RepositoryNumbers, type TaskCostRow, type TasklessPullRequestCost,
} from './planSpendSources.js';

/**
 * An implementation task created this long before its plan issue was recorded
 * still belongs to it: the issue can be labelled for implementation on GitHub
 * moments before ProPR stores the plan issue row. Older tasks on a reused issue
 * number are not counted.
 */
export const PLAN_ISSUE_PUBLICATION_GRACE_MS = 60_000;

export interface PlanIssueSpend {
    issueNumber: number;
    repository: string;
    prNumber: number | null;
    /** Implementation attempts plus pull request work, in USD. */
    totalUsd: number;
    implementationUsd: number;
    pullRequestUsd: number;
    /** Compute cost of the issue's implementation and pull request runs (part of `totalUsd`). */
    computeUsd: number;
    taskCount: number;
}

export interface PlanSpend {
    draftId: string;
    totalUsd: number;
    /**
     * `planningUsd + implementationUsd + pullRequestsUsd + computeUsd` is `totalUsd`.
     * The first three are model cost; `computeUsd` is the list price of the
     * sandbox usage of the plan's runs (runs on a runner with no known rate add nothing).
     */
    breakdown: { planningUsd: number; implementationUsd: number; pullRequestsUsd: number; computeUsd: number };
    /** Per plan issue, in publication order. */
    issues: PlanIssueSpend[];
    /**
     * Work on the epic pull request itself: `totalUsd` is its model cost (part of
     * `pullRequestsUsd`), `computeUsd` its compute cost (part of `breakdown.computeUsd`);
     * number null when the plan has no known epic PR.
     */
    epicPullRequest: { prNumber: number | null; totalUsd: number; computeUsd: number; taskCount: number };
    /** True when a linked task is still running or has a run without a recorded cost: the total is a lower bound. */
    lowerBound: boolean;
    /** Linked tasks still running or without a recorded cost. */
    pendingTaskCount: number;
    /** Every linked task, all attempts included. */
    taskCount: number;
}

type Bucket = { kind: 'implementation' | 'pull_request'; issue: PlanSpendIssueRow } | { kind: 'epic' };

interface LinkInput {
    repository: string;
    issues: readonly PlanSpendIssueRow[];
    epicPrNumber: number | null;
    tasks: readonly PlanSpendTaskRow[];
}

const key = (repository: string, number: number): string => `${repository.toLowerCase()}#${number}`;
const round = (value: number): number => Math.round(value * 1e6) / 1e6;

const isPullRequestTask = (task: Pick<PlanSpendTaskRow, 'task_type' | 'task_id'>): boolean =>
    PULL_REQUEST_TASK_TYPES.includes(task.task_type) || /^pr-comments?-/.test(task.task_id);

/** The plan's issue and pull request numbers, by repository. */
export function planNumbers(repository: string, issues: readonly PlanSpendIssueRow[], epicPrNumber: number | null): Map<string, RepositoryNumbers> {
    const numbers = new Map<string, RepositoryNumbers>();
    const entry = (repo: string) => {
        const id = repo.toLowerCase();
        if (!numbers.has(id)) numbers.set(id, { issues: [], pullRequests: [] });
        return numbers.get(id)!;
    };
    for (const issue of issues) {
        entry(issue.repository).issues.push(issue.issue_number);
        if (issue.pr_number !== null) entry(issue.repository).pullRequests.push(issue.pr_number);
    }
    if (epicPrNumber !== null) entry(repository).pullRequests.push(epicPrNumber);
    return numbers;
}

function directBucket(task: PlanSpendTaskRow, byIssue: Map<string, PlanSpendIssueRow>, byPullRequest: Map<string, Bucket>): Bucket | null {
    if (isPullRequestTask(task)) {
        const candidates = [task.pr_number, task.issue_number].filter((value): value is number => value !== null && value !== undefined);
        for (const number of candidates) {
            const bucket = byPullRequest.get(key(task.repository, Number(number)));
            if (bucket) return bucket;
        }
        return null;
    }
    if (task.issue_number === null || task.issue_number === undefined) return null;
    const issue = byIssue.get(key(task.repository, Number(task.issue_number)));
    if (!issue) return null;
    const published = storedTime(issue.created_at);
    const created = storedTime(task.created_at);
    if (Number.isFinite(published) && Number.isFinite(created) && created < published - PLAN_ISSUE_PUBLICATION_GRACE_MS) return null;
    return { kind: 'implementation', issue };
}

/**
 * Assigns each candidate task to the plan issue implementation, the plan issue
 * pull request or the epic pull request it belongs to; tasks that belong to
 * none of them are dropped. A replacement attempt follows its lineage root.
 */
export function linkPlanTasks(input: LinkInput): Map<string, { task: PlanSpendTaskRow; bucket: Bucket }> {
    const byIssue = new Map(input.issues.map(issue => [key(issue.repository, issue.issue_number), issue]));
    const byPullRequest = new Map<string, Bucket>();
    for (const issue of input.issues) {
        if (issue.pr_number !== null) byPullRequest.set(key(issue.repository, issue.pr_number), { kind: 'pull_request', issue });
    }
    if (input.epicPrNumber !== null) byPullRequest.set(key(input.repository, input.epicPrNumber), { kind: 'epic' });

    const linked = new Map<string, { task: PlanSpendTaskRow; bucket: Bucket }>();
    const unlinked: PlanSpendTaskRow[] = [];
    for (const task of input.tasks) {
        if (linked.has(task.task_id)) continue;
        const bucket = directBucket(task, byIssue, byPullRequest);
        if (bucket) linked.set(task.task_id, { task, bucket });
        else unlinked.push(task);
    }
    for (const task of unlinked) {
        const root = task.lineage_root_task_id ? linked.get(task.lineage_root_task_id) : undefined;
        if (root && !linked.has(task.task_id)) linked.set(task.task_id, { task, bucket: root.bucket });
    }
    return linked;
}

/**
 * A task still running, or one whose cost is not fully recorded: a run recorded without a cost,
 * or no recorded run at all (nothing establishes that such a task cost nothing).
 */
const isPending = (task: PlanSpendTaskRow, cost: TaskCostRow | undefined): boolean =>
    !task.state || !TERMINAL_TASK_STATES.includes(task.state) || cost === undefined || cost.costed < cost.runs;

export interface PlanSpendInput extends LinkInput {
    draftId: string;
    planningUsd: number;
    costs: ReadonlyMap<string, TaskCostRow>;
    tasklessPullRequestCosts: readonly TasklessPullRequestCost[];
}

/** The plan spend from its rows (pure). */
export function buildPlanSpend(input: PlanSpendInput): PlanSpend {
    const perIssue = new Map(input.issues.map(issue => [issue.id, { implementationUsd: 0, pullRequestUsd: 0, computeUsd: 0, taskCount: 0 }]));
    const epic = { totalUsd: 0, computeUsd: 0, taskCount: 0 };
    let pendingTaskCount = 0;
    const linked = linkPlanTasks(input);
    for (const { task, bucket } of linked.values()) {
        const cost = input.costs.get(task.task_id);
        const usd = cost?.totalUsd ?? 0;
        const computeUsd = cost?.computeUsd ?? 0;
        if (isPending(task, cost)) pendingTaskCount++;
        if (bucket.kind === 'epic') { epic.totalUsd += usd; epic.computeUsd += computeUsd; epic.taskCount++; continue; }
        const issue = perIssue.get(bucket.issue.id)!;
        issue.taskCount++;
        issue.computeUsd += computeUsd;
        if (bucket.kind === 'implementation') issue.implementationUsd += usd;
        else issue.pullRequestUsd += usd;
    }
    const byPullRequest = new Map(input.issues.filter(issue => issue.pr_number !== null).map(issue => [key(issue.repository, issue.pr_number!), issue]));
    for (const taskless of input.tasklessPullRequestCosts) {
        const number = key(taskless.repository, taskless.prNumber);
        const issue = byPullRequest.get(number);
        const isEpic = !issue && input.epicPrNumber !== null && number === key(input.repository, input.epicPrNumber);
        if (!issue && !isEpic) continue;
        const computeUsd = taskless.computeUsd ?? 0;
        if (issue) {
            const spend = perIssue.get(issue.id)!;
            spend.pullRequestUsd += taskless.totalUsd;
            spend.computeUsd += computeUsd;
        } else {
            epic.totalUsd += taskless.totalUsd;
            epic.computeUsd += computeUsd;
        }
        // A run logged without a cost leaves the total incomplete.
        pendingTaskCount += taskless.missingCostTaskCount;
    }

    const issues = input.issues.map((issue): PlanIssueSpend => {
        const spend = perIssue.get(issue.id)!;
        return {
            issueNumber: issue.issue_number, repository: issue.repository, prNumber: issue.pr_number,
            totalUsd: round(spend.implementationUsd + spend.pullRequestUsd + spend.computeUsd),
            implementationUsd: round(spend.implementationUsd), pullRequestUsd: round(spend.pullRequestUsd),
            computeUsd: round(spend.computeUsd), taskCount: spend.taskCount,
        };
    });
    const implementationUsd = [...perIssue.values()].reduce((sum, issue) => sum + issue.implementationUsd, 0);
    const pullRequestsUsd = [...perIssue.values()].reduce((sum, issue) => sum + issue.pullRequestUsd, 0) + epic.totalUsd;
    const computeUsd = [...perIssue.values()].reduce((sum, issue) => sum + issue.computeUsd, 0) + epic.computeUsd;
    return {
        draftId: input.draftId,
        totalUsd: round(input.planningUsd + implementationUsd + pullRequestsUsd + computeUsd),
        breakdown: {
            planningUsd: round(input.planningUsd), implementationUsd: round(implementationUsd), pullRequestsUsd: round(pullRequestsUsd),
            computeUsd: round(computeUsd),
        },
        issues,
        epicPullRequest: { prNumber: input.epicPrNumber, totalUsd: round(epic.totalUsd), computeUsd: round(epic.computeUsd), taskCount: epic.taskCount },
        lowerBound: pendingTaskCount > 0,
        pendingTaskCount,
        taskCount: linked.size,
    };
}

/**
 * Reads what a plan has cost so far; null when the plan does not exist.
 * Issues a bounded number of queries regardless of the number of plan issues.
 */
export async function readPlanSpend(draftId: string, { database = db }: { database?: Knex } = {}): Promise<PlanSpend | null> {
    const draft = await loadPlanDraft(database, draftId);
    if (!draft) return null;
    const [issues, epicPrNumber, planningUsd] = await Promise.all([
        loadPlanIssues(database, draftId),
        resolvePlanEpicPullRequest(database, draft),
        loadPlanningCost(database, draftId),
    ]);
    const numbers = planNumbers(draft.repository, issues, epicPrNumber);
    const [tasks, tasklessPullRequestCosts] = await Promise.all([
        loadCandidateTasks(database, numbers),
        loadTasklessPullRequestCosts(database, numbers),
    ]);
    const linkInput = { repository: draft.repository, issues, epicPrNumber, tasks };
    const linkedIds = [...linkPlanTasks(linkInput).keys()];
    const costs = await loadTaskCosts(database, linkedIds);
    return buildPlanSpend({ ...linkInput, draftId, planningUsd, costs, tasklessPullRequestCosts });
}
