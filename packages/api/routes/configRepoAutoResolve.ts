import type { RepoToMonitor } from '@propr/core';

type OverrideKey = 'autoResolveMergeConflicts' | 'autoUpdateCleanBranches';

function repositoryKeyOf(name: string): string {
  return name.trim().toLowerCase();
}

/**
 * A repository override is `true`/`false`; anything else (absent, `null`) means
 * "inherit the instance default" and is not stored. Never default it to false:
 * that would silently turn "inherit" into "off" for every repository.
 */
export function normalizeBranchOverride(value: unknown): boolean | null {
  return typeof value === 'boolean' ? value : null;
}

/** `null` is valid: it clears the override so the repository inherits the instance default. */
export function isValidBranchOverride(value: unknown): boolean {
  return value === undefined || value === null || typeof value === 'boolean';
}

/** Sets the override, or removes the field entirely when the repository inherits. */
export function withBranchOverride(repo: RepoToMonitor, value: boolean | null, field: OverrideKey = 'autoResolveMergeConflicts'): RepoToMonitor {
  if (value !== null) return { ...repo, [field]: value };
  const inherited = { ...repo };
  delete inherited[field];
  return inherited;
}

/** Repository-wide stored override: the first explicit value among the repository's entries. */
export function resolveStoredBranchOverride(entries: readonly RepoToMonitor[], field: OverrideKey = 'autoResolveMergeConflicts'): boolean | null {
  for (const entry of entries) {
    const value = normalizeBranchOverride(entry[field]);
    if (value !== null) return value;
  }
  return null;
}

/**
 * Each branch automation override is repository-wide, like
 * notifications: an explicit change (`true`, `false`, or `null` to inherit) on
 * any branch entry applies to every entry of the repository. Entries submitted
 * without the field (partial or legacy clients) keep the stored override.
 */
export function preserveRepoBranchOverride(
  previousRepos: RepoToMonitor[],
  normalizedRepos: RepoToMonitor[],
  incomingRepos: unknown[],
  field: OverrideKey = 'autoResolveMergeConflicts'
): RepoToMonitor[] {
  const storedByRepository = new Map<string, boolean | null>();
  for (const key of new Set(previousRepos.map(repo => repositoryKeyOf(repo.name)))) {
    storedByRepository.set(key, resolveStoredBranchOverride(
      previousRepos.filter(repo => repositoryKeyOf(repo.name) === key), field
    ));
  }

  const changedByRepository = new Map<string, boolean | null>();
  normalizedRepos.forEach((repo, index) => {
    const incoming = incomingRepos[index] as Partial<RepoToMonitor> | undefined;
    if (incoming?.[field] === undefined) return;
    const repositoryKey = repositoryKeyOf(repo.name);
    if (changedByRepository.has(repositoryKey)) return;
    const incomingValue = normalizeBranchOverride(incoming[field]);
    const previousEntry = previousRepos.find(candidate => candidate.id === repo.id);
    const previousValue = previousEntry
      ? normalizeBranchOverride(previousEntry[field])
      : storedByRepository.get(repositoryKey) ?? null;
    // Explicit `null` clears the effective repository-wide override even when this
    // entry already omits the field (another branch entry may still carry it).
    const clearsStoredOverride = incomingValue === null && (storedByRepository.get(repositoryKey) ?? null) !== null;
    if (previousValue !== incomingValue || clearsStoredOverride) changedByRepository.set(repositoryKey, incomingValue);
  });

  return normalizedRepos.map(repo => {
    const repositoryKey = repositoryKeyOf(repo.name);
    const value = changedByRepository.has(repositoryKey)
      ? changedByRepository.get(repositoryKey) ?? null
      : storedByRepository.has(repositoryKey)
        ? storedByRepository.get(repositoryKey) ?? null
        : normalizeBranchOverride(repo[field]);
    return withBranchOverride(repo, value, field);
  });
}
