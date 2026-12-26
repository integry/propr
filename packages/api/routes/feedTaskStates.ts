import type { Knex } from 'knex';
import type { Request, Response } from 'express';
import { repositoryScopeOrRespond, type RepositoryScopeResolver } from '../repositoryScope.js';
import { validateTaskId } from './validation.js';
import { groupRunsByTask, type TaskIdentityRow } from './taskGrouping.js';
import { whereRepositoryMatches } from './repositoryPredicate.js';
import { recordedReviewOutcome } from './runScore.js';

export const MAX_FEED_TASK_IDS = 20;
const MAX_IDENTITIES = 20_000;
type FeedIdentity = TaskIdentityRow & { created_at: string };
const number = (value: unknown): number | null => Number.isSafeInteger(Number(value)) && Number(value) > 0 ? Number(value) : null;
const pr = (row: FeedIdentity) => number(row.pr_number) ?? number(row.job_pr_number) ?? number(row.result_pr_number);
const issue = (row: FeedIdentity) => number(row.issue_number) ?? number(row.job_issue_number);

/** Read only local, repository-scoped identity/state projections. One scan per
 * batch, at most 20 head-history reads; no preview, assignee, model or GitHub
 * enrichment. An oversized scope remains explicitly unverified rather than
 * calculating a possibly wrong latest run from truncated history. */
export async function getFeedTaskStates(db: Knex, repository: string, ids: readonly string[]) {
  if (!repository || repository === 'all' || ids.length === 0 || ids.length > MAX_FEED_TASK_IDS) throw new Error('Invalid feed task scope');
  return db.transaction(trx => readFeedTaskStates(trx, repository, ids));
}

async function readFeedTaskStates(db: Knex, repository: string, ids: readonly string[]) {
  const query = db('tasks as t').where(builder => builder.whereNull('t.task_type').orWhereNot('t.task_type', 'goal'))
    .whereExists(db('task_history as h').whereRaw('h.task_id = t.task_id').select(db.raw('1')));
  whereRepositoryMatches(query, 't.repository', repository);
  const rows = await query.select('t.task_id', 't.repository', 't.created_at', 't.issue_number', 't.pr_number',
    db.raw(`CASE WHEN json_valid(t.initial_job_data) THEN json_extract(t.initial_job_data, '$.pullRequestNumber') END AS job_pr_number`),
    db.raw(`CASE WHEN json_valid(t.initial_job_data) THEN json_extract(t.initial_job_data, '$.issueNumber') END AS job_issue_number`),
    db.raw(`CASE WHEN json_valid(t.final_result) THEN json_extract(t.final_result, '$.postProcessing.pr.number') END AS result_pr_number`))
    .orderBy('t.created_at', 'desc').limit(MAX_IDENTITIES + 1) as FeedIdentity[];
  if (rows.length > MAX_IDENTITIES) return { states: [] };
  const linkedPrs = new Map<number, Set<number>>();
  for (const row of rows) {
    const linkedIssue = number(row.job_issue_number), pull = pr(row);
    if (linkedIssue === null || pull === null) continue;
    const numbers = linkedPrs.get(linkedIssue) ?? new Set<number>();
    numbers.add(pull); linkedPrs.set(linkedIssue, numbers);
  }
  const wanted = new Set(ids);
  // The permission resolver canonicalizes GitHub repository names; grouping
  // case aliases separately could hide a newer run of the same subject.
  const groups = groupRunsByTask(rows.map(row => ({ ...row, repository }))).filter(group => group.some(row => wanted.has(String(row.task_id))));
  const states = [];
  for (const group of groups) {
    // Do not infer the disposition of an issue-only run when its exact issue
    // is linked to multiple PRs. Explicit PR-only groups are still valid.
    if (group.some(row => pr(row) === null && (linkedPrs.get(number(row.issue_number) ?? -1)?.size ?? 0) > 1)) continue;
    states.push(...await readGroupStates(db, repository, group, wanted));
  }
  return { states };
}

async function readGroupStates(db: Knex, repository: string, group: FeedIdentity[], wanted: Set<string>) {
  const head = group[0];
  if (!head || group[1]?.created_at === head.created_at) return [];
  const headId = String(head.task_id);
  // Read the latest history, and only the recorded completion's outcome.
  const recent = await db('task_history').where('task_id', headId).select('state', 'metadata', 'timestamp')
    .orderBy('timestamp', 'desc').orderBy('history_id', 'desc').limit(2);
  const history = recent[0];
  if (!history || recent[1]?.timestamp === history.timestamp) return [];
  const prNumber = group.map(pr).find(n => n !== null) ?? null;
  const mergedQuery = db('notification_pull_request_state').where({ pr_number: prNumber }).whereNotNull('merged_at');
  whereRepositoryMatches(mergedQuery, 'repository', repository);
  const merged = prNumber !== null && Boolean(await mergedQuery.first('pr_number'));
  const states = [];
  for (const anchor of group.filter(row => wanted.has(String(row.task_id)))) {
    const issueNumber = issue(anchor);
    const planQuery = db('plan_issues').where({ task_id: headId, issue_number: issueNumber });
    whereRepositoryMatches(planQuery, 'repository', repository);
    const planStatuses = issueNumber === null ? [] : await planQuery.distinct('status').limit(2);
    const planIssueStatus = planStatuses.length === 1 && typeof planStatuses[0].status === 'string' ? planStatuses[0].status : null;
    states.push({ anchorId: String(anchor.task_id), repository, headId, status: String(history.state),
      prNumber, issueNumber, merged, planIssueStatus,
      reviewOutcome: history.state === 'completed' ? recordedReviewOutcome(history.metadata) : null });
  }
  return states;
}

/** The same repository permission boundary as the task list, but never `all`. */
export function createFeedTaskStatesRoute(db: Knex, resolver: RepositoryScopeResolver) {
  return async (req: Request, res: Response): Promise<void> => {
    const raw = req.query.ids;
    const ids = typeof raw === 'string' ? raw.split(',') : [];
    if (!ids.length || ids.length > MAX_FEED_TASK_IDS || ids.some(id => id !== id.trim() || !validateTaskId(id).valid)) {
      res.status(400).json({ error: 'Expected one to twenty valid task IDs' });
      return;
    }
    const repository = await repositoryScopeOrRespond(req, res, req.query.repository, { resolver, allowAll: false, context: '/api/tasks/feed-state' });
    if (repository === null) return;
    if (!repository || repository === 'all') { res.status(400).json({ error: 'Repository is required' }); return; }
    try { res.json(await getFeedTaskStates(db, repository, [...new Set(ids)])); }
    catch (error) { console.error('Error in /api/tasks/feed-state:', error); res.status(500).json({ error: 'Internal server error' }); }
  };
}
