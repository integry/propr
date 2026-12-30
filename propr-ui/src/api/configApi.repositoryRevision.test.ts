import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getAvailableGithubRepos, getRepoConfig, StaleRepositoryConfigError, updateRepoConfig } from './configApi';
import { apiFetch, CommittedConfigWriteError } from './apiClient';

vi.mock('./apiClient', async importOriginal => ({
  ...await importOriginal<typeof import('./apiClient')>(),
  apiFetch: vi.fn(),
}));

const fetch = vi.mocked(apiFetch);
const repos = [{ id: 'one', name: 'acme/one', enabled: true }];
function reply(status: number, body: unknown, revision: string | null = null) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...(revision ? { 'X-ProPR-Config-Revision': revision } : {}) },
  });
}

describe('repository revision transport', () => {
  beforeEach(() => fetch.mockReset());

  it('loads the opaque header with an uncached read', async () => {
    fetch.mockResolvedValueOnce(reply(200, { repos_to_monitor: repos }, 'raw-1'));
    expect(await getRepoConfig()).toEqual({ repos_to_monitor: repos, revision: 'raw-1' });
    expect(fetch.mock.calls[0][1]).toMatchObject({ cache: 'no-store', credentials: 'include' });
  });

  it('sends the exact loaded token and returns the committed token', async () => {
    fetch.mockResolvedValueOnce(reply(200, { success: true, repos_to_monitor: repos }, 'raw-2'));
    expect(await updateRepoConfig(repos, 'raw-1')).toEqual({ success: true, repos_to_monitor: repos, revision: 'raw-2' });
    expect(JSON.parse(String(fetch.mock.calls[0][1]?.body))).toEqual({ repos_to_monitor: repos, expectedRevision: 'raw-1' });
  });

  it('exposes an unavailable response token and refuses an unguarded write', async () => {
    fetch.mockResolvedValueOnce(reply(200, { repos_to_monitor: repos }));
    expect((await getRepoConfig()).revision).toBeNull();
    await expect(updateRepoConfig(repos, '   ')).rejects.toThrow('Cannot save without a repository revision');
    expect(fetch).toHaveBeenCalledTimes(1);
    fetch.mockResolvedValueOnce(reply(200, { success: true, repos_to_monitor: repos }));
    expect((await updateRepoConfig(repos, 'raw-1')).revision).toBeNull();
  });

  it('classifies only a noncommitted stale revision as the specific conflict', async () => {
    fetch.mockResolvedValueOnce(reply(409, { code: 'STALE_REVISION', error: 'stale' }));
    await expect(updateRepoConfig(repos, 'raw-1')).rejects.toBeInstanceOf(StaleRepositoryConfigError);
    fetch.mockResolvedValueOnce(reply(409, { error: 'lock busy' }));
    const busy = await updateRepoConfig(repos, 'raw-1').catch(error => error);
    expect(busy).not.toBeInstanceOf(StaleRepositoryConfigError);
    expect(busy.message).toBe('lock busy');
    fetch.mockResolvedValueOnce(reply(409, { code: 'STALE_REVISION', committed: true, warning: 'saved' }));
    await expect(updateRepoConfig(repos, 'raw-1')).rejects.toBeInstanceOf(CommittedConfigWriteError);
  });
});

describe('repository suggestions scope transport', () => {
  beforeEach(() => fetch.mockReset());

  it('keeps the existing account listing by default and scopes only an explicit installation request', async () => {
    fetch.mockResolvedValueOnce(reply(200, { repos: ['acme/covered', 'other/visible'] }));
    fetch.mockResolvedValueOnce(reply(200, { repos: ['acme/covered'], suggestionScope: 'installation' }));
    expect(await getAvailableGithubRepos()).toEqual({ repos: ['acme/covered', 'other/visible'] });
    expect(await getAvailableGithubRepos('installation')).toEqual({ repos: ['acme/covered'], suggestionScope: 'installation' });
    expect(fetch).toHaveBeenNthCalledWith(1, '/api/github/repos', { credentials: 'include' });
    expect(fetch).toHaveBeenNthCalledWith(2, '/api/github/repos?scope=installation', { credentials: 'include' });
  });
});
