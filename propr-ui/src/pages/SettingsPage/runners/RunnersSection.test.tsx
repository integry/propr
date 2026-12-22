import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CurrentUser } from '../../../api/proprTypes';
import { AuthProvider } from '../../../contexts/AuthContext';
import { SocketContext, type SocketContextValue } from '../../../contexts/SocketContext';
import { runnersSections } from '../settingsDataSections';
import RunnersSection from './RunnersSection';
import { gpuPool, macRunner, statusFixture } from './runnersFixtures.testUtils';

const apiFetch = vi.hoisted(() => vi.fn());
vi.mock('../../../api/apiClient', () => ({
  API_BASE_URL: '',
  apiFetch,
  handleApiResponse: async (response: Response) => {
    if (!response.ok) throw new Error(((await response.clone().json()) as { error: string }).error);
    return response;
  },
}));

const admin = { id: 'admin', username: 'admin', role: 'admin', permissions: ['instance.manage_settings', 'instance.manage_members'] } as CurrentUser;
const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

/** The shared socket as the section sees it: handlers by event, and what it emitted. */
function fakeSocket() {
  const handlers = new Map<string, Set<(payload?: unknown) => void>>();
  const emitted: string[] = [];
  const socket = {
    connected: true,
    on: (event: string, handler: (payload?: unknown) => void) => { (handlers.get(event) ?? handlers.set(event, new Set()).get(event)!).add(handler); return socket; },
    off: (event: string, handler: (payload?: unknown) => void) => { handlers.get(event)?.delete(handler); return socket; },
    emit: (event: string) => { emitted.push(event); return socket; },
  };
  return { socket, emitted, deliver: (event: string, payload: unknown) => handlers.get(event)?.forEach(handler => handler(payload)) };
}

function renderSection(user: CurrentUser = admin) {
  const live = fakeSocket();
  const view = render(
    <AuthProvider user={user}>
      <SocketContext.Provider value={{ socket: live.socket } as unknown as SocketContextValue}>
        <RunnersSection />
      </SocketContext.Provider>
    </AuthProvider>,
  );
  return { ...live, view };
}

const statusCalls = () => apiFetch.mock.calls.filter(([url]) => String(url).endsWith('/api/admin/runners/status')).length;
const row = (id: string) => screen.getAllByTestId('runner-row').find(element => element.dataset.runnerId === id)!;

beforeEach(() => {
  apiFetch.mockImplementation(async (url: string) => (url.endsWith('/status') ? reply(statusFixture) : reply({ error: 'unexpected' }, 500)));
});
afterEach(() => { cleanup(); apiFetch.mockReset(); });

describe('Settings > Runners', () => {
  it('is a Runners section only for viewers who manage instance settings and members, as the runner API requires', () => {
    expect(runnersSections(admin).map(section => [section.id, section.category])).toEqual([['runners', 'runners']]);
    expect(runnersSections({ ...admin, permissions: ['instance.manage_agents'] })).toEqual([]);
    // Status alone would load, but listing, adding, limits, rates and revoking would all answer 403.
    expect(runnersSections({ ...admin, permissions: ['instance.manage_settings'] })).toEqual([]);
    expect(runnersSections({ ...admin, permissions: ['instance.manage_members'] })).toEqual([]);
    expect(runnersSections(null)).toEqual([]);
  });

  it('lists every runner with its state, counts, rate and load, and joins the live room', async () => {
    const { emitted, view } = renderSection();
    expect(await screen.findAllByTestId('runner-row')).toHaveLength(3);
    expect(emitted).toContain('subscribe:runners');
    const mac = row('mac-studio');
    expect(within(mac).getByText('Mac Studio')).toBeInTheDocument();
    expect(within(mac).getByText('darwin/arm64')).toBeInTheDocument();
    expect(within(mac).getByText('emulated')).toBeInTheDocument();
    expect(within(mac).getByTestId('runner-connection')).toHaveTextContent('Connected');
    expect(within(mac).getByTestId('runner-counts')).toHaveTextContent('2 running · 1 waiting / limit 2');
    expect(within(mac).getByTestId('runner-waiting')).toHaveAttribute('title', '1 runner limit');
    expect(within(mac).getByText('$0.16/h · runner rate')).toBeInTheDocument();
    expect(within(mac).getByTestId('runner-load')).toHaveTextContent('3.2 / 12 cores · 6.0 GiB / 64.0 GiB');
    expect(within(row('docker')).getByText('built-in')).toBeInTheDocument();
    view.unmount();
    expect(emitted).toContain('unsubscribe:runners');
  });

  it('shows when the machine was revoked and why slots may still be held, until the count drops to zero', async () => {
    const revokedAt = '2026-12-13T16:30:00.000Z';
    const oldestHeldSince = '2026-12-13T16:00:00.000Z';
    const entry = { ...macRunner, connection: 'revoked', oldestHeldSince, enrolment: { ...macRunner.enrolment, state: 'revoked', revokedAt } };
    apiFetch.mockResolvedValue(reply({ ...statusFixture, runners: [entry] }));
    const { deliver } = renderSection();
    const reason = await screen.findByTestId('revoked-capacity');
    expect(reason).toHaveTextContent('cannot reconnect to confirm cleanup');
    expect(within(reason).getByText(/Revoked /)).toHaveAttribute('datetime', revokedAt);
    expect(within(reason).getByText(/Oldest slot acquired/)).toHaveAttribute('datetime', oldestHeldSince);
    expect(screen.getByTestId('runner-counts')).toHaveTextContent('2 held');
    act(() => deliver('runner:update', { eventType: 'runner:update', runnerId: macRunner.id, change: 'counts', occurredAt: revokedAt, running: 0 }));
    expect(screen.queryByTestId('revoked-capacity')).not.toBeInTheDocument();
  });

  it('patches running and waiting counts from runner:update without a re-read', async () => {
    const { deliver } = renderSection();
    await screen.findAllByTestId('runner-row');
    const reads = statusCalls();
    act(() => deliver('runner:update', { eventType: 'runner:update', runnerId: 'mac-studio', change: 'counts', occurredAt: '2026-12-13T17:06:00.000Z', running: 0, waiting: 5 }));
    expect(within(row('mac-studio')).getByTestId('runner-counts')).toHaveTextContent('0 running · 5 waiting / limit 2');
    expect(statusCalls()).toBe(reads);
  });

  it('re-reads the status after any other change', async () => {
    const { deliver } = renderSection();
    await screen.findAllByTestId('runner-row');
    const reads = statusCalls();
    act(() => deliver('runner:update', { eventType: 'runner:update', runnerId: 'gpu-pool', change: 'machine_ready', occurredAt: '2026-12-13T17:06:00.000Z' }));
    await waitFor(() => expect(statusCalls()).toBe(reads + 1));
  });

  it('shows a provider runner\'s machines with their age and cost', async () => {
    renderSection();
    fireEvent.click(await screen.findByRole('button', { name: 'Show details of gpu-pool' }));
    const machines = within(row('gpu-pool')).getAllByTestId('runner-machine');
    expect(machines[0]).toHaveTextContent('vm-7f3aready2h 5m$2.29');
    expect(machines[1]).toHaveTextContent('prov-2provisioning42s—');
  });

  it('keeps built-in runners read-only and offers revoke only for enrolled runners', async () => {
    renderSection();
    fireEvent.click(await screen.findByRole('button', { name: 'Show details of docker' }));
    const docker = within(row('docker')).getByRole('group', { name: 'Actions for docker' });
    for (const name of ['Set limit', 'Set rate', 'Disable']) {
      expect(within(docker).getByRole('button', { name })).toBeDisabled();
      expect(within(docker).getByRole('button', { name })).toHaveAttribute('title', expect.stringMatching(/configured from the environment/));
    }
    expect(within(docker).queryByRole('button', { name: 'Revoke' })).not.toBeInTheDocument();
    expect(within(docker).getByRole('button', { name: 'Test connection' })).toBeEnabled();

    fireEvent.click(screen.getByRole('button', { name: 'Show details of mac-studio' }));
    const mac = within(row('mac-studio')).getByRole('group', { name: 'Actions for mac-studio' });
    expect(within(mac).getByRole('button', { name: 'Set limit' })).toBeEnabled();
    expect(within(mac).getByRole('button', { name: 'Revoke' })).toBeEnabled();
  });

  it('sets a runner limit and shows the answered runner', async () => {
    renderSection();
    fireEvent.click(await screen.findByRole('button', { name: 'Show details of mac-studio' }));
    apiFetch.mockImplementationOnce(async () => reply({ runner: { ...statusFixture.runners[0], limits: { ...statusFixture.runners[0].limits, operator: 1, effective: 1 } } }));
    fireEvent.click(within(row('mac-studio')).getByRole('button', { name: 'Set limit' }));
    const form = screen.getByRole('form', { name: 'Limit of mac-studio' });
    fireEvent.change(within(form).getByLabelText('Operator limit'), { target: { value: '1' } });
    fireEvent.click(within(form).getByRole('button', { name: 'Save limit' }));
    await waitFor(() => expect(within(row('mac-studio')).getByTestId('runner-counts')).toHaveTextContent('limit 1'));
    expect(apiFetch).toHaveBeenCalledWith('/api/admin/runners/mac-studio/limit', expect.objectContaining({ method: 'PUT', body: JSON.stringify({ limit: 1 }) }));
  });

  it('revokes a runner and re-reads the status instead of showing the enrolment record', async () => {
    renderSection();
    fireEvent.click(await screen.findByRole('button', { name: 'Show details of mac-studio' }));
    const revoked = { ...statusFixture, runners: statusFixture.runners.map(entry => (entry.id === 'mac-studio' ? { ...entry, connection: 'revoked' as const, running: 0, waiting: 0 } : entry)) };
    apiFetch.mockImplementation(async (url: string) => {
      if (url.endsWith('/revoke')) {
        // The route answers with the enrolment record, which has no limits, wait reasons or machines.
        return reply({ runner: { id: 'mac-studio', name: 'Mac Studio', kind: 'remote', state: 'revoked', labels: ['macos'], lastSeenAt: null, revokedAt: '2026-12-13T17:05:00.000Z' }, closedConnections: 1, fencedHolders: 2 });
      }
      return url.endsWith('/status') ? reply(revoked) : reply({ error: 'unexpected' }, 500);
    });
    const before = statusCalls();
    fireEvent.click(within(row('mac-studio')).getByRole('button', { name: 'Revoke' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Revoke runner' }));
    await waitFor(() => expect(within(row('mac-studio')).getByTestId('runner-connection')).toHaveTextContent(/revoked/i));
    expect(statusCalls()).toBe(before + 1);
    expect(within(row('mac-studio')).getByTestId('runner-counts')).toBeInTheDocument();
    expect(screen.queryByRole('dialog', { name: /Revoke runner mac-studio/ })).not.toBeInTheDocument();
    expect(apiFetch).toHaveBeenCalledWith('/api/admin/runners/mac-studio/revoke', expect.objectContaining({ method: 'POST' }));
  });

  it('revokes the enrolled machine shown, not the definition id or an alias of the machine id', async () => {
    const status = { ...statusFixture, runners: [
      { ...macRunner, id: 'gpu' },
      { ...macRunner, enrolment: { ...macRunner.enrolment!, runnerId: 'gpu' } },
    ] };
    apiFetch.mockImplementation(async (url: string) => url.endsWith('/status') ? reply(status) : reply({ closedConnections: 1, fencedHolders: 2 }));
    renderSection();
    fireEvent.click(await screen.findByRole('button', { name: 'Show details of gpu' }));
    fireEvent.click(within(row('gpu')).getByRole('button', { name: 'Revoke' }));
    expect(await screen.findByRole('dialog', { name: /Revoke runner gpu .*machine mac-studio/ })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Revoke runner' }));
    await waitFor(() => expect(statusCalls()).toBe(2));
    expect(apiFetch.mock.calls.filter(([url]) => url.endsWith('/revoke')).map(([url]) => url)).toEqual(['/api/admin/runners/mac-studio/revoke']);
    expect(apiFetch).toHaveBeenCalledWith('/api/admin/runners/mac-studio/revoke', expect.objectContaining({ method: 'POST' }));
  });

  it('drops the open confirmation if a status refresh changes its enrolled machine', async () => {
    const { deliver } = renderSection();
    fireEvent.click(await screen.findByRole('button', { name: 'Show details of mac-studio' }));
    fireEvent.click(within(row('mac-studio')).getByRole('button', { name: 'Revoke' }));
    expect(await screen.findByRole('dialog', { name: /Revoke runner/ })).toBeInTheDocument();
    apiFetch.mockImplementationOnce(async () => reply({ ...statusFixture, runners: [
      { ...macRunner, enrolment: { ...macRunner.enrolment!, runnerId: 'replacement' } },
    ] }));
    act(() => deliver('runner:update', { eventType: 'runner:update', runnerId: 'replacement', change: 'connected', occurredAt: '2026-12-13T17:06:00.000Z' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: /Revoke runner/ })).not.toBeInTheDocument());
    expect(within(row('mac-studio')).getByText('replacement')).toBeInTheDocument();
    expect(apiFetch.mock.calls.some(([url]) => url.endsWith('/revoke'))).toBe(false);
  });

  it('adds a remote runner and shows the one-time join command', async () => {
    renderSection();
    await screen.findAllByTestId('runner-row');
    apiFetch.mockImplementationOnce(async () => reply({
      runner: null,
      join: { token: 'prre_example.XXXX', expiresAt: '2026-12-14T17:00:00.000Z', instanceUrl: 'https://propr.example.com',
        command: 'propr runner join https://propr.example.com --token prre_example.XXXX --no-connect && propr runner install',
        sshCommand: "ssh <user@host> 'propr runner join https://propr.example.com --token prre_example.XXXX --no-connect && propr runner install'" },
    }, 201));
    fireEvent.click(screen.getByRole('button', { name: 'Add remote runner' }));
    const dialog = await screen.findByRole('dialog', { name: 'Add remote runner' });
    fireEvent.change(within(dialog).getByLabelText('Name'), { target: { value: 'Build box' } });
    fireEvent.change(within(dialog).getByLabelText('Labels (optional)'), { target: { value: 'linux, gpu' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Add runner' }));
    const joined = await screen.findByRole('dialog', { name: 'Join the remote runner' });
    expect(within(joined).getByLabelText('Join command')).toHaveValue('propr runner join https://propr.example.com --token prre_example.XXXX --no-connect && propr runner install');
    expect((within(joined).getByLabelText('Over SSH') as HTMLTextAreaElement).value).toMatch(/^ssh <user@host> /);
    expect(within(joined).getByText(/shown only once/)).toBeInTheDocument();
    expect(apiFetch).toHaveBeenCalledWith('/api/admin/runners/remote', expect.objectContaining({ body: JSON.stringify({ name: 'Build box', labels: ['linux', 'gpu'] }) }));
  });

  it('issues a new join token for a pending runner and shows the join command with it', async () => {
    const pending = {
      ...statusFixture.runners[0], id: 'build-box', name: 'Build box', connection: 'pending' as const, running: 0, waiting: 0, lastSeenAt: null,
      enrolment: { runnerId: 'build-box-machine', name: 'Build box', state: 'pending' as const, publicKeyFingerprint: null, enrolmentTokenExpiresAt: '2026-12-13T13:00:00.000Z', enrolledAt: null, labels: [] },
    };
    const status = { ...statusFixture, runners: [...statusFixture.runners, pending] };
    apiFetch.mockImplementation(async (url: string) => {
      if (url.endsWith('/enrolment-token')) {
        return reply({
          runner: { id: 'build-box-machine', name: 'Build box', kind: 'remote', state: 'pending', labels: [] },
          enrolment: { token: 'prre_example.YYYY', expiresAt: '2026-12-13T19:00:00.000Z' },
          join: { token: 'prre_example.YYYY', expiresAt: '2026-12-13T19:00:00.000Z', instanceUrl: 'https://propr.example.com',
            command: 'propr runner join https://propr.example.com --token prre_example.YYYY --no-connect && propr runner install',
            sshCommand: "ssh <user@host> 'propr runner join https://propr.example.com --token prre_example.YYYY --no-connect && propr runner install'" },
        });
      }
      return url.endsWith('/status') ? reply(status) : reply({ error: 'unexpected' }, 500);
    });
    renderSection();
    fireEvent.click(await screen.findByRole('button', { name: 'Show details of mac-studio' }));
    expect(within(row('mac-studio')).queryByRole('button', { name: 'New join token' }), 'an enrolled runner keeps its key').not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Show details of build-box' }));
    fireEvent.click(within(row('build-box')).getByRole('button', { name: 'New join token' }));
    const joined = await screen.findByRole('dialog', { name: 'New join token for build-box' });
    expect(within(joined).getByLabelText('Join command')).toHaveValue('propr runner join https://propr.example.com --token prre_example.YYYY --no-connect && propr runner install');
    expect(within(joined).getByText(/choose New join token/)).toBeInTheDocument();
    expect(apiFetch).toHaveBeenCalledWith('/api/admin/runners/build-box-machine/enrolment-token', expect.objectContaining({ method: 'POST' }));

    const before = statusCalls();
    fireEvent.click(within(joined).getByRole('button', { name: 'Done' }));
    await waitFor(() => expect(statusCalls()).toBe(before + 1));
  });

  it('points the add dialog\'s token warning at a recovery that exists', async () => {
    renderSection();
    await screen.findAllByTestId('runner-row');
    apiFetch.mockImplementationOnce(async () => reply({
      runner: null,
      join: { token: 'prre_example.XXXX', expiresAt: '2026-12-14T17:00:00.000Z', instanceUrl: 'https://propr.example.com', command: 'join', sshCommand: 'ssh join' },
    }, 201));
    fireEvent.click(screen.getByRole('button', { name: 'Add remote runner' }));
    const dialog = await screen.findByRole('dialog', { name: 'Add remote runner' });
    fireEvent.change(within(dialog).getByLabelText('Name'), { target: { value: 'Build box' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Add runner' }));
    const joined = await screen.findByRole('dialog', { name: 'Join the remote runner' });
    const note = within(joined).getByRole('note');
    expect(note).toHaveTextContent(/New join token/);
    expect(note).not.toHaveTextContent(/add the runner again/);
  });

  it('generates the provider settings from the provider type\'s manifest schema', async () => {
    renderSection();
    await screen.findAllByTestId('runner-row');
    fireEvent.click(screen.getByRole('button', { name: 'Add provider runner' }));
    const dialog = await screen.findByRole('dialog', { name: 'Add provider runner' });
    const settings = within(dialog).getByTestId('provider-runner-settings');
    expect(within(settings).getByLabelText(/Region/)).toBeInTheDocument();
    expect(within(settings).getByLabelText(/Machine size/)).toBeInTheDocument();
    expect(within(dialog).getByLabelText('Max machines')).toHaveValue('2');
  });

  it('edits a provider runner\'s settings in place, starting from its current ones', async () => {
    renderSection();
    fireEvent.click(await screen.findByRole('button', { name: 'Show details of gpu-pool' }));
    fireEvent.click(within(row('gpu-pool')).getByRole('button', { name: 'Edit settings' }));
    const dialog = await screen.findByRole('dialog', { name: 'Edit settings of gpu-pool' });
    // The add dialog's fields, filled with the runner's settings; the run limit keeps its own form.
    expect(within(dialog).getByLabelText(/Region/)).toHaveValue('eu-west');
    expect(within(dialog).getByLabelText(/Machine size/)).toHaveValue('');
    expect(within(dialog).getByLabelText('Max machines')).toHaveValue('3');
    expect(within(dialog).getByLabelText('Runs per machine')).toHaveValue('2');
    expect(within(dialog).getByLabelText('Idle seconds')).toHaveValue('600');
    expect(within(dialog).queryByLabelText('Run limit (optional)')).not.toBeInTheDocument();
    expect(within(dialog).getByTestId('runner-settings-effect')).toHaveTextContent(/retired once their runs end/);

    fireEvent.change(within(dialog).getByLabelText('Max machines'), { target: { value: '0' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save settings' }));
    expect(await within(dialog).findByText('Max machines must be at least 1')).toBeInTheDocument();
    expect(apiFetch.mock.calls.some(([url]) => String(url).endsWith('/settings'))).toBe(false);

    const edited = {
      ...gpuPool,
      provider: { ...gpuPool.provider!, maxMachines: 4, settings: { region: 'us-east', size: 'xl' } },
      machines: gpuPool.machines.map(machine => ({ ...machine, outdated: true })),
    };
    apiFetch.mockImplementationOnce(async () => reply({ runner: edited, changed: true }));
    fireEvent.change(within(dialog).getByLabelText('Max machines'), { target: { value: '4' } });
    fireEvent.change(within(dialog).getByLabelText(/Region/), { target: { value: 'us-east' } });
    fireEvent.change(within(dialog).getByLabelText(/Machine size/), { target: { value: 'xl' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save settings' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Edit settings of gpu-pool' })).not.toBeInTheDocument());
    const call = apiFetch.mock.calls.find(([url]) => String(url).endsWith('/settings'))!;
    expect(call[0]).toBe('/api/admin/runners/gpu-pool/settings');
    expect(call[1]).toEqual(expect.objectContaining({ method: 'PUT' }));
    expect(JSON.parse(String(call[1].body))).toEqual({
      settings: { region: 'us-east', size: 'xl' }, maxMachines: 4, minWarm: 0, runsPerMachine: 2, idleSeconds: 600, joinTimeoutSeconds: 300,
    });
    // The machines started with the old settings say they are being retired.
    expect(within(row('gpu-pool')).getAllByTestId('runner-machine-outdated')).toHaveLength(2);
    expect(within(row('gpu-pool')).getByTestId('runner-machines')).toHaveTextContent('max 4');
  });

  it('shows the server\'s refusal of edited settings and keeps the dialog open', async () => {
    renderSection();
    fireEvent.click(await screen.findByRole('button', { name: 'Show details of gpu-pool' }));
    fireEvent.click(within(row('gpu-pool')).getByRole('button', { name: 'Edit settings' }));
    const dialog = await screen.findByRole('dialog', { name: 'Edit settings of gpu-pool' });
    apiFetch.mockImplementationOnce(async () => reply({ error: 'settings.minWarm must be a whole number from 0 to 3', code: 'INVALID_RUNNER_SETTINGS' }, 400));
    fireEvent.change(within(dialog).getByLabelText('Min warm'), { target: { value: '9' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save settings' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('settings.minWarm must be a whole number from 0 to 3');
  });

  it('offers Edit settings only on provider runners', async () => {
    renderSection();
    fireEvent.click(await screen.findByRole('button', { name: 'Show details of docker' }));
    expect(within(row('docker')).getByRole('group', { name: 'Actions for docker' })).toBeInTheDocument();
    expect(within(row('docker')).queryByRole('button', { name: 'Edit settings' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Show details of mac-studio' }));
    expect(within(row('mac-studio')).getByRole('group', { name: 'Actions for mac-studio' })).toBeInTheDocument();
    expect(within(row('mac-studio')).queryByRole('button', { name: 'Edit settings' })).not.toBeInTheDocument();
  });

  it('shows the error when the first read fails', async () => {
    apiFetch.mockImplementation(async () => reply({ error: 'Forbidden' }, 403));
    renderSection();
    expect(await screen.findByTestId('runners-error')).toHaveTextContent('Could not load runners: Forbidden');
  });
});
