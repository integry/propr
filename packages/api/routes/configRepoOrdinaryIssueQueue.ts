import { parseOrdinaryIssueQueueSettings, resolveOrdinaryIssueQueueSettings, type OrdinaryIssueQueueSettings } from '@propr/shared';
import type { RepoToMonitor } from '@propr/core';

const repositoryKeyOf = (name: string) => name.trim().toLowerCase();
export const normalizedOrdinaryIssueQueueField = (repo: Partial<RepoToMonitor>) => repo.ordinaryIssueQueue === undefined
    ? {} : { ordinaryIssueQueue: parseOrdinaryIssueQueueSettings(repo.ordinaryIssueQueue) };

export function parseRepoObject(repo: unknown): { ok: true; value: Partial<RepoToMonitor> } | { ok: false; error: string } {
  if (!repo || typeof repo !== 'object' || Array.isArray(repo)) return { ok: false, error: 'Invalid repository format: name must be owner/repo and enabled must be a boolean' };
  const candidate = repo as Partial<RepoToMonitor>;
  try { return { ok: true, value: { ...candidate, ...normalizedOrdinaryIssueQueueField(candidate) } }; }
  catch (error) { return { ok: false, error: (error as Error).message }; }
}

/** One ordinary queue policy per repository, including legacy clients that omit it. */
export function preserveOrdinaryIssueQueue(previous: RepoToMonitor[], normalized: RepoToMonitor[], incoming: unknown[]): RepoToMonitor[] {
  const edited = new Map<string, OrdinaryIssueQueueSettings>();
  normalized.forEach((repo, index) => {
    if ((incoming[index] as Partial<RepoToMonitor>).ordinaryIssueQueue === undefined) return;
    const policy = parseOrdinaryIssueQueueSettings(repo.ordinaryIssueQueue);
    const old = resolveOrdinaryIssueQueueSettings(previous, repo.name);
    if (JSON.stringify(policy) !== JSON.stringify(old)) edited.set(repositoryKeyOf(repo.name), policy);
  });
  return normalized.map((repo, index) => {
    const policy = edited.get(repositoryKeyOf(repo.name)) ?? previous.find(entry => repositoryKeyOf(entry.name) === repositoryKeyOf(repo.name) && entry.ordinaryIssueQueue !== undefined)?.ordinaryIssueQueue;
    if (policy !== undefined) return { ...repo, ordinaryIssueQueue: policy };
    if ((incoming[index] as Partial<RepoToMonitor>).ordinaryIssueQueue !== undefined) return repo;
    const inherited = { ...repo };
    delete inherited.ordinaryIssueQueue;
    return inherited;
  });
}
