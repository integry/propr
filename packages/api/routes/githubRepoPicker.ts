import type { Octokit } from '@octokit/core';

// The installation is chosen by the server, never by the client. This endpoint
// returns the intersection of this installation's repositories and this user's
// access. Unlike GET /installation/repositories, it needs no worker credential.
export async function listUserInstallationRepos(octokit: Octokit, installationId: string): Promise<string[]> {
  const id = Number(installationId);
  if (!/^\d+$/.test(installationId) || !Number.isSafeInteger(id) || id < 1) {
    throw new Error('Invalid configured installation');
  }
  const names = new Set<string>();
  let total: number | undefined;
  for (let page = 1; ; page++) {
    const { data, headers } = await octokit.request('GET /user/installations/{installation_id}/repositories', {
      installation_id: id, per_page: 100, page,
    });
    total ??= data.total_count;
    if (!Array.isArray(data.repositories) || !Number.isSafeInteger(total) || total < 0 || data.total_count !== total) break;
    for (const repo of data.repositories) {
      if (!repo.full_name || names.has(repo.full_name)) throw new Error('Invalid installation repository page');
      names.add(repo.full_name);
    }
    const hasNext = /rel="next"/i.test(headers.link ?? '');
    if (!hasNext && names.size === total) return [...names];
    if (!hasNext || names.size >= total || data.repositories.length !== 100) break;
  }
  // An incomplete inventory must never be treated as an empty installation.
  throw new Error('Incomplete installation repository list');
}
