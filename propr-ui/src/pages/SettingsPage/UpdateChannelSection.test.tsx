import { render, screen, fireEvent, waitFor, cleanup, within } from '@testing-library/react';
import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest';
import { AuthProvider } from '../../contexts/AuthContext';
import type { CurrentUser } from '../../api/proprTypes';
import UpdateChannelSection from './UpdateChannelSection';
import * as api from '../../api/updateChannelApi';
import { updateChannelSections } from './settingsDataSections';

vi.mock('../../api/updateChannelApi', () => ({ getUpdateChannel: vi.fn(), applyUpdateChannel: vi.fn() }));

const RUNNING = 'a'.repeat(40);
const NEWER = 'b'.repeat(40);
const DIGEST = `sha256:${'d'.repeat(64)}`;
const admin = { id: 'admin', username: 'admin', role: 'admin', permissions: ['instance.manage_runtime'] } as CurrentUser;
const view = (user = admin) => <AuthProvider user={user}><UpdateChannelSection /></AuthProvider>;

const stableStatus: api.UpdateChannelStatus = {
  running: { channel: 'stable', version: '0.9.4', label: 'v0.9.4' },
  fly: { app: 'my-propr', machineId: 'm1', tokenConfigured: true },
  plan: { runningLabel: 'v0.9.4', channel: 'stable', targetLabel: 'v0.9.4', decision: { allowed: false, code: 'already-running', message: 'v0.9.4 is already running.', requiresConfirmation: false } },
};
const devStatus: api.UpdateChannelStatus = {
  ...stableStatus,
  plan: {
    runningLabel: 'v0.9.4', channel: 'dev', targetLabel: `dev @ ${NEWER.slice(0, 7)}`,
    decision: { allowed: true, code: 'ok', message: 'Move', requiresConfirmation: true },
    appImage: `docker.io/propr/app:dev-${NEWER}@${DIGEST}`,
    builtAt: '2026-12-07T02:10:00Z', aheadBy: 14, compareUrl: `https://github.com/integry/propr/compare/v0.9.4...${NEWER}`,
  },
};

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(api.getUpdateChannel).mockImplementation(async channel => channel === 'dev' ? devStatus : stableStatus);
});
afterEach(cleanup);

describe('Settings → Updates channel', () => {
  it('is listed under Maintenance for runtime administrators only', () => {
    expect(updateChannelSections(admin).map(section => [section.id, section.category])).toEqual([['updates', 'maintenance']]);
    expect(updateChannelSections({ ...admin, role: 'member', permissions: [] })).toEqual([]);
  });

  it('defaults to Stable and offers the latest nightly on Development with its date, ahead count and compare link', async () => {
    render(view());
    expect(await screen.findByTestId('update-channel-running')).toHaveTextContent('v0.9.4');
    expect(screen.getByRole('radio', { name: /Stable/ })).toBeChecked();
    fireEvent.click(screen.getByRole('radio', { name: /Development/ }));
    expect(await screen.findByTestId('update-channel-ahead')).toHaveTextContent('14 commits ahead of v0.9.4');
    expect(screen.getByRole('note')).toHaveTextContent(/unreleased/);
    expect(screen.getByRole('link', { name: /Compare changes/ })).toHaveAttribute('href', devStatus.plan!.compareUrl);
    expect(screen.getByText(`docker.io/propr/app:dev-${NEWER}@${DIGEST}`)).toBeInTheDocument();
  });

  it('requires the admin to acknowledge an unreleased build before updating', async () => {
    vi.mocked(api.applyUpdateChannel).mockResolvedValue({ image: devStatus.plan!.appImage!, agentImage: null, previousImage: 'docker.io/propr/app:0.9.4', message: 'Fly is restarting the Machine.' });
    render(view());
    await screen.findByTestId('update-channel-running');
    fireEvent.click(screen.getByRole('radio', { name: /Development/ }));
    fireEvent.click(await screen.findByRole('button', { name: `Update to dev @ ${NEWER.slice(0, 7)}` }));
    const dialog = await screen.findByRole('dialog');
    const confirm = within(dialog).getByRole('button', { name: 'Update and restart' });
    expect(confirm).toBeDisabled();
    fireEvent.click(within(dialog).getByRole('checkbox'));
    fireEvent.click(confirm);
    await waitFor(() => expect(api.applyUpdateChannel).toHaveBeenCalledWith({ channel: 'dev', confirm: true, token: undefined }));
    expect(await screen.findByText(/Rollback target/)).toHaveTextContent('docker.io/propr/app:0.9.4');
  });

  it('explains a refused dev → older stable move and offers to wait for the next release', async () => {
    const devRunning = { channel: 'dev' as const, version: '0.9.4', sha: RUNNING, label: 'dev @ aaaaaaa (2026-12-06)' };
    vi.mocked(api.getUpdateChannel).mockImplementation(async channel => channel === 'stable' ? {
      ...stableStatus, running: devRunning,
      plan: { runningLabel: devRunning.label, channel: 'stable', targetLabel: 'v0.9.4',
        decision: { allowed: false, code: 'release-lacks-dev-commit', message: 'v0.9.4 does not contain the running dev @ aaaaaaa. The database may hold migrations the release lacks. Stay on the Development channel and wait for the next release, which will contain this build.', requiresConfirmation: false, suggestWaitForRelease: true } },
    } : { ...devStatus, running: devRunning, plan: { ...devStatus.plan!, decision: { allowed: false, code: 'already-running', message: 'Already running.', requiresConfirmation: true } } });
    render(view());
    expect(await screen.findByTestId('update-channel-running')).toHaveTextContent('dev @ aaaaaaa (2026-12-06)');
    fireEvent.click(screen.getByRole('radio', { name: /Stable/ }));
    expect(await screen.findByTestId('update-channel-refusal')).toHaveTextContent(/migrations the release lacks/);
    expect(screen.getByTestId('update-channel-refusal')).toHaveTextContent(/wait for the next release/);
    expect(screen.queryByRole('button', { name: /Update to/ })).not.toBeInTheDocument();
  });
});
