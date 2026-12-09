import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';
import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest';
import { FLY_TOKEN_SCOPE_WARNING } from '@propr/shared';
import type { CurrentUser } from '../../api/proprTypes';
import AboutUpdatesSection, { UPDATE_HEALTH_TIMEOUT_MS } from './AboutUpdatesSection';
import * as api from '../../api/proprUpdateApi';
import { aboutSections } from './settingsDataSections';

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
    readGuardRollback: vi.fn(),
  };
});

const fly: api.ProprUpdateStatus['fly'] = {
  supported: true, reason: null, app: 'my-propr', machineId: 'm-123', imageRef: 'docker.io/propr/app:0.9.4', dashboardLaunch: true,
  token: { configured: false, sources: [] }, lastUpdate: null, rollbackImage: null, rollbackDatabase: null,
  pinNote: 'To keep this version on future dashboard deploys, redeploy from an up-to-date integry/propr `main`.',
};
const base: api.ProprUpdateStatus = {
  enabled: true, disabledReason: null, currentVersion: '0.9.4',
  latest: { version: '0.10.0', releaseNotesUrl: 'https://github.com/integry/propr/releases/tag/v0.10.0', publishedAt: null },
  updateAvailable: true, checkedAt: '2026-12-07T12:00:00.000Z', error: null, fly,
  runningWork: { running: [], unreadable: [], checkedAt: '2026-12-07T12:00:00.000Z' },
};
/** The idle detector saw an agent run: the restart would interrupt it. */
const busyWork: api.ProprUpdateStatus['runningWork'] = { running: [{ signal: 'agent_runs', detail: '1 active agent run' }], unreadable: [], checkedAt: '2026-12-07T12:00:00.000Z' };
const preparedRollback: api.FlyRollbackPrepared = {
  operationId: 'rb-1',
  plan: { fromImage: 'docker.io/propr/app:0.10.0', toImage: 'docker.io/propr/app:0.9.4', fromVersion: '0.10.0', toVersion: '0.9.4' },
  guard: null, expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(), pinNote: fly.pinNote,
};
const admin = { id: 'admin', username: 'admin', role: 'admin', permissions: ['instance.manage_settings', 'instance.manage_runtime'] } as CurrentUser;

const guard = { machineId: 'g-1', url: 'https://my-propr.fly.dev', key: 'one-time-key', expiresAt: new Date(Date.now() + 30 * 60_000).toISOString() };
const prepared: api.FlyUpdatePrepared = {
  operationId: 'op-1',
  plan: { fromImage: 'docker.io/propr/app:0.9.4', toImage: 'docker.io/propr/app:0.10.0', fromVersion: '0.9.4', toVersion: '0.10.0' },
  guard, expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(), pinNote: fly.pinNote,
};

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

describe('About & updates', () => {
  it('is listed for administrators only', () => {
    expect(aboutSections(admin).map(section => [section.id, section.category])).toEqual([['about-updates', 'about']]);
    expect(aboutSections({ ...admin, role: 'member' })).toEqual([]);
  });

  it('shows the current and latest version with release notes and the fly.toml pin note', async () => {
    render(<AboutUpdatesSection canUpdate />);
    expect(await screen.findByRole('button', { name: 'Update to v0.10.0' })).toBeInTheDocument();
    expect(screen.getByTestId('current-version')).toHaveTextContent('0.9.4');
    expect(screen.getByRole('link', { name: 'Release notes' })).toHaveAttribute('href', base.latest!.releaseNotesUrl);
    expect(screen.getAllByRole('status')[0]).toHaveTextContent('Update available · 0.10.0');
    expect(screen.getByText(/redeploy from an up-to-date integry\/propr main/)).toBeInTheDocument();
  });

  it('does not offer the update to an administrator who cannot manage the runtime', async () => {
    render(<AboutUpdatesSection canUpdate={false} />);
    expect(await screen.findByText(/An administrator who manages the runtime/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Update to/ })).toBeNull();
  });

  it('warns about running work from the idle status, then asks for a token, then waits for the instance to report the new version', async () => {
    vi.mocked(api.getProprUpdateStatus).mockResolvedValue({ ...base, runningWork: busyWork });
    vi.mocked(api.prepareFlyUpdate)
      .mockRejectedValueOnce(new api.ProprUpdateError('A Fly deploy token for app my-propr is needed.', 'TOKEN_REQUIRED', 428))
      .mockResolvedValue({ ...prepared, guard: null });
    vi.mocked(api.startFlyUpdate)
      .mockResolvedValueOnce({ update: { phase: 'restarting', fromImage: 'docker.io/propr/app:0.9.4', toImage: 'docker.io/propr/app:0.10.0', fromVersion: '0.9.4', toVersion: '0.10.0', startedAt: '2026-12-07T12:00:00.000Z' }, guard: null, pinNote: fly.pinNote });
    vi.mocked(api.saveFlyUpdateToken).mockResolvedValue({ ...base, fly: { ...fly, token: { configured: true, sources: ['volume'] } } });
    vi.mocked(api.readRunningVersion).mockResolvedValue('0.10.0');

    render(<AboutUpdatesSection canUpdate />);
    fireEvent.click(await screen.findByRole('button', { name: 'Update to v0.10.0' }));
    // A warning before anything is prepared: nothing is held back or waited for.
    expect(await screen.findByText('1 run in progress will be interrupted by the restart.')).toBeInTheDocument();
    expect(screen.getByText('1 active agent run')).toBeInTheDocument();
    expect(api.prepareFlyUpdate).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Update anyway' }));
    fireEvent.change(await screen.findByLabelText('Fly deploy token'), { target: { value: 'FlyV1 abc' } });
    // Before saving, the prompt says the token's scope is not verified: an organization token passes the Machine check too (F41).
    const scopeWarning = screen.getByTestId('fly-token-scope-warning');
    expect(scopeWarning).toHaveTextContent(FLY_TOKEN_SCOPE_WARNING);
    expect(scopeWarning).toHaveTextContent(/cannot verify which apps this token reaches/);
    expect(scopeWarning).toHaveTextContent(/access beyond this app/);
    expect(api.saveFlyUpdateToken).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Save token and update' }));
    expect(api.saveFlyUpdateToken).toHaveBeenCalledWith('FlyV1 abc');
    // The token resumes the confirmed update: no second warning.
    await waitFor(() => expect(api.startFlyUpdate).toHaveBeenLastCalledWith({ operationId: 'op-1' }));
    expect(api.prepareFlyUpdate).toHaveBeenCalledTimes(2);
    expect(api.prepareFlyUpdate).toHaveBeenLastCalledWith({ version: '0.10.0' });
    expect(api.cancelFlyUpdate).not.toHaveBeenCalled();
    expect(await screen.findByText(/Fly is restarting the Machine/)).toBeInTheDocument();
    expect(await screen.findByText(/Updated: the instance reports 0\.10\.0/, undefined, { timeout: 5000 })).toBeInTheDocument();
  });

  it('warns when what runs cannot be read; Cancel prepares nothing, and nothing running goes straight to the update', async () => {
    vi.mocked(api.getProprUpdateStatus).mockResolvedValue({ ...base, runningWork: null });
    render(<AboutUpdatesSection canUpdate />);
    fireEvent.click(await screen.findByRole('button', { name: 'Update to v0.10.0' }));
    expect(await screen.findByText(/What is running could not be read: anything running will be interrupted by the restart/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(api.prepareFlyUpdate).not.toHaveBeenCalled();
    expect(api.startFlyUpdate).not.toHaveBeenCalled();

    vi.mocked(api.getProprUpdateStatus).mockResolvedValue(base);
    vi.mocked(api.startFlyUpdate).mockReturnValue(new Promise(() => undefined));
    fireEvent.click(await screen.findByRole('button', { name: 'Update to v0.10.0' }));
    await waitFor(() => expect(api.startFlyUpdate).toHaveBeenCalledWith({ operationId: 'op-1' }));
    expect(screen.queryByRole('button', { name: 'Update anyway' })).toBeNull();
  });

  describe('when the new image never comes up', () => {
    const started = { update: { phase: 'restarting' as const, action: 'update' as const, fromImage: 'docker.io/propr/app:0.9.4', toImage: 'docker.io/propr/app:0.10.0', fromVersion: '0.9.4', toVersion: '0.10.0', startedAt: '2026-12-07T12:00:00.000Z' }, guard, pinNote: fly.pinNote };
    const rolling = { update: { phase: 'rolling_back' as const, action: 'rollback' as const, fromImage: 'docker.io/propr/app:0.10.0', toImage: 'docker.io/propr/app:0.9.4', fromVersion: '0.10.0', toVersion: '0.9.4', startedAt: '2026-12-07T12:06:00.000Z' }, pinNote: '' };

    async function updateUntilTimeout() {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      vi.mocked(api.startFlyUpdate).mockResolvedValue(started);
      // The instance never answers again: its own rollback endpoint is down with it.
      vi.mocked(api.readRunningVersion).mockResolvedValue(null);
      render(<AboutUpdatesSection canUpdate />);
      fireEvent.click(await screen.findByRole('button', { name: 'Update to v0.10.0' }));
      await waitFor(() => expect(api.startFlyUpdate).toHaveBeenCalled());
      await vi.advanceTimersByTimeAsync(UPDATE_HEALTH_TIMEOUT_MS + 6_000);
      expect(await screen.findByText(/did not report 0\.10\.0 within 10 minutes/)).toBeInTheDocument();
    }

    it('rolls back in one click through the guard Machine, not the unreachable instance', async () => {
      vi.mocked(api.rollbackThroughGuard).mockResolvedValue(rolling);
      await updateUntilTimeout();
      fireEvent.click(screen.getByRole('button', { name: 'Roll back to 0.9.4' }));
      await waitFor(() => expect(api.rollbackThroughGuard).toHaveBeenCalledWith(guard));
      expect(api.rollbackFlyUpdate).not.toHaveBeenCalled();
      expect(await screen.findByText(/Rolling back to 0\.9\.4/)).toBeInTheDocument();
    });

    it("uses the instance's own rollback when the guard reports the update came up after all", async () => {
      vi.mocked(api.rollbackThroughGuard).mockRejectedValue(new api.ProprUpdateError('The instance came up on 0.10.0: roll back from Settings instead.', 'UPDATE_RUNNING', 409));
      vi.mocked(api.rollbackFlyUpdate).mockResolvedValue(rolling);
      await updateUntilTimeout();
      fireEvent.click(screen.getByRole('button', { name: 'Roll back to 0.9.4' }));
      await waitFor(() => expect(api.rollbackFlyUpdate).toHaveBeenCalledWith({ operationId: 'rb-1' }));
      expect(await screen.findByText(/Rolling back to 0\.9\.4/)).toBeInTheDocument();
    });
  });

  it('offers a rollback to the recorded image', async () => {
    vi.mocked(api.getProprUpdateStatus).mockResolvedValue({
      ...base, currentVersion: '0.10.0', updateAvailable: false,
      fly: { ...fly, rollbackImage: 'docker.io/propr/app:0.9.4', lastUpdate: { phase: 'completed', fromImage: 'docker.io/propr/app:0.9.4', toImage: 'docker.io/propr/app:0.10.0', fromVersion: '0.9.4', toVersion: '0.10.0', startedAt: '2026-12-07T12:00:00.000Z' } },
    });
    vi.mocked(api.rollbackFlyUpdate).mockResolvedValue({ update: { phase: 'rolling_back', fromImage: 'docker.io/propr/app:0.10.0', toImage: 'docker.io/propr/app:0.9.4', fromVersion: '0.10.0', toVersion: '0.9.4', startedAt: '2026-12-07T12:10:00.000Z' }, pinNote: fly.pinNote });
    render(<AboutUpdatesSection canUpdate />);
    fireEvent.click(await screen.findByRole('button', { name: 'Roll back to 0.9.4' }));
    await waitFor(() => expect(api.rollbackFlyUpdate).toHaveBeenCalled());
    expect(await screen.findByText(/Rolling back to 0\.9\.4/)).toBeInTheDocument();
  });

  it('a rollback warns about running work, asks for a token, and resumes the rollback, never an update', async () => {
    vi.mocked(api.getProprUpdateStatus).mockResolvedValue({
      ...base, currentVersion: '0.10.0', updateAvailable: false, runningWork: busyWork,
      fly: { ...fly, rollbackImage: 'docker.io/propr/app:0.9.4', lastUpdate: { phase: 'completed', fromImage: 'docker.io/propr/app:0.9.4', toImage: 'docker.io/propr/app:0.10.0', fromVersion: '0.9.4', toVersion: '0.10.0', startedAt: '2026-12-07T12:00:00.000Z' } },
    });
    vi.mocked(api.rollbackFlyUpdate)
      .mockRejectedValueOnce(new api.ProprUpdateError('The Fly token does not cover app my-propr.', 'TOKEN_INSUFFICIENT', 403))
      .mockResolvedValueOnce({ update: { phase: 'rolling_back', action: 'rollback', fromImage: 'docker.io/propr/app:0.10.0', toImage: 'docker.io/propr/app:0.9.4', fromVersion: '0.10.0', toVersion: '0.9.4', startedAt: '2026-12-07T12:10:00.000Z' }, pinNote: fly.pinNote });
    vi.mocked(api.saveFlyUpdateToken).mockResolvedValue({ ...base, currentVersion: '0.10.0', updateAvailable: false, fly: { ...fly, rollbackImage: 'docker.io/propr/app:0.9.4', token: { configured: true, sources: ['volume'] } } });
    vi.mocked(api.readRunningVersion).mockResolvedValue(null);

    render(<AboutUpdatesSection canUpdate />);
    fireEvent.click(await screen.findByRole('button', { name: 'Roll back to 0.9.4' }));
    expect(await screen.findByText('1 active agent run')).toBeInTheDocument();
    expect(api.prepareFlyRollback).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Roll back anyway' }));
    await waitFor(() => expect(api.rollbackFlyUpdate).toHaveBeenLastCalledWith({ operationId: 'rb-1' }));

    fireEvent.change(await screen.findByLabelText('Fly deploy token'), { target: { value: 'FlyV1 abc' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save token and roll back' }));
    await waitFor(() => expect(api.rollbackFlyUpdate).toHaveBeenCalledTimes(2));
    expect(api.rollbackFlyUpdate).toHaveBeenLastCalledWith({ operationId: 'rb-1' });
    // Each prompt resumes the rollback already prepared (and its guard), not a new one.
    expect(api.prepareFlyRollback).toHaveBeenCalledTimes(1);
    expect(api.cancelFlyUpdate).not.toHaveBeenCalled();
    expect(api.startFlyUpdate).not.toHaveBeenCalled();
    expect(await screen.findByText(/Rolling back to 0\.9\.4/)).toBeInTheDocument();
  });

  it('does not offer a rollback the last record no longer owes', async () => {
    vi.mocked(api.getProprUpdateStatus).mockResolvedValue({
      ...base, updateAvailable: false,
      fly: { ...fly, rollbackImage: null, lastUpdate: { phase: 'rolled_back', action: 'rollback', fromImage: 'docker.io/propr/app:0.10.0', toImage: 'docker.io/propr/app:0.9.4', fromVersion: '0.10.0', toVersion: '0.9.4', startedAt: '2026-12-07T12:00:00.000Z' } },
    });
    render(<AboutUpdatesSection canUpdate />);
    expect(await screen.findByTestId('last-update')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Roll back/ })).toBeNull();
  });

  it('explains when the update check is off', async () => {
    vi.mocked(api.getProprUpdateStatus).mockResolvedValue({ ...base, enabled: false, disabledReason: 'PROPR_UPDATE_CHECK=off', latest: null, updateAvailable: false, checkedAt: null, fly: { ...fly, supported: false, reason: 'Not running on a Fly Machine.' } });
    render(<AboutUpdatesSection canUpdate />);
    expect(await screen.findByText(/The release check is off \(PROPR_UPDATE_CHECK=off\)/)).toBeInTheDocument();
    expect(screen.queryByTestId('fly-update')).toBeNull();
  });
});
