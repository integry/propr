import { afterEach, describe, expect, it, vi } from 'vitest';

const apiFetch = vi.hoisted(() => vi.fn());
vi.mock('./apiClient', () => ({
  API_BASE_URL: 'https://example.test',
  apiFetch,
  handleApiResponse: async (response: Response) => {
    if (!response.ok) throw new Error(((await response.clone().json()) as { error: string }).error);
    return response;
  },
}));
import {
  addRemoteRunner, applyRunnerUpdate, getRunnersStatus, isRunnerUpdatePayload, setRunnerEnabled, setRunnerLimit, setRunnerRate,
  type RunnerUpdatePayload,
} from './runnersApi';
import { dockerRunner, macRunner, statusFixture } from '../pages/SettingsPage/runners/runnersFixtures.testUtils';

const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const update = (overrides: Partial<RunnerUpdatePayload>): RunnerUpdatePayload => ({
  eventType: 'runner:update', runnerId: 'mac-studio', change: 'counts', occurredAt: '2026-12-13T17:06:00.000Z', ...overrides,
});

afterEach(() => apiFetch.mockReset());

describe('runner:update', () => {
  it('validates the payload shape', () => {
    expect(isRunnerUpdatePayload(update({}))).toBe(true);
    expect(isRunnerUpdatePayload({ ...update({}), change: 'exploded' })).toBe(false);
    expect(isRunnerUpdatePayload({ ...update({}), runnerId: '' })).toBe(false);
    expect(isRunnerUpdatePayload(null)).toBe(false);
  });

  it('patches counts and load in place and leaves other runners untouched', () => {
    const runners = [macRunner, dockerRunner];
    const counted = applyRunnerUpdate(runners, update({ running: 0, waiting: 4 }))!;
    expect(counted[0]).toMatchObject({ running: 0, waiting: 4, limits: macRunner.limits });
    expect(counted[1]).toBe(dockerRunner);
    const load = { cpuCores: 0.5, cpuTotal: 12, memoryBytes: 1024, memoryTotalBytes: 2048, sampledAt: '2026-12-13T17:06:00.000Z' };
    expect(applyRunnerUpdate(runners, update({ change: 'load', load }))![0].load).toEqual(load);
  });

  it('re-reads a changed positive revoked slot count instead of retaining the wrong oldest age', () => {
    const revoked = { ...macRunner, connection: 'revoked' as const, running: 2, oldestHeldSince: '2026-12-13T16:00:00Z' };
    expect(applyRunnerUpdate([revoked], update({ running: 1 }))).toBeNull();
    expect(applyRunnerUpdate([revoked], update({ running: 3 }))).toBeNull();
    expect(applyRunnerUpdate([revoked], update({ waiting: 1 }))![0]).toMatchObject({ running: 2, oldestHeldSince: revoked.oldestHeldSince });
    expect(applyRunnerUpdate([revoked], update({ running: 0 }))![0].running).toBe(0);
  });

  it('fans load out by enrolled id only but keeps admission counts on the listed definition', () => {
    const runners = [
      { ...macRunner, id: 'gpu' }, { ...macRunner, id: 'gpu-alt' },
      { ...macRunner, enrolment: { ...macRunner.enrolment!, runnerId: 'other' } },
    ];
    const load = { ...macRunner.load!, cpuCores: 7 };
    const patched = applyRunnerUpdate(runners, update({ change: 'load', load }))!;
    expect(patched[0].load).toEqual(load);
    expect(patched[1].load).toEqual(load);
    expect(patched[2]).toBe(runners[2]);
    expect(applyRunnerUpdate(runners, update({ change: 'load', runnerId: 'gpu', load }))).toBeNull();
    const counts = applyRunnerUpdate(runners, update({ running: 6 }))!;
    expect(counts[0]).toBe(runners[0]);
    expect(counts[1]).toBe(runners[1]);
    expect(counts[2].running).toBe(6);
  });

  it('asks for a re-read on any other change, or for a runner not on screen', () => {
    expect(applyRunnerUpdate([macRunner], update({ change: 'limit_changed' }))).toBeNull();
    expect(applyRunnerUpdate([macRunner], update({ change: 'machine_ready' }))).toBeNull();
    expect(applyRunnerUpdate([macRunner], update({ runnerId: 'new-runner', running: 1 }))).toBeNull();
  });
});

describe('runners API', () => {
  it('reads the status and defaults a missing provider type list', async () => {
    apiFetch.mockResolvedValueOnce(reply(200, { ...statusFixture, providerTypes: undefined }));
    const status = await getRunnersStatus();
    expect(apiFetch.mock.calls[0][0]).toBe('https://example.test/api/admin/runners/status');
    expect(status.runners.map(runner => runner.id)).toEqual(['mac-studio', 'gpu-pool', 'docker']);
    expect(status.providerTypes).toEqual([]);
  });

  it('sends each action to its route with a JSON body', async () => {
    apiFetch.mockImplementation(async () => reply(200, { runner: macRunner, join: { token: 't' } }));
    await addRemoteRunner({ name: 'Mac Studio', labels: ['macos'] });
    await setRunnerLimit('mac studio', null);
    await setRunnerRate('mac-studio', { perHourUsd: 0.2 });
    await setRunnerEnabled('mac-studio', false);
    expect(apiFetch.mock.calls.map(([url, init]) => [url, init.method, init.body])).toEqual([
      ['https://example.test/api/admin/runners/remote', 'POST', JSON.stringify({ name: 'Mac Studio', labels: ['macos'] })],
      ['https://example.test/api/admin/runners/mac%20studio/limit', 'PUT', JSON.stringify({ limit: null })],
      ['https://example.test/api/admin/runners/mac-studio/rate', 'PUT', JSON.stringify({ rate: { perHourUsd: 0.2 } })],
      ['https://example.test/api/admin/runners/mac-studio/disable', 'POST', undefined],
    ]);
  });

  it('surfaces the API refusal', async () => {
    apiFetch.mockResolvedValueOnce(reply(409, { error: 'Built-in runner docker is configured from the environment', code: 'RUNNER_BUILT_IN' }));
    await expect(setRunnerLimit('docker', 2)).rejects.toThrow(/configured from the environment/);
  });
});
