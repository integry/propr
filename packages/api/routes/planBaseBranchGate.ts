import type { Response } from 'express';
import {
  ensurePlanBaseBranch,
  getAuthenticatedOctokit,
  logger,
  PlanBaseBranchError,
  planBaseBranchFromConfig,
  readRepositoryDefaultBranch,
} from '@propr/core';

/**
 * The base branch a plan start uses: the plan's `baseBranch`, created from the
 * head of the repository default branch when it does not exist yet (another
 * plan sharing it may already have created it), else the repository default
 * branch. Throws PlanBaseBranchError when a missing base branch cannot be
 * created, before anything is dispatched.
 */
export async function preparePlanStartBaseBranch(params: {
  owner: string;
  repo: string;
  contextConfig: unknown;
  correlationId?: string;
}): Promise<string> {
  const { owner, repo } = params;
  const log = params.correlationId ? logger.withCorrelation(params.correlationId) : logger;
  const octokit = await getAuthenticatedOctokit();
  const planBaseBranch = planBaseBranchFromConfig(params.contextConfig);
  // Without a plan base branch nothing is created; the default branch is only the target, as before.
  if (!planBaseBranch) return readRepositoryDefaultBranch(octokit, { owner, repo, log });
  // An existing branch (the default branch included) is used as is. A missing
  // one is created only from the default branch GitHub reports, never from a
  // fallback guessed when that read fails.
  const { baseBranch } = await ensurePlanBaseBranch(octokit, { owner, repo, baseBranch: planBaseBranch, log });
  return baseBranch;
}

/** Answers a start refused because the plan's base branch could not be created; false for any other error. */
export function sendPlanBaseBranchError(res: Response, error: unknown): boolean {
  if (!(error instanceof PlanBaseBranchError)) return false;
  res.status(409).json({ error: error.message, code: error.code, baseBranch: error.baseBranch });
  return true;
}

/** The start response names the base branch the plan's work targets. */
export function withBaseBranch(result: unknown, baseBranch: string): unknown {
  return result && typeof result === 'object' && !Array.isArray(result) ? { ...result, baseBranch } : result;
}
