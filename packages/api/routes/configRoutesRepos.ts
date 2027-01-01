import { matchesMonitoredBranch, ordinaryIssueQueueEnabled, parseOrdinaryIssueQueueSettings } from '@propr/shared';
import type * as configManager from '@propr/core';
import type { RepoToMonitor } from '@propr/core';
import type { Response } from 'express';
import { configRevision } from './configRevision.js';
import { ConfigRouteError } from './configHelpers.js';
import { preserveRepoSettings, withDefaultRepoOptions } from './configRepoValidation.js';

type RepoConfigStore = Pick<typeof configManager, 'loadMonitoredReposRaw' | 'loadGitHubAttachmentCapacity'>;

/** Fields the server applies to every branch entry of a repository. */
const REPOSITORY_WIDE_FIELDS = [
  'notificationsEnabled', 'autoResolveMergeConflicts', 'githubPrTemplateFallback', 'autoAssignPullRequests',
  'autoAssignDefaultAssignee', 'autoAssignRequestReview', 'prTitleStatus', 'visualPreview', 'contextRepositories', 'ordinaryIssueQueue',
] as const;

/**
 * Add by repository name and preserve all existing entries, including disabled ones.
 * Existing rows are never rewritten. A new branch entry of an already monitored
 * repository inherits its repository-wide policy; a new repository keeps the
 * values it was submitted with and receives the normal defaults otherwise.
 */
export function appendMissingRepos(previous: RepoToMonitor[], candidates: RepoToMonitor[], incoming: unknown[] = candidates): RepoToMonitor[] {
  const additions: RepoToMonitor[] = [];
  const incomingAdditions: Record<string, unknown>[] = [];
  candidates.forEach((repo, index) => {
    // Setup without a branch must not disturb a previously configured entry.
    const exists = (entry: RepoToMonitor) => repo.baseBranch
      ? matchesMonitoredBranch(entry, repo.name, repo.baseBranch)
      : entry.name.toLowerCase() === repo.name.toLowerCase();
    if (previous.some(exists) || additions.some(exists)) return;
    const raw = { ...(incoming[index] as Record<string, unknown> | undefined) };
    if (previous.some(entry => entry.name.toLowerCase() === repo.name.toLowerCase())) {
      for (const field of REPOSITORY_WIDE_FIELDS) delete raw[field];
    }
    additions.push(repo);
    incomingAdditions.push(raw);
  });
  if (!additions.length) return previous;
  return [...previous, ...preserveRepoSettings(previous, additions, incomingAdditions)];
}

export async function loadReposWithAttachmentCapacity(configStore: RepoConfigStore) {
  // The UI's revision is an optimistic-concurrency token. A stale cached
  // list would prevent recovery after a 409 (or misrepresent a newer write).
  const stored = await configStore.loadMonitoredReposRaw({ fresh: true });
  const repos = stored.map(withDefaultRepoOptions);
  const decorated = await Promise.all(repos.map(async repo => {
    const plan = repo.visualPreview?.githubAttachmentPlan ?? 'auto';
    return {
      ...repo,
      visualPreview: {
        ...repo.visualPreview!,
        githubAttachmentPlan: plan,
        githubAttachmentCapacity: await configStore.loadGitHubAttachmentCapacity(plan, repo.name),
      },
    };
  }));
  return { stored, decorated };
}

export function setRepositoryRevision(res: Response, snapshot: unknown): void {
  res.setHeader('X-ProPR-Config-Revision', configRevision(snapshot));
  // The existing origin validator still controls credentialed CORS.
  res.setHeader('Access-Control-Expose-Headers', 'X-ProPR-Config-Revision');
  res.setHeader('Cache-Control', 'no-store');
}

async function assertOrdinaryQueueDispatchMode(repos: RepoToMonitor[], mode: () => Promise<'legacy' | 'transition' | 'durable'>): Promise<void> {
  if (repos.some(repo => ordinaryIssueQueueEnabled(parseOrdinaryIssueQueueSettings(repo.ordinaryIssueQueue))) && await mode() !== 'durable') {
    throw new ConfigRouteError(409, { error: 'Ordinary issue priority and blocked-by scheduling require durable issue dispatch. Complete the documented issue-dispatch cutover, or turn these options off.' });
  }
}

/** Validate the resulting whole repository policy within the same config transaction. */
export async function prepareRepoConfigMutation({ previous, normalized, incoming, addOnly, mode }: {
  previous: RepoToMonitor[]; normalized: RepoToMonitor[]; incoming: unknown[]; addOnly: unknown; mode: () => Promise<'legacy' | 'transition' | 'durable'>;
}): Promise<RepoToMonitor[]> {
  const repos = addOnly ? appendMissingRepos(previous, normalized, incoming) : preserveRepoSettings(previous, normalized, incoming);
  if (repos !== previous) await assertOrdinaryQueueDispatchMode(repos, mode);
  return repos;
}
