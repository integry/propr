import { beforeEach, describe, expect, it, vi } from 'vitest';
const api = vi.hoisted(() => ({ fetch: vi.fn() }));
vi.mock('./apiClient', () => ({
  API_BASE_URL: '',
  apiFetch: api.fetch,
  handleApiResponse: async (response: Response) => {
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return response;
  },
}));
import { NO_ANSWER, ProprUpdateError, cancelFlyUpdate, prepareFlyUpdate, readGuardRollback, rollbackFlyUpdate, startFlyUpdate } from './proprUpdateApi';

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

async function codeOf(promise: Promise<unknown>): Promise<string | null> {
  try {
    await promise;
    return null;
  } catch (error) {
    return error instanceof ProprUpdateError ? error.code : `not a ProprUpdateError: ${String(error)}`;
  }
}

beforeEach(() => api.fetch.mockReset());

describe('Fly update requests', () => {
  it('prepares, then starts the prepared update, and cancels one by its id', async () => {
    api.fetch.mockResolvedValueOnce(json(200, { operationId: 'op-1', plan: {}, guard: null, expiresAt: '', pinNote: '' }));
    await prepareFlyUpdate({ version: '0.10.0' });
    expect(api.fetch.mock.lastCall?.[0]).toBe('/api/admin/updates/fly/prepare');
    api.fetch.mockResolvedValueOnce(json(202, { update: {}, guard: null, pinNote: '' }));
    await startFlyUpdate({ operationId: 'op-1' });
    expect(api.fetch.mock.lastCall?.[0]).toBe('/api/admin/updates/fly');
    expect(JSON.parse((api.fetch.mock.lastCall?.[1] as RequestInit).body as string)).toEqual({ operationId: 'op-1' });
    api.fetch.mockResolvedValueOnce(json(200, { prepared: false }));
    await cancelFlyUpdate('op 1');
    expect(api.fetch.mock.lastCall?.[0]).toBe('/api/admin/updates/fly/prepare?operationId=op%201');
    expect((api.fetch.mock.lastCall?.[1] as RequestInit).method).toBe('DELETE');
  });

  it('a start or rollback the instance never answered is NO_ANSWER: it may have been applied', async () => {
    // The browser's error when Fly stops the instance before it answers.
    api.fetch.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    expect(await codeOf(startFlyUpdate({ operationId: 'op-1' }))).toBe(NO_ANSWER);
    // The Fly proxy (or the guard) answering for an instance that is gone.
    api.fetch.mockResolvedValueOnce(new Response('upstream gone', { status: 502 }));
    expect(await codeOf(startFlyUpdate({ operationId: 'op-1' }))).toBe(NO_ANSWER);
    api.fetch.mockResolvedValueOnce(json(503, { error: 'ProPR is restarting for an update; retry shortly.' }));
    expect(await codeOf(rollbackFlyUpdate({ confirmRunningWork: false }))).toBe(NO_ANSWER);
  });

  it("the instance's own refusals stay refusals, never mistaken for a restart", async () => {
    api.fetch.mockResolvedValueOnce(json(502, { error: 'Switching the Machine image failed', code: 'FLY_API_FAILED' }));
    expect(await codeOf(startFlyUpdate({ operationId: 'op-1' }))).toBe('FLY_API_FAILED');
    api.fetch.mockResolvedValueOnce(json(409, { error: 'Confirm', code: 'DATABASE_RESTORE_REQUIRED' }));
    expect(await codeOf(rollbackFlyUpdate({}))).toBe('DATABASE_RESTORE_REQUIRED');
    api.fetch.mockResolvedValueOnce(json(409, { error: 'Prepare first', code: 'UPDATE_NOT_PREPARED' }));
    expect(await codeOf(startFlyUpdate({ operationId: 'op-1' }))).toBe('UPDATE_NOT_PREPARED');
  });
});

describe('how a rollback ended, from its guard (F26)', () => {
  const guard = { machineId: 'g-1', url: 'https://my-propr.fly.dev', key: 'k', expiresAt: '' };

  it('asks the guard Machine directly, with its key, and never the instance', async () => {
    const direct = vi.fn().mockResolvedValue(json(200, { rollback: { phase: 'rolled_back', image: 'docker.io/propr/app:0.9.4' } }));
    vi.stubGlobal('fetch', direct);
    try {
      expect(await readGuardRollback(guard)).toEqual({ phase: 'rolled_back', image: 'docker.io/propr/app:0.9.4' });
      const [url, init] = direct.mock.lastCall as [string, RequestInit];
      expect(url).toBe('https://my-propr.fly.dev/api/updates/fly/guard/rollback/status');
      expect((init.headers as Record<string, string>)['fly-force-instance-id']).toBe('g-1');
      expect(JSON.parse(init.body as string)).toEqual({ key: 'k' });
      expect(api.fetch).not.toHaveBeenCalled();
      direct.mockResolvedValueOnce(json(502, { code: 'FLY_API_FAILED' }));
      expect(await readGuardRollback(guard)).toBeNull();
      direct.mockRejectedValueOnce(new TypeError('Failed to fetch'));
      expect(await readGuardRollback(guard)).toBeNull();
      direct.mockResolvedValueOnce(json(200, { rollback: null }));
      expect(await readGuardRollback(guard)).toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

