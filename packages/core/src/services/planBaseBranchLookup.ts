import { db as defaultDb } from '../db/connection.js';
import { planBaseBranchFromConfig } from './planBaseBranch.js';

type Database = typeof defaultDb;

/**
 * The base branch set on the plan an issue belongs to, looked up through
 * `plan_issues` by repository and issue number. Null when the issue is not
 * part of a plan or the plan sets no base branch. Read failures propagate.
 */
export async function findPlanBaseBranchForIssue(
  repository: string, issueNumber: number, database: Database = defaultDb,
): Promise<string | null> {
  const planIssue = await database('plan_issues').where({ repository, issue_number: issueNumber }).first();
  const draftId = (planIssue as { draft_id?: string } | undefined)?.draft_id;
  if (!draftId) return null;
  const draft = await database('task_drafts').where({ draft_id: draftId }).first();
  return planBaseBranchFromConfig((draft as { context_config?: unknown } | undefined)?.context_config);
}

/**
 * The base branch set on the plan an epic branch belongs to. Epic branches
 * are named after the plan's first issue (`{id}-epic-...`), which locates
 * the plan. Null when there is no plan or it sets no base branch.
 */
export async function findPlanBaseBranchForEpicBranch(
  repository: string, epicBranch: string, database: Database = defaultDb,
): Promise<string | null> {
  const match = /^(\d+)-epic-/.exec(epicBranch);
  if (!match) return null;
  return findPlanBaseBranchForIssue(repository, parseInt(match[1], 10), database);
}
