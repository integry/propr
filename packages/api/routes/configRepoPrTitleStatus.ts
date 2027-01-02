import type { RepoToMonitor } from '@propr/core';

function repositoryKeyOf(name: string): string {
  return name.trim().toLowerCase();
}

/** Repository-wide stored value: on unless a branch entry of the repository turns it off. */
export function resolveStoredRepoPrTitleStatus(entries: readonly RepoToMonitor[]): boolean {
  return !entries.some(entry => entry.prTitleStatus === false);
}

/** Apply a change across branch entries, retaining the repository value for older clients. */
export function preserveRepositoryBooleanSetting(
  previousRepos: RepoToMonitor[],
  normalizedRepos: RepoToMonitor[],
  incomingRepos: unknown[],
  field: 'prTitleStatus' | 'autoUltrafixOnOpen' = 'prTitleStatus'
): RepoToMonitor[] {
  const storedByRepository = new Map<string, boolean>();
  for (const key of new Set(previousRepos.map(repo => repositoryKeyOf(repo.name)))) {
    const entries = previousRepos.filter(repo => repositoryKeyOf(repo.name) === key);
    storedByRepository.set(key, field === 'prTitleStatus' ? resolveStoredRepoPrTitleStatus(entries) : entries.some(entry => entry[field] === true));
  }

  const changedByRepository = new Map<string, boolean>();
  normalizedRepos.forEach((repo, index) => {
    const incoming = incomingRepos[index] as Partial<RepoToMonitor> | undefined;
    if (typeof incoming?.[field] !== 'boolean') return;
    const repositoryKey = repositoryKeyOf(repo.name);
    if (changedByRepository.has(repositoryKey)) return;
    const previousEntry = previousRepos.find(candidate => candidate.id === repo.id);
    const previousValue = previousEntry ? (previousEntry[field] ?? (field === 'prTitleStatus')) : storedByRepository.get(repositoryKey);
    if (previousValue !== incoming[field]) changedByRepository.set(repositoryKey, incoming[field]);
  });

  return normalizedRepos.map(repo => {
    const repositoryKey = repositoryKeyOf(repo.name);
    const value = changedByRepository.get(repositoryKey)
      ?? storedByRepository.get(repositoryKey)
      ?? repo[field] ?? (field === 'prTitleStatus');
    return { ...repo, [field]: value };
  });
}
