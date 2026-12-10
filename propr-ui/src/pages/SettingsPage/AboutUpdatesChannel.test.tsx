import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';
import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest';
import AboutUpdatesSection from './AboutUpdatesSection';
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
    readGuardRollback: vi.fn(),
  };
});

const OLD = 'a'.repeat(40);
const NEW = 'b'.repeat(40);
const fly: api.ProprUpdateStatus['fly'] = {
  supported: true, reason: null, app: 'my-propr', machineId: 'm-123', imageRef: 'docker.io/propr/app:0.9.4', dashboardLaunch: true,
  token: { configured: true, sources: ['fly_secret'] }, lastUpdate: null, rollbackImage: null, rollbackDatabase: null,
  pinNote: 'To keep this version on future dashboard deploys, redeploy from an up-to-date integry/propr `main`.',
};
const WARNING = 'Development builds are unreleased nightly builds of main.';
const dev: api.DevChannelStatus = {
  enabled: true,
  latest: { version: `dev-${NEW}`, sha: NEW, builtAt: '2026-12-09T05:42:00Z' },
  move: { target: `dev-${NEW}`, allowed: true, problem: null, aheadBy: 12, compareUrl: `https://github.com/integry/propr/compare/v0.9.4...${NEW}` },
  stableMove: null,
  warning: WARNING,
  checkedAt: '2026-12-09T06:00:00Z',
  error: null,
};
const base: api.ProprUpdateStatus = {
  enabled: true, disabledReason: null, currentVersion: '0.9.4',
  build: { channel: 'stable', packageVersion: '0.9.4', sha: null, builtAt: null, label: '0.9.4' },
  dev,
  latest: { version: '0.10.0', releaseNotesUrl: 'https://github.com/integry/propr/releases/tag/v0.10.0', publishedAt: null },
  updateAvailable: true, checkedAt: '2026-12-09T06:00:00Z', error: null, fly,
  runningWork: { running: [], unreadable: [], checkedAt: '2026-12-09T06:00:00Z' },
};
const prepared: api.FlyUpdatePrepared = {
  operationId: 'op-dev',
  plan: { fromImage: 'docker.io/propr/app:0.9.4', toImage: `docker.io/propr/app:dev-${NEW}@sha256:${'0a'.repeat(32)}`, fromVersion: '0.9.4', toVersion: `dev-${NEW}` },
  guard: null, expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(), pinNote: fly.pinNote,
};

beforeEach(() => {
  vi.resetAllMocks();
  window.localStorage.clear();
  window.sessionStorage.clear();
  vi.mocked(api.getProprUpdateStatus).mockResolvedValue(base);
  vi.mocked(api.prepareFlyUpdate).mockResolvedValue(prepared);
  vi.mocked(api.cancelFlyUpdate).mockResolvedValue(undefined);
});
afterEach(() => cleanup());

describe('About & updates: update channel', () => {
  it('defaults to Stable, and Development shows the latest nightly build, its commits ahead and a compare link', async () => {
    render(<AboutUpdatesSection canUpdate />);
    const stable = await screen.findByRole('radio', { name: /Stable/ });
    expect(stable).toBeChecked();
    expect(screen.getByRole('button', { name: 'Update to v0.10.0' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('radio', { name: /Development/ }));
    expect(screen.getByTestId('dev-latest')).toHaveTextContent('dev @ bbbbbbb (2026-12-09)');
    expect(screen.getByTestId('dev-ahead')).toHaveTextContent('12 commits ahead of the running build');
    expect(screen.getByRole('link', { name: 'Compare changes' })).toHaveAttribute('href', dev.move!.compareUrl);
    expect(screen.getByTestId('dev-build-warning')).toHaveTextContent(WARNING);
    expect(screen.getByText(/can't move back to an older stable release/)).toBeInTheDocument();
    // The stable update is not offered on the Development channel.
    expect(screen.queryByRole('button', { name: 'Update to v0.10.0' })).toBeNull();
    expect(window.localStorage.getItem('propr.updateChannel')).toBe('dev');
  });

  it('asks the administrator to confirm the unreleased build before preparing the update, then installs it by channel', async () => {
    vi.mocked(api.startFlyUpdate).mockResolvedValue({
      update: { phase: 'restarting', action: 'update', ...prepared.plan, startedAt: new Date().toISOString() }, guard: null, pinNote: fly.pinNote,
    });
    vi.mocked(api.readRunningVersion).mockResolvedValue(null);
    render(<AboutUpdatesSection canUpdate />);
    fireEvent.click(await screen.findByRole('radio', { name: /Development/ }));
    fireEvent.click(screen.getByTestId('dev-update'));
    const confirm = await screen.findByRole('button', { name: 'I understand: update to dev @ bbbbbbb' });
    // The warning is shown once, above; the confirmation only adds a short line.
    expect(screen.getAllByText(WARNING)).toHaveLength(1);
    expect(screen.getByText(/Install this unreleased development build\?/)).toBeInTheDocument();
    expect(api.prepareFlyUpdate).not.toHaveBeenCalled();
    fireEvent.click(confirm);
    await waitFor(() => expect(api.prepareFlyUpdate).toHaveBeenCalledWith({ version: `dev-${NEW}`, channel: 'dev', confirmDevelopment: true }));
    await waitFor(() => expect(api.startFlyUpdate).toHaveBeenCalledWith({ operationId: 'op-dev' }));
    expect(await screen.findByText(/Updating to dev @ bbbbbbb/)).toBeInTheDocument();
  });

  it('says it is checking, not that none exists, before the first read of the latest nightly build finishes', async () => {
    vi.mocked(api.getProprUpdateStatus).mockResolvedValue({ ...base, dev: { ...dev, latest: null, move: null, checkedAt: null, error: null } });
    render(<AboutUpdatesSection canUpdate />);
    fireEvent.click(await screen.findByRole('radio', { name: /Development/ }));
    expect(screen.getByTestId('dev-latest-missing')).toHaveTextContent('Checking for the latest nightly build…');
    expect(screen.queryByText(/No nightly build has been published yet/)).toBeNull();
    expect(screen.queryByTestId('dev-update')).toBeNull();
  });

  it('says no nightly build has been published once a finished check found none', async () => {
    vi.mocked(api.getProprUpdateStatus).mockResolvedValue({ ...base, dev: { ...dev, latest: null, move: null, error: null } });
    render(<AboutUpdatesSection canUpdate />);
    fireEvent.click(await screen.findByRole('radio', { name: /Development/ }));
    expect(screen.getByTestId('dev-latest-missing')).toHaveTextContent('No nightly build has been published yet.');
  });

  it('cancelling the confirmation installs nothing', async () => {
    render(<AboutUpdatesSection canUpdate />);
    fireEvent.click(await screen.findByRole('radio', { name: /Development/ }));
    fireEvent.click(screen.getByTestId('dev-update'));
    fireEvent.click(await screen.findByRole('button', { name: 'Cancel' }));
    expect(api.prepareFlyUpdate).not.toHaveBeenCalled();
    expect(screen.getByTestId('dev-update')).toBeInTheDocument();
  });

  it('on a dev build, shows it as dev @ sha (date) and explains why an older release is not offered', async () => {
    vi.mocked(api.getProprUpdateStatus).mockResolvedValue({
      ...base,
      currentVersion: `dev-${OLD}`,
      build: { channel: 'dev', packageVersion: '0.9.4', sha: OLD, builtAt: '2026-12-08T05:40:00Z', label: 'dev @ aaaaaaa (2026-12-08)' },
      updateAvailable: false,
      dev: {
        ...dev,
        move: { ...dev.move!, compareUrl: `https://github.com/integry/propr/compare/${OLD}...${NEW}` },
        stableMove: {
          target: '0.10.0', allowed: false, aheadBy: 0, compareUrl: `https://github.com/integry/propr/compare/${OLD}...v0.10.0`,
          problem: { code: 'dev_not_in_release', message: 'Release 0.10.0 does not include the running development build: the database may hold migrations 0.10.0 lacks. Wait for the next release.' },
        },
      },
    });
    render(<AboutUpdatesSection canUpdate />);
    expect(await screen.findByTestId('current-version')).toHaveTextContent('dev @ aaaaaaa (2026-12-08)');
    // The channel shown follows the running build.
    expect(screen.getByRole('radio', { name: /Development/ })).toBeChecked();
    fireEvent.click(screen.getByRole('radio', { name: /Stable/ }));
    expect(screen.getByTestId('channel-move-refused')).toHaveTextContent(/Wait for the next release/);
    expect(screen.queryByRole('button', { name: 'Update to v0.10.0' })).toBeNull();
  });

  it('never shows or offers a newer nightly build on the comparison read for an older one', async () => {
    const NEWER = 'c'.repeat(40);
    vi.mocked(api.getProprUpdateStatus).mockResolvedValue({
      ...base,
      // The status names build C, but the only comparison it holds was read for build B.
      dev: { ...dev, latest: { version: `dev-${NEWER}`, sha: NEWER, builtAt: '2026-12-10T05:42:00Z' }, error: 'GitHub compare returned HTTP 503' },
    });
    render(<AboutUpdatesSection canUpdate />);
    fireEvent.click(await screen.findByRole('radio', { name: /Development/ }));
    expect(screen.getByTestId('dev-latest')).toHaveTextContent('dev @ ccccccc (2026-12-10)');
    expect(screen.queryByTestId('dev-ahead')).toBeNull();
    expect(screen.queryByRole('link', { name: 'Compare changes' })).toBeNull();
    expect(screen.queryByTestId('dev-update')).toBeNull();
    expect(screen.getByText(/could not be read from GitHub: GitHub compare returned HTTP 503/)).toBeInTheDocument();
  });

  it('on a dev build, does not explain a refusal read for another release', async () => {
    vi.mocked(api.getProprUpdateStatus).mockResolvedValue({
      ...base,
      currentVersion: `dev-${OLD}`,
      build: { channel: 'dev', packageVersion: '0.9.4', sha: OLD, builtAt: '2026-12-08T05:40:00Z', label: 'dev @ aaaaaaa (2026-12-08)' },
      updateAvailable: false,
      dev: {
        ...dev,
        stableMove: {
          target: '0.9.5', allowed: false, aheadBy: 0, compareUrl: `https://github.com/integry/propr/compare/${OLD}...v0.9.5`,
          problem: { code: 'dev_not_in_release', message: 'Release 0.9.5 does not include the running development build.' },
        },
      },
    });
    render(<AboutUpdatesSection canUpdate />);
    fireEvent.click(await screen.findByRole('radio', { name: /Stable/ }));
    expect(screen.queryByTestId('channel-move-refused')).toBeNull();
  });

  it('does not offer a nightly build that is not ahead of the running build', async () => {
    vi.mocked(api.getProprUpdateStatus).mockResolvedValue({
      ...base,
      dev: { ...dev, move: { ...dev.move!, allowed: false, aheadBy: 0, problem: { code: 'not_descendant', message: 'dev @ bbbbbbb is not newer than the running 0.9.4 in git history.' } } },
    });
    render(<AboutUpdatesSection canUpdate />);
    fireEvent.click(await screen.findByRole('radio', { name: /Development/ }));
    expect(screen.getByTestId('channel-move-refused')).toHaveTextContent('not newer than the running 0.9.4');
    expect(screen.queryByTestId('dev-update')).toBeNull();
  });
});
