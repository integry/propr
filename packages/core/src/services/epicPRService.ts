import crypto from 'crypto';
import { getAuthenticatedOctokit } from '../auth/githubAuth.js';
import logger from '../utils/logger.js';
import { resolvePlanBaseBranch } from './planBaseBranch.js';
import { initialPullRequestStatusBlock } from './pullRequestStatus/pullRequestStatusInitialBlock.js';
import { initialPullRequestTitle } from './pullRequestStatus/pullRequestStatusTitle.js';

type OctokitLike = Awaited<ReturnType<typeof getAuthenticatedOctokit>>;

interface CreatePROptions {
  owner: string;
  repo: string;
  title: string;
  head: string;
  base: string;
  body: string;
  /** Epic progress the title slot starts with (`○ merged/total` while working, a pie circle filling with the count). */
  progress?: { merged: number; total: number } | null;
  /** The plan issue that starts next, named in the initial status block. */
  nextIssue?: number | null;
}

/**
 * Create a PR as draft when supported, falling back to ready-for-review on
 * GitHub Free private repos where drafts are unavailable.
 */
export async function createEpicPRWithDraftFallback(
  octokit: Pick<OctokitLike, 'request'>,
  opts: CreatePROptions
): Promise<{ data: { number: number; html_url: string } }> {
  // Created with the working title slot (○ and the epic's merged/total) when prTitleStatus is on, so creation costs no rename.
  const { progress, nextIssue, ...fields } = opts;
  const repository = `${opts.owner}/${opts.repo}`;
  opts = { ...fields, title: await initialPullRequestTitle(repository, opts.title, progress) };
  if (progress) {
    // The status block is in the body from the first moment, as on every ProPR pull request.
    const block = await initialPullRequestStatusBlock(repository, { epic: { ...progress, nextIssue } });
    if (block) opts = { ...opts, body: `${block}\n\n${opts.body}` };
  }
  try {
    return await octokit.request('POST /repos/{owner}/{repo}/pulls', {
      ...opts,
      draft: true
    });
  } catch (err) {
    const e = err as Error & { status?: number; message?: string };
    const msg = e.message ?? '';
    if (e.status === 422 && /draft.*not supported/i.test(msg)) {
      return await octokit.request('POST /repos/{owner}/{repo}/pulls', {
        ...opts,
        draft: false
      });
    }
    throw err;
  }
}

export interface EpicPRResult {
  success: boolean;
  prNumber?: number;
  prUrl?: string;
  branchName?: string;
  labelName?: string;
  error?: string;
}

export interface EnsureEpicPROptions {
  owner: string;
  repoName: string;
  firstIssueId: number;
  planName: string;
  baseBranch?: string;
  correlationId?: string;
  /** Issues in the plan; a new epic PR's title then starts with `○ 0/N`. */
  issueCount?: number;
  /** A frozen durable branch is recovered by head/base before creating a PR. */
  branchName?: string;
  octokit?: Pick<OctokitLike, 'request'>;
}

interface ResolveEpicBaseBranchOptions {
  octokit: Pick<OctokitLike, 'request'>;
  owner: string;
  repo: string;
  explicitBase: string | undefined;
  correlatedLogger: { warn: (obj: Record<string, unknown>, msg: string) => void };
}

/**
 * Regex pattern to detect Epic branch names.
 * Format: {id}-epic-{word1}-{word2}-{rand}
 * Example: 800-epic-short-name-x7y
 */
export const EPIC_BRANCH_PATTERN = /^(\d+)-epic-([a-z0-9]+)-([a-z0-9]+)-([a-z0-9]{3})$/;

/**
 * Generates a random 3-character alphanumeric suffix for branch name collision prevention.
 */
function generateRandomSuffix(): string {
  const chars = 'abcdefghijklmnopqrstuvwxyz0123456789';
  let result = '';
  for (let i = 0; i < 3; i++) {
    result += chars[crypto.randomInt(chars.length)];
  }
  return result;
}

/**
 * Truncates a plan name to a maximum of 2 words, keeping only alphanumeric characters.
 * Returns the words in lowercase, separated by hyphens.
 *
 * @param planName - The full plan name to truncate
 * @returns Truncated name with max 2 words (e.g., "short-name")
 */
function truncatePlanName(planName: string): string {
  // Extract alphanumeric words only
  const words = planName
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(word => word.length > 0)
    .slice(0, 2);

  // Ensure we have at least one word
  if (words.length === 0) {
    return 'epic';
  }

  // If only one word, duplicate it to maintain format
  if (words.length === 1) {
    return `${words[0]}-branch`;
  }

  return words.join('-');
}

/**
 * Generates an Epic branch name following the format: {id}-epic-{word1}-{word2}-{rand}
 *
 * @param firstIssueId - The ID of the first issue in the plan
 * @param planName - The plan name to be truncated
 * @returns Branch name like "800-epic-short-name-x7y"
 */
export function generateEpicBranchName(firstIssueId: number, planName: string): string {
  const truncatedName = truncatePlanName(planName);
  const randomSuffix = generateRandomSuffix();
  return `${firstIssueId}-epic-${truncatedName}-${randomSuffix}`;
}

/**
 * Checks if a branch name matches the Epic branch pattern.
 *
 * @param branchName - The branch name to check
 * @returns True if the branch name matches the Epic pattern
 */
export function isEpicBranch(branchName: string): boolean {
  return EPIC_BRANCH_PATTERN.test(branchName);
}

/**
 * Extracts the first issue ID from an Epic branch name.
 *
 * @param branchName - The Epic branch name (e.g., "800-epic-short-name-x7y")
 * @returns The first issue ID, or null if not a valid Epic branch
 */
export function extractFirstIssueIdFromEpicBranch(branchName: string): number | null {
  const match = branchName.match(EPIC_BRANCH_PATTERN);
  if (!match) {
    return null;
  }
  return parseInt(match[1], 10);
}

/**
 * Resolve the branch an epic should fork from. Never assume 'main': repositories
 * differ (e.g. 'master'), and forking from a non-existent branch makes the
 * base-SHA lookup 404 — which previously caused epic creation to silently fall
 * back to no epic and send auto-merge straight to the default branch. Honor an
 * explicit base when given, otherwise use the repository's actual default
 * branch, falling back to 'main' only if that lookup fails.
 */
export async function resolveEpicBaseBranch({
  octokit,
  owner,
  repo,
  explicitBase,
  correlatedLogger
}: ResolveEpicBaseBranchOptions): Promise<string> {
  // The plan's base branch decides, else the repository default branch.
  return resolvePlanBaseBranch({ planBaseBranch: explicitBase, octokit, owner, repo, log: correlatedLogger });
}

type EpicRequest = Pick<OctokitLike, 'request'>;
type EpicLog = Pick<typeof logger, 'info'>;

async function resourceExists(read: () => Promise<unknown>): Promise<boolean> {
  try { await read(); return true; }
  catch (error) {
    if ((error as { status?: number }).status === 404) return false;
    throw error;
  }
}

async function ensureEpicRef(octokit: EpicRequest, { owner, repo, baseBranch, branchName }: {
  owner: string; repo: string; baseBranch: string; branchName: string;
}, readBack: boolean, log: EpicLog) {
  if (readBack && await resourceExists(() => octokit.request('GET /repos/{owner}/{repo}/git/ref/{ref}', {
    owner, repo, ref: `heads/${branchName}`,
  }))) return;
  const { data: baseRef } = await octokit.request('GET /repos/{owner}/{repo}/git/ref/{ref}', { owner, repo, ref: `heads/${baseBranch}` });
  const sha = baseRef.object.sha;
  try {
    await octokit.request('POST /repos/{owner}/{repo}/git/refs', { owner, repo, ref: `refs/heads/${branchName}`, sha });
    log.info({ branchName, baseSha: sha }, 'Epic branch created');
  } catch (error) {
    const err = error as Error & { status?: number };
    if (err.status !== 422 || !err.message?.includes('Reference already exists')) throw error;
    log.info({ branchName }, 'Epic branch already exists');
  }
}

async function ensureEpicBaseLabel(octokit: EpicRequest, { owner, repo, labelName, planName }: {
  owner: string; repo: string; labelName: string; planName: string;
}, readBack: boolean, log: EpicLog) {
  if (readBack && await resourceExists(() => octokit.request('GET /repos/{owner}/{repo}/labels/{name}', { owner, repo, name: labelName }))) return;
  try {
    await octokit.request('POST /repos/{owner}/{repo}/labels', {
      owner, repo, name: labelName, color: '0e8a16', description: `Base branch label for Epic: ${planName}`.slice(0, 100),
    });
    log.info({ labelName }, 'Epic label created');
  } catch (error) {
    const err = error as Error & { status?: number };
    if (err.status !== 422 || !err.message?.includes('already_exists')) throw error;
    log.info({ labelName }, 'Epic label already exists');
  }
}

function detectDurableEpicPR<T extends { body?: string | null }>(pulls: T[], marker: string | null): T | undefined {
  const match = marker ? pulls.find(pr => pr.body?.endsWith(marker)) : pulls[0];
  if (marker && !match && pulls.length) throw new Error('The canonical epic branch already has a pull request without the plan marker');
  return match;
}

/**
 * Ensures an Epic PR exists for a plan, creating the branch, label, and PR if needed.
 *
 * - Branch naming: {firstIssueId}-epic-{word1}-{word2}-{rand}
 * - Creates a base-{branchName} label for child PRs to target
 * - Creates a draft PR for the Epic branch
 *
 * @param options - Options for creating the Epic PR
 * @returns Result containing PR info and branch/label names
 */
export async function ensureEpicPR(options: EnsureEpicPROptions): Promise<EpicPRResult> {
  const { owner, repoName, firstIssueId, planName, correlationId } = options;
  const correlatedLogger = correlationId ? logger.withCorrelation(correlationId) : logger;

  const octokit = options.octokit ?? await getAuthenticatedOctokit();

  const baseBranch = await resolveEpicBaseBranch({
    octokit,
    owner,
    repo: repoName,
    explicitBase: options.baseBranch,
    correlatedLogger
  });

  // Generate the Epic branch name
  const branchName = options.branchName ?? generateEpicBranchName(firstIssueId, planName);
  const labelName = `base-${branchName}`;
  const marker = options.branchName ? `<!-- propr-epic-setup:${branchName} -->` : null;

  correlatedLogger.info({
    owner,
    repoName,
    firstIssueId,
    branchName,
    labelName,
    baseBranch
  }, 'Ensuring Epic PR exists');

  try {
    await ensureEpicRef(octokit, { owner, repo: repoName, baseBranch, branchName }, Boolean(options.branchName), correlatedLogger);
    await ensureEpicBaseLabel(octokit, { owner, repo: repoName, labelName, planName }, Boolean(options.branchName), correlatedLogger);
    // A replay looks for its canonical PR before retrying POST. GitHub enforces
    // uniqueness for open PRs with this head/base, including concurrent admissions.
    if (options.branchName) {
      const existing = await octokit.request('GET /repos/{owner}/{repo}/pulls', {
        owner, repo: repoName, head: `${owner}:${branchName}`, base: baseBranch, state: 'all',
      });
      const pr = detectDurableEpicPR(existing.data, marker);
      if (pr) return { success: true, branchName, labelName, prNumber: pr.number, prUrl: pr.html_url };
    }
    // Step 4: Create the Epic PR (draft)
    let prNumber: number;
    let prUrl: string;

    try {
      const prResponse = await createEpicPRWithDraftFallback(octokit, {
        owner,
        repo: repoName,
        title: `[Epic] ${planName}`,
        head: branchName,
        base: baseBranch,
        progress: options.issueCount ? { merged: 0, total: options.issueCount } : null,
        nextIssue: firstIssueId,
        body: `## Epic PR\n\nThis PR aggregates all changes for: **${planName}**\n\nChild PRs should target the \`${branchName}\` branch using the \`${labelName}\` label.\n\n---\n*Created by ProPR AI Planner*${marker ? `\n\n${marker}` : ''}`
      });
      prNumber = prResponse.data.number;
      prUrl = prResponse.data.html_url;
      correlatedLogger.info({ prNumber, prUrl }, 'Epic PR created');
    } catch (prError) {
      const err = prError as Error & { status?: number; message?: string };
      if (err.status === 422 && err.message?.includes('A pull request already exists')) {
        // Find the existing PR
        const existingPRs = await octokit.request('GET /repos/{owner}/{repo}/pulls', {
          owner,
          repo: repoName,
          head: `${owner}:${branchName}`,
          state: 'open'
        });
        const pr = detectDurableEpicPR(existingPRs.data, marker);
        if (pr) {
          prNumber = pr.number;
          prUrl = pr.html_url;
          correlatedLogger.info({ prNumber, prUrl }, 'Found existing Epic PR');
        } else {
          throw new Error('Epic PR creation failed and no existing PR found');
        }
      } else if (err.status === 422 && err.message?.includes('No commits between')) {
        // No commits yet - branch and label are ready, PR will be created when first child PR merges
        correlatedLogger.info({ branchName, labelName }, 'Epic branch ready, PR will be created when commits are added');
        return {
          success: true,
          branchName,
          labelName
          // prNumber and prUrl are undefined - PR will be created later
        };
      } else {
        throw prError;
      }
    }

    return {
      success: true,
      prNumber,
      prUrl,
      branchName,
      labelName
    };

  } catch (error) {
    const err = error as Error;
    correlatedLogger.error({
      error: err.message,
      owner,
      repoName,
      branchName
    }, 'Failed to ensure Epic PR');

    return {
      success: false,
      error: err.message
    };
  }
}
