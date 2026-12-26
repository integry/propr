import { matchesMonitoredBranch } from '@propr/shared';
import type * as configManager from '@propr/core';
import type { RepoToMonitor } from '@propr/core';
import type { Response } from 'express';
import { setRepoConfigRevision } from './configRevision.js';
import { preserveRepoSettings, withDefaultRepoOptions } from './configRepoValidation.js';

type RepoConfigStore = Pick<typeof configManager, 'loadMonitoredReposRaw' | 'loadGitHubAttachmentCapacity'>;

/** Fields the server applies to every branch entry of a repository. */
const REPOSITORY_WIDE_FIELDS = [
  'notificationsEnabled', 'autoResolveMergeConflicts', 'githubPrTemplateFallback', 'autoAssignPullRequests',
  'autoAssignDefaultAssignee', 'autoAssignRequestReview', 'prTitleStatus', 'visualPreview', 'contextRepositories',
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
  const stored = await configStore.loadMonitoredReposRaw();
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

export async function sendRepositoryConfigSnapshot(configStore: RepoConfigStore, res: Response): Promise<void> {
  try {
    const { stored, decorated } = await loadReposWithAttachmentCapacity(configStore);
    setRepoConfigRevision(res, stored);
    res.json({ repos_to_monitor: decorated });
  } catch (error) {
    console.error('Error in /api/config/repos GET:', error);
    res.status(500).json({ error: 'Failed to load repository configuration' });
  }
}
