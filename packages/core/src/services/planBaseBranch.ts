import logger from '../utils/logger.js';

/**
 * A plan's base branch: the branch its work targets (the epic pull request,
 * or the pull requests of a plan without an epic). It is the plan's
 * `context_config.baseBranch` when set, else the repository default branch.
 * Several plans can share one base branch, which then serves as an
 * integration branch. The database lookups live in planBaseBranchLookup.ts,
 * so this module stays free of the database connection.
 */

interface RequestOctokit {
  request: (route: string, parameters: Record<string, unknown>) => Promise<{ data: unknown }>;
}

interface WarnLogger {
  warn: (obj: Record<string, unknown>, msg: string) => void;
}

/** The base branch stored on a plan's context_config, or null when the plan does not set one. */
export function planBaseBranchFromConfig(contextConfig: unknown): string | null {
  let parsed: unknown = contextConfig;
  try {
    if (typeof contextConfig === 'string') parsed = JSON.parse(contextConfig || '{}');
  } catch {
    return null;
  }
  const value = parsed && typeof parsed === 'object' ? (parsed as { baseBranch?: unknown }).baseBranch : undefined;
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

/**
 * The repository default branch as GitHub reports it. Throws when it cannot
 * be read, so callers that act on it (creating a branch from its head) never
 * act on a guess.
 */
export async function readVerifiedRepositoryDefaultBranch(
  octokit: RequestOctokit,
  { owner, repo }: { owner: string; repo: string },
): Promise<string> {
  const response = await octokit.request('GET /repos/{owner}/{repo}', { owner, repo });
  const defaultBranch = (response.data as { default_branch?: unknown } | null)?.default_branch;
  if (typeof defaultBranch !== 'string' || !defaultBranch) throw new Error(`the default branch of ${owner}/${repo} was not reported`);
  return defaultBranch;
}

/**
 * The repository default branch, falling back to 'main' only when GitHub
 * cannot be read. Only for choosing a target; never to create a branch from.
 */
export async function readRepositoryDefaultBranch(
  octokit: RequestOctokit,
  { owner, repo, log = logger }: { owner: string; repo: string; log?: WarnLogger },
): Promise<string> {
  try {
    return await readVerifiedRepositoryDefaultBranch(octokit, { owner, repo });
  } catch (error) {
    log.warn({ owner, repo, error: (error as Error).message }, 'Failed to resolve repository default branch; falling back to main');
    return 'main';
  }
}

/**
 * The one decision of a plan's base branch: the plan's own `baseBranch`, else
 * the repository default branch (read from GitHub unless the caller knows it).
 */
export async function resolvePlanBaseBranch(options: {
  planBaseBranch: string | null | undefined;
  /** Needed (with octokit) only when the default branch must be read from GitHub. */
  owner?: string;
  repo?: string;
  octokit?: RequestOctokit;
  defaultBranch?: string | null;
  log?: WarnLogger;
}): Promise<string> {
  const own = options.planBaseBranch?.trim();
  if (own) return own;
  if (options.defaultBranch) return options.defaultBranch;
  if (!options.octokit || !options.owner || !options.repo) return 'main';
  return readRepositoryDefaultBranch(options.octokit, { owner: options.owner, repo: options.repo, log: options.log });
}

/** Raised when a plan's missing base branch could not be created; the start is refused. */
export class PlanBaseBranchError extends Error {
  readonly code = 'PLAN_BASE_BRANCH_UNAVAILABLE';
  constructor(readonly baseBranch: string, readonly repository: string, detail: string) {
    super(`The plan's base branch '${baseBranch}' does not exist in ${repository} and could not be created from the default branch: ${detail}`);
    this.name = 'PlanBaseBranchError';
  }
}

function isStatus(error: unknown, status: number): boolean {
  return (error as { status?: number } | null)?.status === status;
}

/**
 * Makes sure a plan's base branch exists, creating it from the head of the
 * repository default branch when it does not. A branch another plan (or a
 * concurrent start) created meanwhile is reused. The default branch is read
 * from GitHub here, never guessed: when it cannot be read, a missing branch
 * is not created and PlanBaseBranchError is thrown, as for any failure to
 * create it.
 */
export async function ensurePlanBaseBranch(
  octokit: RequestOctokit,
  { owner, repo, baseBranch, log = logger }: {
    owner: string; repo: string; baseBranch: string;
    log?: WarnLogger & { info?: (obj: Record<string, unknown>, msg: string) => void };
  },
): Promise<{ baseBranch: string; created: boolean }> {
  const repository = `${owner}/${repo}`;
  try {
    await octokit.request('GET /repos/{owner}/{repo}/git/ref/{ref}', { owner, repo, ref: `heads/${baseBranch}` });
    return { baseBranch, created: false };
  } catch (error) {
    if (!isStatus(error, 404)) throw new PlanBaseBranchError(baseBranch, repository, (error as Error).message);
  }
  try {
    const defaultBranch = await readVerifiedRepositoryDefaultBranch(octokit, { owner, repo });
    const head = await octokit.request('GET /repos/{owner}/{repo}/git/ref/{ref}', { owner, repo, ref: `heads/${defaultBranch}` });
    const sha = (head.data as { object?: { sha?: string } }).object?.sha;
    if (!sha) throw new Error(`the head of '${defaultBranch}' could not be read`);
    try {
      await octokit.request('POST /repos/{owner}/{repo}/git/refs', { owner, repo, ref: `refs/heads/${baseBranch}`, sha });
    } catch (error) {
      // Created by a concurrent start: reuse it.
      if (isStatus(error, 422) && /already exists/i.test((error as Error).message ?? '')) return { baseBranch, created: false };
      throw error;
    }
    log.info?.({ owner, repo, baseBranch, defaultBranch, sha }, 'Created missing plan base branch from the default branch head');
    return { baseBranch, created: true };
  } catch (error) {
    if (error instanceof PlanBaseBranchError) throw error;
    throw new PlanBaseBranchError(baseBranch, repository, (error as Error).message);
  }
}
