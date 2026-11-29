import type * as configManager from '@propr/core';
import type { RepoToMonitor } from '@propr/core';
import { withDefaultRepoOptions } from './configRepoValidation.js';

type RepoConfigStore = Pick<typeof configManager, 'loadMonitoredReposRaw' | 'loadGitHubAttachmentCapacity'>;

/** Add by repository name and preserve all existing entries, including disabled ones. */
export function appendMissingRepos(previous: RepoToMonitor[], candidates: RepoToMonitor[]): RepoToMonitor[] {
  const names = new Set(previous.map(repo => repo.name.toLowerCase()));
  const additions = candidates.filter(repo => {
    const name = repo.name.toLowerCase();
    if (names.has(name)) return false;
    names.add(name);
    return true;
  });
  return additions.length ? [...previous, ...additions] : previous;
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
