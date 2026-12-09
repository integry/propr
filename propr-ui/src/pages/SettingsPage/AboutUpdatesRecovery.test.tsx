import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';
import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest';
import AboutUpdatesSection, { UPDATE_HEALTH_TIMEOUT_MS } from './AboutUpdatesSection';
import * as api from '../../api/proprUpdateApi';

vi.mock('../../api/proprUpdateApi', async () => {
  const actual = await vi.importActual<typeof import('../../api/proprUpdateApi')>('../../api/proprUpdateApi');
  return {
    ProprUpdateError: actual.ProprUpdateError,
    NO_ANSWER: actual.NO_ANSWER,
    getProprUpdateStatus: vi.fn(),
    checkProprUpdateNow: vi.fn(),
    saveFlyUpdateToken: vi.fn(),
    prepareFlyUpdate: vi.fn(),
    startFlyUpdate: vi.fn(),
    cancelFlyUpdate: vi.fn(),
    prepareFlyRollback: vi.fn(),
    rollbackFlyUpdate: vi.fn(),
    rollbackThroughGuard: vi.fn(),
    readRunningVersion: vi.fn(),
    readRunningStatus: vi.fn(),
    readGuardRollback: vi.fn(),
  };
});

const fly: api.ProprUpdateStatus['fly'] = {
  supported: true, reason: null, app: 'my-propr', machineId: 'm-123', imageRef: 'docker.io/propr/app:0.9.4', dashboardLaunch: true,
  token: { configured: true, sources: ['volume'] }, lastUpdate: null, rollbackImage: null, rollbackDatabase: null,
  pinNote: 'To keep this version on future dashboard deploys, redeploy from an up-to-date integry/propr `main`.',
};
const base: api.ProprUpdateStatus = {
  enabled: true, disabledReason: null, currentVersion: '0.9.4',
  latest: { version: '0.10.0', releaseNotesUrl: 'https://github.com/integry/propr/releases/tag/v0.10.0', publishedAt: null },
  updateAvailable: true, checkedAt: '2026-12-07T12:00:00.000Z', error: null, fly,
  runningWork: { running: [], unreadable: [], checkedAt: '2026-12-07T12:00:00.000Z' },
};
const guard = { machineId: 'g-1', url: 'https://my-propr.fly.dev', key: 'one-time-key', expiresAt: new Date(Date.now() + 30 * 60_000).toISOString() };
const prepared: api.FlyUpdatePrepared = {
  operationId: 'op-1',
  plan: { fromImage: 'docker.io/propr/app:0.9.4', toImage: 'docker.io/propr/app:0.10.0', fromVersion: '0.9.4', toVersion: '0.10.0' },
  guard, expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(), pinNote: fly.pinNote,
};
const rolling = { update: { phase: 'rolling_back' as const, action: 'rollback' as const, fromImage: 'docker.io/propr/app:0.10.0', toImage: 'docker.io/propr/app:0.9.4', fromVersion: '0.10.0', toVersion: '0.9.4', startedAt: '2026-12-07T12:06:00.000Z' }, pinNote: '' };
const rollbackWatch = { machineId: 'g-watch', url: 'https://my-propr.fly.dev', key: 'watch-key', expiresAt: new Date(Date.now() + 30 * 60_000).toISOString() };
const preparedRollback: api.FlyRollbackPrepared = {
  operationId: 'rb-1',
  plan: { fromImage: 'docker.io/propr/app:0.10.0', toImage: 'docker.io/propr/app:0.9.4', fromVersion: '0.10.0', toVersion: '0.9.4' },
  guard: rollbackWatch, expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(), pinNote: fly.pinNote,
};
const noAnswer = () => new api.ProprUpdateError('The instance did not answer (Failed to fetch); it may be restarting.', api.NO_ANSWER, 0);
const WAIT_KEY = 'propr.flyUpdate.wait';

beforeEach(() => {
  vi.resetAllMocks();
  window.sessionStorage.clear();
  vi.mocked(api.getProprUpdateStatus).mockResolvedValue(base);
  vi.mocked(api.prepareFlyUpdate).mockResolvedValue(prepared);
  vi.mocked(api.prepareFlyRollback).mockResolvedValue(preparedRollback);
  vi.mocked(api.cancelFlyUpdate).mockResolvedValue(undefined);
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('an update whose start is never answered (Fly stops the instance as it switches)', () => {
  it('still waits for the new version and offers the guard rollback, with the key it received before the switch', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.mocked(api.startFlyUpdate).mockRejectedValue(noAnswer());
    vi.mocked(api.readRunningVersion).mockResolvedValue(null);
    vi.mocked(api.rollbackThroughGuard).mockResolvedValue(rolling);
    render(<AboutUpdatesSection canUpdate />);
    fireEvent.click(await screen.findByRole('button', { name: 'Update to v0.10.0' }));
    await waitFor(() => expect(api.startFlyUpdate).toHaveBeenCalledWith({ operationId: 'op-1' }));
    expect(await screen.findByText(/Updating to 0\.10\.0: Fly is restarting the Machine/)).toBeInTheDocument();
    expect(screen.queryByText(/did not answer/)).toBeNull();
    await vi.advanceTimersByTimeAsync(UPDATE_HEALTH_TIMEOUT_MS + 6_000);
    expect(await screen.findByText(/did not report 0\.10\.0 within 10 minutes/)).toBeInTheDocument();
    expect(api.readRunningVersion).toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Roll back to 0.9.4' }));
    await waitFor(() => expect(api.rollbackThroughGuard).toHaveBeenCalledWith(guard));
    expect(api.cancelFlyUpdate).not.toHaveBeenCalled();
  });

  it('keeps the guard across a reload of the page while the instance restarts', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.mocked(api.startFlyUpdate).mockRejectedValue(noAnswer());
    vi.mocked(api.readRunningVersion).mockResolvedValue(null);
    const first = render(<AboutUpdatesSection canUpdate />);
    fireEvent.click(await screen.findByRole('button', { name: 'Update to v0.10.0' }));
    await waitFor(() => expect(window.sessionStorage.getItem(WAIT_KEY)).not.toBeNull());
    first.unmount();

    render(<AboutUpdatesSection canUpdate />);
    expect(await screen.findByText(/Updating to 0\.10\.0: Fly is restarting the Machine/)).toBeInTheDocument();
    await vi.advanceTimersByTimeAsync(UPDATE_HEALTH_TIMEOUT_MS + 6_000);
    expect(await screen.findByRole('button', { name: 'Roll back to 0.9.4' })).toBeInTheDocument();
  });

  it('keeps the progress and the guard rollback after a reload while the instance cannot answer its status (F22)', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.mocked(api.startFlyUpdate).mockRejectedValue(noAnswer());
    vi.mocked(api.readRunningVersion).mockResolvedValue(null);
    vi.mocked(api.rollbackThroughGuard).mockResolvedValue(rolling);
    const first = render(<AboutUpdatesSection canUpdate />);
    fireEvent.click(await screen.findByRole('button', { name: 'Update to v0.10.0' }));
    await waitFor(() => expect(window.sessionStorage.getItem(WAIT_KEY)).not.toBeNull());
    first.unmount();

    // The new image never came up: every status request fails after the reload.
    vi.mocked(api.getProprUpdateStatus).mockRejectedValue(new api.ProprUpdateError('The instance did not answer (Failed to fetch); it may be restarting.', api.NO_ANSWER, 0));
    render(<AboutUpdatesSection canUpdate />);
    expect(await screen.findByText(/Updating to 0\.10\.0: Fly is restarting the Machine/)).toBeInTheDocument();
    await vi.advanceTimersByTimeAsync(UPDATE_HEALTH_TIMEOUT_MS + 6_000);
    expect(await screen.findByText(/did not report 0\.10\.0 within 10 minutes/)).toBeInTheDocument();
    expect(screen.getByText(/fly logs --app my-propr/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Roll back to 0.9.4' }));
    await waitFor(() => expect(api.rollbackThroughGuard).toHaveBeenCalledWith(guard));
    expect(await screen.findByText(/Rolling back to 0\.9\.4: Fly is restarting the Machine/)).toBeInTheDocument();
  });

  it('a reload after the guard rolled the update back by itself: the record ends the wait, with no stale rollback offer (G3)', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    // The tab that started the update keeps its wait (as stored before the rollback).
    window.sessionStorage.setItem(WAIT_KEY, JSON.stringify({
      target: '0.10.0', deadline: Date.now() + 2 * 60_000, startedAt: Date.now() - 8 * 60_000, recovery: { guard, fromVersion: '0.9.4' }, app: 'my-propr',
    }));
    const lastUpdate: api.FlyUpdateRecord = {
      phase: 'failed', action: 'update', fromImage: 'docker.io/propr/app:0.9.4', toImage: 'docker.io/propr/app:0.10.0', fromVersion: '0.9.4', toVersion: '0.10.0',
      startedAt: new Date(Date.now() - 8 * 60_000).toISOString(), finishedAt: new Date().toISOString(), rolledBackAt: new Date().toISOString(),
      automaticRollback: { reason: 'the new version crashed 3 times on boot', at: new Date().toISOString() },
      message: 'Automatically rolled back from 0.10.0 to 0.9.4 because the new version crashed 3 times on boot.',
    };
    vi.mocked(api.getProprUpdateStatus).mockResolvedValue({ ...base, fly: { ...fly, lastUpdate } });
    vi.mocked(api.readRunningVersion).mockResolvedValue('0.9.4');
    vi.mocked(api.readRunningStatus).mockResolvedValue({ currentVersion: '0.9.4', lastUpdate });
    render(<AboutUpdatesSection canUpdate />);
    await vi.advanceTimersByTimeAsync(4_000);
    expect(await screen.findByTestId('update-ended')).toHaveTextContent('Automatically rolled back from 0.10.0 to 0.9.4 because the new version crashed 3 times on boot.');
    expect(window.sessionStorage.getItem(WAIT_KEY)).toBeNull();
    await vi.advanceTimersByTimeAsync(3 * 60_000);
    expect(screen.queryByText(/did not report 0\.10\.0/)).toBeNull();
    expect(screen.queryByText(/Updating to 0\.10\.0/)).toBeNull();
    // Settings labels the record as rolled back, not failed.
    expect(screen.getByTestId('last-update')).toHaveTextContent('(rolled back automatically');
  });

  it('forgets the wait once the instance reports the new version', async () => {
    vi.mocked(api.startFlyUpdate).mockRejectedValue(noAnswer());
    vi.mocked(api.readRunningVersion).mockResolvedValue('0.10.0');
    render(<AboutUpdatesSection canUpdate />);
    fireEvent.click(await screen.findByRole('button', { name: 'Update to v0.10.0' }));
    expect(await screen.findByText(/Updated: the instance reports 0\.10\.0/, undefined, { timeout: 5000 })).toBeInTheDocument();
    expect(window.sessionStorage.getItem(WAIT_KEY)).toBeNull();
  });

  it('a start the instance refused is not waited for, and its guard is dropped', async () => {
    vi.mocked(api.startFlyUpdate).mockRejectedValue(new api.ProprUpdateError('Machine m-123 now runs docker.io/propr/app:0.10.0; nothing was changed. Start the update again.', 'MACHINE_CHANGED', 409));
    render(<AboutUpdatesSection canUpdate />);
    fireEvent.click(await screen.findByRole('button', { name: 'Update to v0.10.0' }));
    expect(await screen.findByText(/nothing was changed\. Start the update again/)).toBeInTheDocument();
    expect(api.cancelFlyUpdate).toHaveBeenCalledWith('op-1');
    expect(api.readRunningVersion).not.toHaveBeenCalled();
    expect(window.sessionStorage.getItem(WAIT_KEY)).toBeNull();
    expect(screen.getByRole('button', { name: 'Update to v0.10.0' })).toBeInTheDocument();
  });

  it('closing the running-work warning prepares nothing: no guard is started', async () => {
    vi.mocked(api.getProprUpdateStatus).mockResolvedValue({ ...base, runningWork: { running: [{ signal: 'agent_runs', detail: '1 active agent run' }], unreadable: [], checkedAt: '2026-12-07T12:00:00.000Z' } });
    render(<AboutUpdatesSection canUpdate />);
    fireEvent.click(await screen.findByRole('button', { name: 'Update to v0.10.0' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Cancel' }));
    expect(api.prepareFlyUpdate).not.toHaveBeenCalled();
    expect(api.startFlyUpdate).not.toHaveBeenCalled();
    expect(api.cancelFlyUpdate).not.toHaveBeenCalled();
    expect(window.sessionStorage.getItem(WAIT_KEY)).toBeNull();
  });

  it('a rollback whose answer never arrives waits for the version it rolls back to', async () => {
    vi.mocked(api.getProprUpdateStatus).mockResolvedValue({ ...base, currentVersion: '0.10.0', updateAvailable: false, fly: { ...fly, rollbackImage: 'docker.io/propr/app:0.9.4', rollbackDatabase: { kind: 'compatible' } } });
    vi.mocked(api.rollbackFlyUpdate).mockRejectedValue(noAnswer());
    vi.mocked(api.readRunningVersion).mockResolvedValue(null);
    render(<AboutUpdatesSection canUpdate />);
    fireEvent.click(await screen.findByRole('button', { name: 'Roll back to 0.9.4' }));
    expect(await screen.findByText(/Rolling back to 0\.9\.4: Fly is restarting the Machine/)).toBeInTheDocument();
  });

  it('a rollback to a release without the update endpoints is confirmed by the guard kept before the switch, though its answer never arrives (F27)', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.mocked(api.getProprUpdateStatus).mockResolvedValue({ ...base, currentVersion: '0.10.0', updateAvailable: false, fly: { ...fly, rollbackImage: 'docker.io/propr/app:0.9.4', rollbackDatabase: { kind: 'compatible' } } });
    // Fly accepts the restore-only boot and stops the instance before it answers.
    vi.mocked(api.rollbackFlyUpdate).mockRejectedValue(noAnswer());
    // 0.9.4 has no GET /api/admin/updates: the version is never read.
    vi.mocked(api.readRunningVersion).mockResolvedValue(null);
    vi.mocked(api.readGuardRollback)
      .mockResolvedValueOnce({ phase: 'rolling_back', image: 'docker.io/propr/app:0.10.0' })
      .mockResolvedValue({ phase: 'rolled_back', image: 'docker.io/propr/app:0.9.4' });
    render(<AboutUpdatesSection canUpdate />);
    fireEvent.click(await screen.findByRole('button', { name: 'Roll back to 0.9.4' }));
    await waitFor(() => expect(api.rollbackFlyUpdate).toHaveBeenCalledWith({ operationId: 'rb-1' }));
    expect(api.prepareFlyRollback).toHaveBeenCalledBefore(vi.mocked(api.rollbackFlyUpdate));
    await vi.advanceTimersByTimeAsync(7_000);
    expect(await screen.findByText(/Rolled back: the Machine runs 0\.9\.4 and answers/)).toBeInTheDocument();
    expect(api.readGuardRollback).toHaveBeenCalledWith(rollbackWatch);
    expect(api.cancelFlyUpdate).not.toHaveBeenCalled();
    expect(screen.queryByText(/within 10 minutes/)).toBeNull();
  });

  it('a rollback refused before the switch drops its prepared guard', async () => {
    vi.mocked(api.getProprUpdateStatus).mockResolvedValue({ ...base, currentVersion: '0.10.0', updateAvailable: false, fly: { ...fly, rollbackImage: 'docker.io/propr/app:0.9.4', rollbackDatabase: { kind: 'compatible' } } });
    vi.mocked(api.rollbackFlyUpdate).mockRejectedValue(new api.ProprUpdateError('Another update or rollback is restarting the instance.', 'RESTART_IN_PROGRESS', 409));
    render(<AboutUpdatesSection canUpdate />);
    fireEvent.click(await screen.findByRole('button', { name: 'Roll back to 0.9.4' }));
    expect(await screen.findByText(/Another update or rollback is restarting/)).toBeInTheDocument();
    expect(api.cancelFlyUpdate).toHaveBeenCalledWith('rb-1');
  });
});

describe('a rollback onto a database the update migrated', () => {
  const migrated = (database: api.FlyRollbackDatabase): api.ProprUpdateStatus => ({
    ...base, currentVersion: '0.10.0', updateAvailable: false,
    fly: { ...fly, rollbackImage: 'docker.io/propr/app:0.9.4', rollbackDatabase: database },
  });

  it('says the copy from before the update is restored, and asks to confirm before discarding later changes', async () => {
    vi.mocked(api.getProprUpdateStatus).mockResolvedValue(migrated({ kind: 'restore', snapshotTakenAt: '2026-12-07T12:00:00.000Z', migrations: ['20261207020000_b.js'] }));
    vi.mocked(api.prepareFlyRollback)
      .mockRejectedValueOnce(new api.ProprUpdateError('0.10.0 applied 1 database migration that 0.9.4 does not have. Confirm to roll back and restore it.', 'DATABASE_RESTORE_REQUIRED', 409))
      .mockResolvedValueOnce(preparedRollback);
    vi.mocked(api.rollbackFlyUpdate).mockResolvedValue(rolling);
    vi.mocked(api.readRunningVersion).mockResolvedValue(null);
    render(<AboutUpdatesSection canUpdate />);
    expect(await screen.findByTestId('rollback-database')).toHaveTextContent(/0\.10\.0 migrated the database \(1 migration 0\.9\.4 does not have\): rolling back restores the copy taken/);
    fireEvent.click(screen.getByRole('button', { name: 'Roll back to 0.9.4' }));
    await waitFor(() => expect(api.prepareFlyRollback).toHaveBeenCalledWith({}));
    fireEvent.click(await screen.findByRole('button', { name: 'Roll back and restore the database' }));
    await waitFor(() => expect(api.rollbackFlyUpdate).toHaveBeenLastCalledWith({ operationId: 'rb-1', restoreDatabase: true }));
    expect(api.prepareFlyRollback).toHaveBeenLastCalledWith({ restoreDatabase: true });
    expect(await screen.findByText(/Rolling back to 0\.9\.4/)).toBeInTheDocument();
  });

  it('does not offer a rollback the previous version could not start after', async () => {
    vi.mocked(api.getProprUpdateStatus).mockResolvedValue(migrated({ kind: 'unavailable', migrations: ['20261207020000_b.js'] }));
    render(<AboutUpdatesSection canUpdate />);
    expect(await screen.findByTestId('rollback-database')).toHaveTextContent(/Rolling back to 0\.9\.4 is not offered: .*copy taken before the update is missing/);
    expect(screen.queryByRole('button', { name: /Roll back/ })).toBeNull();
  });

  it('does not offer a rollback when what the running version applied is unknown (F21)', async () => {
    vi.mocked(api.getProprUpdateStatus).mockResolvedValue(migrated({ kind: 'unknown', reason: 'no readable record of the migrations 0.10.0 found when it started is on the volume' }));
    render(<AboutUpdatesSection canUpdate />);
    expect(await screen.findByTestId('rollback-database')).toHaveTextContent(/Rolling back to 0\.9\.4 is not offered: whether 0\.9\.4 can start on the database is unknown \(no readable record/);
    expect(screen.queryByRole('button', { name: /Roll back/ })).toBeNull();
  });
});

describe('a rollback to a release older than the update endpoints and the version in /health (F26)', () => {
  const watchGuard = { machineId: 'g-watch', url: 'https://my-propr.fly.dev', key: 'watch-key', expiresAt: new Date(Date.now() + 30 * 60_000).toISOString() };
  const fromSettings = () => {
    vi.mocked(api.getProprUpdateStatus).mockResolvedValue({ ...base, currentVersion: '0.10.0', updateAvailable: false, fly: { ...fly, rollbackImage: 'docker.io/propr/app:0.9.4', rollbackDatabase: { kind: 'compatible' } } });
    vi.mocked(api.rollbackFlyUpdate).mockResolvedValue({ ...rolling, guard: watchGuard });
    // 0.9.4 has no GET /api/admin/updates: the version is never read.
    vi.mocked(api.readRunningVersion).mockResolvedValue(null);
  };

  it('is confirmed by the guard watching it, from the Machine and /health, not by the version', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    fromSettings();
    vi.mocked(api.readGuardRollback)
      .mockResolvedValueOnce({ phase: 'rolling_back', image: 'docker.io/propr/app:0.10.0' })
      .mockResolvedValue({ phase: 'rolled_back', image: 'docker.io/propr/app:0.9.4' });
    render(<AboutUpdatesSection canUpdate />);
    fireEvent.click(await screen.findByRole('button', { name: 'Roll back to 0.9.4' }));
    expect(await screen.findByText(/Rolling back to 0\.9\.4: Fly is restarting the Machine/)).toBeInTheDocument();
    await vi.advanceTimersByTimeAsync(7_000);
    expect(await screen.findByText(/Rolled back: the Machine runs 0\.9\.4 and answers/)).toBeInTheDocument();
    expect(api.readGuardRollback).toHaveBeenCalledWith(watchGuard);
    expect(screen.queryByText(/within 10 minutes/)).toBeNull();
  });

  it('shows a rollback the restore-only boot refused as refused, not as a timeout', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    fromSettings();
    vi.mocked(api.readGuardRollback).mockResolvedValue({ phase: 'failed', image: 'docker.io/propr/app:0.10.0', message: 'The rollback to docker.io/propr/app:0.9.4 was not made: the restore-only boot could not make the database fit it.' });
    render(<AboutUpdatesSection canUpdate />);
    fireEvent.click(await screen.findByRole('button', { name: 'Roll back to 0.9.4' }));
    await vi.advanceTimersByTimeAsync(4_000);
    expect(await screen.findByRole('alert')).toHaveTextContent(/rollback to docker\.io\/propr\/app:0\.9\.4 was not made/);
  });

  it('a rollback the update guard ran is confirmed by that guard', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.mocked(api.startFlyUpdate).mockRejectedValue(noAnswer());
    vi.mocked(api.readRunningVersion).mockResolvedValue(null);
    vi.mocked(api.rollbackThroughGuard).mockResolvedValue(rolling);
    render(<AboutUpdatesSection canUpdate />);
    fireEvent.click(await screen.findByRole('button', { name: 'Update to v0.10.0' }));
    await vi.advanceTimersByTimeAsync(UPDATE_HEALTH_TIMEOUT_MS + 6_000);
    vi.mocked(api.readGuardRollback).mockResolvedValue({ phase: 'rolled_back', image: 'docker.io/propr/app:0.9.4' });
    fireEvent.click(await screen.findByRole('button', { name: 'Roll back to 0.9.4' }));
    await vi.advanceTimersByTimeAsync(4_000);
    expect(await screen.findByText(/Rolled back: the Machine runs 0\.9\.4 and answers/)).toBeInTheDocument();
    expect(api.readGuardRollback).toHaveBeenCalledWith(guard);
  });
});

describe('a rollback whose restart request is answered only after it ended and its guard left (F29)', () => {
  const rolledBackThenGone = () => vi.mocked(api.readGuardRollback)
    .mockResolvedValueOnce({ phase: 'rolling_back', image: 'docker.io/propr/app:0.10.0' })
    .mockResolvedValueOnce({ phase: 'rolled_back', image: 'docker.io/propr/app:0.9.4' })
    // The guard exits a minute after the rollback ended: nothing answers for it any more.
    .mockResolvedValue(null);
  const after = <T,>(ms: number, settle: () => Promise<T>) => new Promise<T>((resolve, reject) => { setTimeout(() => { settle().then(resolve, reject); }, ms); });

  it('from Settings: the guard is watched while the start request is outstanding, so the rollback is confirmed after its 4-minute timeout', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.mocked(api.getProprUpdateStatus).mockResolvedValue({ ...base, currentVersion: '0.10.0', updateAvailable: false, fly: { ...fly, rollbackImage: 'docker.io/propr/app:0.9.4', rollbackDatabase: { kind: 'compatible' } } });
    vi.mocked(api.rollbackFlyUpdate).mockImplementation(() => after(4 * 60_000, () => Promise.reject(noAnswer())));
    // 0.9.4 has no GET /api/admin/updates.
    vi.mocked(api.readRunningVersion).mockResolvedValue(null);
    rolledBackThenGone();
    render(<AboutUpdatesSection canUpdate />);
    fireEvent.click(await screen.findByRole('button', { name: 'Roll back to 0.9.4' }));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(api.readGuardRollback).toHaveBeenCalledWith(rollbackWatch);
    await vi.advanceTimersByTimeAsync(4 * 60_000);
    expect(await screen.findByText(/Rolled back: the Machine runs 0\.9\.4 and answers/)).toBeInTheDocument();
    expect(screen.queryByText(/within 10 minutes/)).toBeNull();
  });

  it('from Settings: a start the instance refused stops watching its guard', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.mocked(api.getProprUpdateStatus).mockResolvedValue({ ...base, currentVersion: '0.10.0', updateAvailable: false, fly: { ...fly, rollbackImage: 'docker.io/propr/app:0.9.4', rollbackDatabase: { kind: 'compatible' } } });
    vi.mocked(api.rollbackFlyUpdate).mockImplementation(() => after(5_000, () => Promise.reject(new api.ProprUpdateError('0.10.0 applied 1 database migration that 0.9.4 does not have. Confirm to roll back and restore it.', 'DATABASE_RESTORE_REQUIRED', 409))));
    vi.mocked(api.readGuardRollback).mockResolvedValue({ phase: 'rolling_back', image: 'docker.io/propr/app:0.10.0' });
    render(<AboutUpdatesSection canUpdate />);
    fireEvent.click(await screen.findByRole('button', { name: 'Roll back to 0.9.4' }));
    await vi.advanceTimersByTimeAsync(6_000);
    expect(api.readGuardRollback).toHaveBeenCalledWith(rollbackWatch);
    expect(await screen.findByRole('button', { name: 'Roll back and restore the database' })).toBeInTheDocument();
    const calls = vi.mocked(api.readGuardRollback).mock.calls.length;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(vi.mocked(api.readGuardRollback).mock.calls.length).toBe(calls);
  });

  for (const answer of ['late', 'lost'] as const) {
    it(`through the update guard, its answer ${answer}: the rollback the guard ran is confirmed`, async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      vi.mocked(api.startFlyUpdate).mockRejectedValue(noAnswer());
      vi.mocked(api.readRunningVersion).mockResolvedValue(null);
      render(<AboutUpdatesSection canUpdate />);
      fireEvent.click(await screen.findByRole('button', { name: 'Update to v0.10.0' }));
      await vi.advanceTimersByTimeAsync(UPDATE_HEALTH_TIMEOUT_MS + 6_000);
      vi.mocked(api.rollbackThroughGuard).mockImplementation(() => after(2 * 60_000, () => (answer === 'late'
        ? Promise.resolve(rolling)
        : Promise.reject(new api.ProprUpdateError('The rollback guard at https://my-propr.fly.dev could not be reached: timed out', 'GUARD_UNREACHABLE', 0)))));
      rolledBackThenGone();
      fireEvent.click(await screen.findByRole('button', { name: 'Roll back to 0.9.4' }));
      await vi.advanceTimersByTimeAsync(2 * 60_000 + 5_000);
      expect(await screen.findByText(/Rolled back: the Machine runs 0\.9\.4 and answers/)).toBeInTheDocument();
      expect(api.readGuardRollback).toHaveBeenCalledWith(guard);
    });
  }

  it('through the update guard: an unreachable guard that reports no rollback of its own is still an error', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.mocked(api.startFlyUpdate).mockRejectedValue(noAnswer());
    vi.mocked(api.readRunningVersion).mockResolvedValue(null);
    render(<AboutUpdatesSection canUpdate />);
    fireEvent.click(await screen.findByRole('button', { name: 'Update to v0.10.0' }));
    await vi.advanceTimersByTimeAsync(UPDATE_HEALTH_TIMEOUT_MS + 6_000);
    vi.mocked(api.rollbackThroughGuard).mockRejectedValue(new api.ProprUpdateError('The rollback guard at https://my-propr.fly.dev could not be reached: Failed to fetch', 'GUARD_UNREACHABLE', 0));
    vi.mocked(api.readGuardRollback).mockResolvedValue(null);
    fireEvent.click(await screen.findByRole('button', { name: 'Roll back to 0.9.4' }));
    expect(await screen.findByText(/could not be reached: Failed to fetch/)).toBeInTheDocument();
    expect(screen.queryByText(/Rolling back to 0\.9\.4/)).toBeNull();
  });
});
