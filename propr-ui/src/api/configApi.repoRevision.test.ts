import { afterEach, describe, expect, it, vi } from 'vitest';

const apiFetch = vi.hoisted(() => vi.fn());
vi.mock('./apiClient', () => ({
  API_BASE_URL: 'https://example.test',
  apiFetch,
  handleApiResponse: async (response: Response) => {
    if (response.ok) return response;
    const data = await response.clone().json().catch(() => null) as { error?: string } | null;
    throw new Error(data?.error ?? `HTTP ${response.status}`);
  }
}));

import { getRepoConfig, StaleConfigRevisionError, updateRepoConfig } from './configApi';

const jsonResponse = (status: number, body: unknown, revision?: string) => new Response(JSON.stringify(body), {
  status,
  headers: {
    'Content-Type': 'application/json',
    ...(revision ? { 'X-ProPR-Config-Revision': revision } : {})
  }
});

describe('repository configuration revisions', () => {
  afterEach(() => apiFetch.mockReset());

  it('reads the stored revision from the repository list response', async () => {
    apiFetch.mockResolvedValueOnce(jsonResponse(200, { repos_to_monitor: [] }, 'rev-1'));
    await expect(getRepoConfig()).resolves.toEqual({ repos_to_monitor: [], revision: 'rev-1' });
  });

  it('sends the expected revision and returns the saved revision', async () => {
    apiFetch.mockResolvedValueOnce(jsonResponse(200, { success: true, repos_to_monitor: [] }, 'rev-2'));
    const repos = [{ id: 'repo-1', name: 'acme/one', enabled: true }];
    await expect(updateRepoConfig(repos, { expectedRevision: 'rev-1' })).resolves.toEqual({
      success: true, repos_to_monitor: [], revision: 'rev-2'
    });
    const [, init] = apiFetch.mock.calls[0] as [string, RequestInit];
    expect(JSON.parse(String(init.body))).toEqual({ repos_to_monitor: repos, expectedRevision: 'rev-1' });
  });

  it('omits expectedRevision when no revision is known', async () => {
    apiFetch.mockResolvedValueOnce(jsonResponse(200, { success: true, repos_to_monitor: [] }));
    await updateRepoConfig([]);
    const [, init] = apiFetch.mock.calls[0] as [string, RequestInit];
    expect(JSON.parse(String(init.body))).toEqual({ repos_to_monitor: [] });
  });

  it('reports a 409 STALE_REVISION as a stale revision error', async () => {
    apiFetch.mockResolvedValueOnce(jsonResponse(409, {
      error: 'Configuration changed. Read it again and retry with a new operation key.', code: 'STALE_REVISION'
    }));
    await expect(updateRepoConfig([], { expectedRevision: 'rev-1' })).rejects.toBeInstanceOf(StaleConfigRevisionError);
  });

  it('keeps other 409 refusals as plain errors', async () => {
    apiFetch.mockResolvedValueOnce(jsonResponse(409, { error: 'Repository is busy', code: 'OTHER' }));
    const failure = await updateRepoConfig([], { expectedRevision: 'rev-1' }).catch(error => error);
    expect(failure).toBeInstanceOf(Error);
    expect(failure).not.toBeInstanceOf(StaleConfigRevisionError);
    expect(failure.message).toBe('Repository is busy');
  });
});
