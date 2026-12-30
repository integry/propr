import type { Request } from 'express';
import { parseStoredExternalIssueRefs } from '@propr/shared';
import { Octokit } from '@octokit/core';
import { db, PlanIssueStatus, getAuthenticatedOctokit, loadMonitoredReposRaw, type GitHubRequest } from '@propr/core';
import { resolveGitHubMetadataToken, verifyGitHubRepositoryAccess } from '../githubMetadataAuth.js';

/** An external lookup requires both instance configuration and the actual caller's read access.
 * Do not substitute the installation credential if the caller's grant is missing or denied. */
export function externalPlanIssueRequest(req: Request, deps: {
  loadRepos?: typeof loadMonitoredReposRaw;
  resolveToken?: typeof resolveGitHubMetadataToken;
  verifyAccess?: typeof verifyGitHubRepositoryAccess;
  requestWithToken?: (token: string, route: string, parameters: Record<string, unknown>) => Promise<{ data: unknown }>;
} = {}): GitHubRequest {
  return async (route, parameters) => {
    const repository = `${parameters.owner}/${parameters.repo}`;
    if (!route.startsWith('GET ') || !(await (deps.loadRepos ?? loadMonitoredReposRaw)()).some(repo => repo.enabled && repo.name.toLowerCase() === repository.toLowerCase())) {
      throw new Error('External prerequisite repository is not configured for this instance');
    }
    const token = await (deps.resolveToken ?? resolveGitHubMetadataToken)(req);
    await (deps.verifyAccess ?? verifyGitHubRepositoryAccess)(repository, token);
    return deps.requestWithToken ? deps.requestWithToken(token, route, parameters)
      : new Octokit({ auth: token }).request(route, parameters);
  };
}

/** Same-repository lookups retain the existing authorized plan path; foreign reads use the caller. */
export function planDependencyReadRequest(req: Request, repository: string): GitHubRequest {
  // The trusted MCP adapter supplies its scoped credential directly; an HTTP body cannot supply a function.
  const internal = (req as Request & { planDependencyRequest?: GitHubRequest }).planDependencyRequest;
  if (typeof internal === 'function') return internal;
  const external = externalPlanIssueRequest(req);
  return async (route, parameters) => `${parameters.owner}/${parameters.repo}`.toLowerCase() === repository.toLowerCase()
    ? (await getAuthenticatedOctokit()).request(route, parameters) : external(route, parameters);
}

/** Explicit prerequisites cannot be bypassed by selecting a non-graph start mode. */
export async function selectionHasExternalPrerequisites(draftId: string, issueNumber: number, allPending: boolean): Promise<boolean> {
  const selected = db('plan_issues').where({ draft_id: draftId });
  if (allPending) selected.where('status', PlanIssueStatus.PENDING);
  else selected.where('issue_number', issueNumber);
  const rows = await selected.select('depends_on_issues');
  return rows.some(row => parseStoredExternalIssueRefs(row.depends_on_issues).length > 0);
}
