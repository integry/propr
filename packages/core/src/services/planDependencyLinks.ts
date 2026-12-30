import { planItemExternalBlockers, resolvePlanItemIssueDependencies, type ExternalIssueRef } from '@propr/shared';

/**
 * GitHub "blocked by" links for a published plan (both intra-plan `dependsOn`
 * prerequisites and cross-batch `blockedByIssues` / explicit body blockers).
 *
 * Uses GitHub's issue dependencies REST API (repository permission
 * "Issues: write" for the POST, "Issues: read" for the GETs):
 * - `GET  /repos/{owner}/{repo}/issues/{issue_number}/dependencies/blocked_by`
 *   lists the issues the dependant is already blocked by;
 * - `POST /repos/{owner}/{repo}/issues/{issue_number}/dependencies/blocked_by`
 *   with `{ issue_id }` adds a link, where `issue_id` is the blocking issue's
 *   REST `id`, not its number.
 *
 * The documentation does not describe re-adding an existing link, so the
 * existing blockers are listed first and only missing ones are added; a 422 on
 * the add is re-checked against the list. Blockers are compared by REST `id`:
 * issue numbers are repository-local and a blocker may live in another
 * repository, so an unrelated issue sharing the prerequisite's number never
 * counts as the link. Repeating the step therefore never
 * duplicates a link. Every failure is recorded on its link and logged; nothing
 * here throws, so linking never fails a publication.
 *
 * Parent Epic tracking issues and native sub-issue links are managed by
 * `taskPlanning/epicTrackingIssue.ts`.
 */

/** Calls the GitHub REST API with an Octokit-style route; installation or user credential. */
export type GitHubRequest = (route: string, parameters: Record<string, unknown>) => Promise<{ data: unknown }>;

export interface PlanDependencyLink {
  /** The dependant issue, blocked by `blockedBy`. */
  issue: number;
  blockedBy: number;
  /** Set when the blocking issue lives in another repository (`owner/repo`). */
  blockedByRepository?: string;
  status: 'created' | 'existing' | 'failed';
  error?: string;
}

export interface PlanDependencyLinksResult {
  syncedAt: string;
  links: PlanDependencyLink[];
}

interface LinkLogger {
  info(object: Record<string, unknown>, message: string): void;
  warn(object: Record<string, unknown>, message: string): void;
}

export interface SyncPlanDependencyLinksOptions {
  request: GitHubRequest;
  owner: string;
  repo: string;
  /** The published plan items, in order, with their `id` and `dependsOn`. */
  plan: readonly unknown[];
  /** Each item's issue number by position; unpublished items are absent. */
  issueNumbers: ReadonlyArray<number | null | undefined>;
  /** REST ids captured when issues were created; missing ones are looked up. */
  issueIds?: ReadonlyMap<number, number>;
  logger?: LinkLogger;
  /** Called before each dependant issue is linked, e.g. to renew a publication claim. Errors propagate. */
  beforeIssue?: (issue: number) => Promise<void>;
}

const BLOCKED_BY_PAGE_SIZE = 100;
const BLOCKED_BY_MAX_PAGES = 10;

function errorMessage(error: unknown): string {
  const status = (error as { status?: unknown })?.status;
  const message = error instanceof Error ? error.message : String(error);
  return typeof status === 'number' ? `${status}: ${message}` : message;
}

/** The REST ids of the listed blockers; the page length counts every entry, with or without an id. */
function blockerIdsOf(data: unknown): { ids: number[]; entries: number } {
  if (!Array.isArray(data)) return { ids: [], entries: 0 };
  const ids = data.map(entry => (entry as { id?: unknown })?.id).filter((value): value is number => typeof value === 'number');
  return { ids, entries: data.length };
}

/** The REST ids of the issues `issue` is blocked by, in any repository. */
async function listBlockedBy(request: GitHubRequest, owner: string, repo: string, issue: number): Promise<Set<number>> {
  const blockers = new Set<number>();
  for (let page = 1; page <= BLOCKED_BY_MAX_PAGES; page++) {
    const response = await request('GET /repos/{owner}/{repo}/issues/{issue_number}/dependencies/blocked_by',
      { owner, repo, issue_number: issue, per_page: BLOCKED_BY_PAGE_SIZE, page });
    const { ids, entries } = blockerIdsOf(response.data);
    ids.forEach(id => blockers.add(id));
    if (entries < BLOCKED_BY_PAGE_SIZE) break;
  }
  return blockers;
}

/** One issue another is blocked by, as GitHub lists it. */
export interface BlockedByIssue {
  /** REST id. */
  id: number;
  number: number;
  /** `owner/repo` of the blocking issue. */
  repository: string;
  /** `open` or `closed`. */
  state: string;
}

/** `owner/repo` of a listed issue: from its `repository` object, else its `repository_url`. */
function repositoryOf(entry: Record<string, unknown>): string | null {
  const fullName = (entry.repository as { full_name?: unknown } | undefined)?.full_name;
  if (typeof fullName === 'string' && fullName.includes('/')) return fullName;
  const url = entry.repository_url;
  if (typeof url !== 'string') return null;
  const match = /\/repos\/([^/]+)\/([^/]+)\/?$/.exec(url);
  return match ? `${match[1]}/${match[2]}` : null;
}

/**
 * Every issue `issue` is blocked by, in any repository, with its REST id, repository and state.
 * Throws when the list cannot be read or an entry does not identify its issue: a partial
 * answer must never be taken for the whole set of links.
 */
export async function listBlockedByIssues(request: GitHubRequest, owner: string, repo: string, issue: number): Promise<BlockedByIssue[]> {
  const blockers = new Map<number, BlockedByIssue>();
  for (let page = 1; page <= BLOCKED_BY_MAX_PAGES; page++) {
    const response = await request('GET /repos/{owner}/{repo}/issues/{issue_number}/dependencies/blocked_by',
      { owner, repo, issue_number: issue, per_page: BLOCKED_BY_PAGE_SIZE, page });
    if (!Array.isArray(response.data)) throw new Error(`GitHub returned no "blocked by" list for issue #${issue}`);
    for (const raw of response.data as Array<Record<string, unknown> | null>) {
      const entry = raw ?? {};
      const repository = repositoryOf(entry);
      if (typeof entry.id !== 'number' || typeof entry.number !== 'number' || !repository) {
        throw new Error(`GitHub listed a "blocked by" issue of #${issue} without its id, number or repository`);
      }
      blockers.set(entry.id, { id: entry.id, number: entry.number, repository, state: typeof entry.state === 'string' ? entry.state : 'open' });
    }
    if (response.data.length < BLOCKED_BY_PAGE_SIZE) break;
  }
  return [...blockers.values()];
}

interface Repository { request: GitHubRequest; owner: string; repo: string }

async function addBlockedBy({ request, owner, repo }: Repository, issue: number,
  blockedById: number): Promise<'created' | 'existing'> {
  try {
    await request('POST /repos/{owner}/{repo}/issues/{issue_number}/dependencies/blocked_by',
      { owner, repo, issue_number: issue, issue_id: blockedById });
    return 'created';
  } catch (error) {
    // A concurrent attempt may have added the link since it was listed.
    if ((error as { status?: unknown })?.status !== 422) throw error;
    const recheck = await listBlockedBy(request, owner, repo, issue).catch(() => new Set<number>());
    if (!recheck.has(blockedById)) throw error;
    return 'existing';
  }
}

/** The dependant → prerequisite issue edges of a published plan (intra-plan `dependsOn` only). */
export function planDependencyEdges(plan: readonly unknown[], issueNumbers: ReadonlyArray<number | null | undefined>):
  Array<{ issue: number; blockedBy: number[] }> {
  return resolvePlanItemIssueDependencies(plan, issueNumbers)
    .filter(entry => entry.issueNumber !== null && entry.dependsOnIssues.length > 0)
    .map(entry => ({ issue: entry.issueNumber!, blockedBy: entry.dependsOnIssues }));
}

function combinedDependencyEdges(
  plan: readonly unknown[],
  issueNumbers: ReadonlyArray<number | null | undefined>,
  owner: string,
  repo: string,
): Array<{ issue: number; blockedBy: ExternalIssueRef[] }> {
  const intra = resolvePlanItemIssueDependencies(plan, issueNumbers);
  const edges: Array<{ issue: number; blockedBy: ExternalIssueRef[] }> = [];
  const lowerOwner = owner.toLowerCase();
  const lowerRepo = repo.toLowerCase();

  for (const entry of intra) {
    if (entry.issueNumber === null) continue;
    const issue = entry.issueNumber;
    const seen = new Set<string>();
    const blockers: ExternalIssueRef[] = [];
    const addBlocker = (ref: ExternalIssueRef) => {
      const sameRepo = ref.owner.toLowerCase() === lowerOwner && ref.repo.toLowerCase() === lowerRepo;
      if (sameRepo && ref.number === issue) return;
      const key = `${ref.owner.toLowerCase()}/${ref.repo.toLowerCase()}#${ref.number}`;
      if (seen.has(key)) return;
      seen.add(key);
      blockers.push(ref);
    };
    for (const number of entry.dependsOnIssues) addBlocker({ owner, repo, number });
    for (const ref of planItemExternalBlockers(plan[entry.index], owner, repo)) addBlocker(ref);
    if (blockers.length) edges.push({ issue, blockedBy: blockers });
  }
  return edges;
}

/**
 * Adds a "blocked by" link on GitHub from each published issue to each of its
 * prerequisite issues (both intra-plan `dependsOn` and cross-batch external blockers).
 * Run once every issue of the plan exists. A plan without dependencies makes no
 * GitHub calls and returns null.
 */
export async function syncPlanDependencyLinks(options: SyncPlanDependencyLinksOptions): Promise<PlanDependencyLinksResult | null> {
  const { request, owner, repo, logger } = options;
  const edges = combinedDependencyEdges(options.plan, options.issueNumbers, owner, repo);
  if (!edges.length) return null;
  const lowerOwner = owner.toLowerCase();
  const lowerRepo = repo.toLowerCase();
  const refKey = (ref: ExternalIssueRef) => `${ref.owner.toLowerCase()}/${ref.repo.toLowerCase()}#${ref.number}`;
  const isCrossRepo = (ref: ExternalIssueRef) => ref.owner.toLowerCase() !== lowerOwner || ref.repo.toLowerCase() !== lowerRepo;

  const ids = new Map<string, number>();
  for (const [number, id] of options.issueIds ?? []) {
    ids.set(refKey({ owner, repo, number }), id);
  }
  const issueId = async (ref: ExternalIssueRef): Promise<number> => {
    const key = refKey(ref);
    const known = ids.get(key);
    if (known !== undefined) return known;
    const response = await request('GET /repos/{owner}/{repo}/issues/{issue_number}', {
      owner: ref.owner, repo: ref.repo, issue_number: ref.number,
    });
    const id = (response.data as { id?: unknown })?.id;
    if (typeof id !== 'number' || !Number.isSafeInteger(id) || id <= 0) throw new Error(`GitHub returned no id for issue ${ref.owner}/${ref.repo}#${ref.number}`);
    ids.set(key, id);
    return id;
  };

  const links: PlanDependencyLink[] = [];
  for (const edge of edges) {
    if (options.beforeIssue) await options.beforeIssue(edge.issue);
    let existing: Set<number>;
    try { existing = await listBlockedBy(request, owner, repo, edge.issue); }
    catch (error) {
      // The list fails for the same reasons an add would (permission, feature
      // unavailable); skip the adds so nothing is duplicated blindly.
      const message = errorMessage(error);
      edge.blockedBy.forEach(ref => links.push({
        issue: edge.issue,
        blockedBy: ref.number,
        ...(isCrossRepo(ref) ? { blockedByRepository: `${ref.owner}/${ref.repo}` } : {}),
        status: 'failed',
        error: message,
      }));
      continue;
    }
    for (const ref of edge.blockedBy) {
      const repoField = isCrossRepo(ref) ? { blockedByRepository: `${ref.owner}/${ref.repo}` } : {};
      try {
        // The prerequisite's own id identifies the link; its number alone could
        // match a blocker from another repository.
        const blockedById = await issueId(ref);
        const status = existing.has(blockedById) ? 'existing'
          : await addBlockedBy({ request, owner, repo }, edge.issue, blockedById);
        links.push({ issue: edge.issue, blockedBy: ref.number, ...repoField, status });
      } catch (error) {
        links.push({ issue: edge.issue, blockedBy: ref.number, ...repoField, status: 'failed', error: errorMessage(error) });
      }
    }
  }

  const failed = links.filter(link => link.status === 'failed');
  if (failed.length) {
    logger?.warn({ owner, repo, failed }, 'Some GitHub "blocked by" links for the plan were not created');
  } else {
    logger?.info({ owner, repo, links: links.length }, 'GitHub "blocked by" links for the plan are in place');
  }
  return { syncedAt: new Date().toISOString(), links };
}

/** What get_plan shows: counts, and the links that were not created. */
export function summarizePlanDependencyLinks(value: unknown): Record<string, unknown> | null {
  const result = value as Partial<PlanDependencyLinksResult> | null | undefined;
  if (!result || !Array.isArray(result.links)) return null;
  const count = (status: PlanDependencyLink['status']) => result.links!.filter(link => link?.status === status).length;
  return {
    syncedAt: result.syncedAt ?? null,
    created: count('created'),
    existing: count('existing'),
    failed: result.links.filter(link => link?.status === 'failed')
      .map(({ issue, blockedBy, blockedByRepository, error }) => ({ issue, blockedBy, ...(blockedByRepository ? { blockedByRepository } : {}), error: error ?? null })),
  };
}
