import type * as configManager from '@propr/core';
import { withDefaultRepoOptions } from './configRepoValidation.js';

type RepoConfigStore = Pick<typeof configManager, 'loadMonitoredReposRaw' | 'loadGitHubAttachmentCapacity'>;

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
