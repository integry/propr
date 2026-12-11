import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import FlyUpdateRecovery from './FlyUpdateRecovery';
import { rememberWait } from '../pages/SettingsPage/flyUpdateWait';

/**
 * #4118 F4: the update this tab started and its rollback render at the app
 * shell, from the guard alone, also while every instance API call fails.
 */

const GUARD = { machineId: 'guard-1', url: 'https://my-propr.fly.dev', key: 'one-time-key', expiresAt: new Date(Date.now() + 30 * 60_000).toISOString() };
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

interface GuardState {
  rollback: unknown;
  update: { switched: boolean; instanceUp: boolean; exits: number; autoRollback: { reason: string; dueInMs: number; close: boolean } | null; extended: boolean; canKeepWaiting: boolean; cli: string };
}

let state: GuardState;
let fetchMock: ReturnType<typeof vi.fn>;

function remember() {
  rememberWait({ target: '0.9.92', deadline: Date.now() + 10 * 60_000, startedAt: Date.now(), recovery: { guard: GUARD, fromVersion: '0.9.91' }, app: 'my-propr' });
}

beforeEach(() => {
  window.sessionStorage.clear();
  state = {
    rollback: null,
    update: { switched: true, instanceUp: false, exits: 3, autoRollback: { reason: 'the new version crashed 3 times on boot', dueInMs: 90_000, close: true }, extended: false, canKeepWaiting: true, cli: 'propr deploy fly --update --rollback --app my-propr' },
  };
  fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    // The instance is down: everything it would answer fails.
    if (!url.startsWith(GUARD.url)) throw new TypeError('Failed to fetch');
    expect((init?.headers as Record<string, string>)['fly-force-instance-id']).toBe('guard-1');
    if (url.endsWith('/rollback/status')) return json(200, state);
    if (url.endsWith('/keep-waiting')) {
      state = { ...state, update: { ...state.update, extended: true, canKeepWaiting: false, autoRollback: { ...state.update.autoRollback!, dueInMs: 11 * 60_000, close: false } } };
      return json(200, { update: state.update });
    }
    if (url.endsWith('/rollback')) {
      state = { ...state, rollback: { phase: 'rolling_back', image: null } };
      return json(202, { update: { phase: 'rolling_back', fromImage: 'a', toImage: 'b', fromVersion: '0.9.92', toVersion: '0.9.91', startedAt: '' } });
    }
    return json(404, {});
  });
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  window.sessionStorage.clear();
});

describe('the app-shell update recovery', () => {
  it('renders nothing without an update this tab started', () => {
    render(<FlyUpdateRecovery />);
    expect(screen.queryByTestId('fly-update-recovery')).toBeNull();
  });

  it('shows the countdown of the automatic rollback, with the instance API failing', async () => {
    remember();
    render(<FlyUpdateRecovery />);
    expect(await screen.findByText(/The new version isn.t starting\. Rolling back automatically in/)).toBeInTheDocument();
    expect(screen.getByTestId('fly-update-countdown').textContent).toBe('1:30');
    expect(screen.getByText(/crashed 3 times on boot/)).toBeInTheDocument();
    expect(screen.getByText(/propr deploy fly --update --rollback --app my-propr/)).toBeInTheDocument();
  });

  it('[Keep waiting] asks the guard once, and the countdown goes away', async () => {
    remember();
    render(<FlyUpdateRecovery />);
    fireEvent.click(await screen.findByRole('button', { name: 'Keep waiting' }));
    await waitFor(() => expect(screen.queryByText(/Rolling back automatically in/)).toBeNull());
    expect(fetchMock.mock.calls.filter(([url]) => String(url).endsWith('/keep-waiting'))).toHaveLength(1);
    expect(screen.queryByRole('button', { name: 'Keep waiting' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Roll back to 0.9.91' })).toBeInTheDocument();
  });

  it('[Roll back now] rolls back through the guard at once', async () => {
    remember();
    render(<FlyUpdateRecovery />);
    fireEvent.click(await screen.findByRole('button', { name: 'Roll back now' }));
    expect(await screen.findByText(/Rolling back to 0\.9\.91: the Machine restores the database/)).toBeInTheDocument();
    expect(fetchMock.mock.calls.filter(([url]) => String(url).endsWith('/guard/rollback'))).toHaveLength(1);
  });

  it('says why after an automatic rollback, and appears as soon as Settings keeps a wait', async () => {
    state = { ...state, rollback: { phase: 'rolled_back', image: 'docker.io/propr/app:0.9.91', automatic: 'the new version was not healthy within 10 minutes' } };
    render(<FlyUpdateRecovery />);
    expect(screen.queryByTestId('fly-update-recovery')).toBeNull();
    act(() => remember());
    expect(await screen.findByText(/Rolled back to 0\.9\.91 automatically, because the new version was not healthy within 10 minutes/)).toBeInTheDocument();
  });
});

describe('after the guard rolled the update back and left (G3)', () => {
  const record = (startedAt: string) => ({
    phase: 'failed', action: 'update', fromImage: 'docker.io/propr/app:0.9.91', toImage: 'docker.io/propr/app:0.9.92',
    fromVersion: '0.9.91', toVersion: '0.9.92', startedAt, rolledBackAt: new Date().toISOString(),
    automaticRollback: { reason: 'the new version was not healthy within 10 minutes', at: new Date().toISOString() },
    message: 'Automatically rolled back from 0.9.92 to 0.9.91 because the new version was not healthy within 10 minutes.',
  });
  const instanceAnswers = (lastUpdate: unknown) => {
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      // The guard has exited.
      if (url.startsWith(GUARD.url)) throw new TypeError('Failed to fetch');
      if (url.includes('/api/admin/updates')) return json(200, { currentVersion: '0.9.91', fly: { lastUpdate } });
      return json(404, {});
    });
  };

  it("drops the wait and shows the record's message once the instance answers on the version it replaced", async () => {
    remember();
    instanceAnswers(record(new Date().toISOString()));
    render(<FlyUpdateRecovery />);
    expect(await screen.findByText(/Automatically rolled back from 0\.9\.92 to 0\.9\.91 because the new version was not healthy within 10 minutes/)).toBeInTheDocument();
    expect(window.sessionStorage.getItem('propr.flyUpdate.wait')).toBeNull();
    expect(screen.queryByRole('button', { name: /Roll back/ })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(screen.queryByTestId('fly-update-recovery')).toBeNull();
  });

  it('an earlier update to the same version does not end this wait', async () => {
    remember();
    instanceAnswers(record(new Date(Date.now() - 60 * 60_000).toISOString()));
    render(<FlyUpdateRecovery />);
    await waitFor(() => expect(fetchMock.mock.calls.some(([url]) => String(url).includes('/api/admin/updates'))).toBe(true));
    expect(await screen.findByText(/Updating to 0\.9\.92/)).toBeInTheDocument();
    expect(window.sessionStorage.getItem('propr.flyUpdate.wait')).not.toBeNull();
  });
});

describe('consecutive operations in the same mounted banner (F40)', () => {
  const GUARD_B = { ...GUARD, machineId: 'guard-2', key: 'second-key' };
  const rememberB = () => rememberWait({ target: '0.9.93', deadline: Date.now() + 10 * 60_000, startedAt: Date.now() + 1, recovery: { guard: GUARD_B, fromVersion: '0.9.92' }, app: 'my-propr' });
  const failingB = { switched: true, instanceUp: false, exits: 2, autoRollback: { reason: 'the new version crashed 2 times on boot', dueInMs: 60_000, close: true }, extended: false, canKeepWaiting: true, cli: 'propr deploy fly --update --rollback --app my-propr' };
  /** Each guard answers for its own update; `holdA` keeps guard A's answer until released. */
  const guards = (a: () => Promise<GuardState>) => {
    fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (!url.startsWith(GUARD.url)) throw new TypeError('Failed to fetch');
      const instance = (init?.headers as Record<string, string>)['fly-force-instance-id'];
      if (!url.endsWith('/rollback/status')) return json(404, {});
      return json(200, instance === 'guard-2' ? { rollback: null, update: failingB } : await a());
    });
  };

  it("a new update's recovery controls replace the previous update's success banner", async () => {
    guards(async () => ({ ...state, update: { ...state.update, instanceUp: true, autoRollback: null } }));
    remember();
    render(<FlyUpdateRecovery />);
    expect(await screen.findByText(/Updated to 0\.9\.92\. Reload the page/)).toBeInTheDocument();
    act(() => rememberB());
    expect(await screen.findByText(/Rolling back automatically in/)).toBeInTheDocument();
    expect(screen.queryByText(/Updated to 0\.9\.92/)).toBeNull();
    expect(screen.getByText(/crashed 2 times on boot/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Keep waiting' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Roll back now' })).toBeInTheDocument();
  });

  it("a new update's recovery controls replace how the previous rollback ended", async () => {
    remember();
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.startsWith(GUARD.url)) throw new TypeError('Failed to fetch');
      if (url.includes('/api/admin/updates')) {
        return json(200, { currentVersion: '0.9.91', fly: { lastUpdate: {
          phase: 'failed', action: 'update', fromImage: 'docker.io/propr/app:0.9.91', toImage: 'docker.io/propr/app:0.9.92',
          fromVersion: '0.9.91', toVersion: '0.9.92', startedAt: new Date().toISOString(), rolledBackAt: new Date().toISOString(),
          message: 'The update to 0.9.92 did not come up; the Machine was rolled back to 0.9.91.',
        } } });
      }
      return json(404, {});
    });
    render(<FlyUpdateRecovery />);
    expect(await screen.findByText(/did not come up; the Machine was rolled back/)).toBeInTheDocument();
    guards(async () => state);
    act(() => rememberB());
    expect(await screen.findByText(/Rolling back automatically in/)).toBeInTheDocument();
    expect(screen.queryByText(/did not come up; the Machine was rolled back/)).toBeNull();
  });

  it("a poll of the previous update still outstanding does not end the new one", async () => {
    let releaseA!: () => void;
    const heldA = new Promise<void>(resolve => { releaseA = resolve; });
    guards(async () => { await heldA; return { ...state, update: { ...state.update, instanceUp: true, autoRollback: null } }; });
    remember();
    render(<FlyUpdateRecovery />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    act(() => rememberB());
    expect(await screen.findByText(/Rolling back automatically in/)).toBeInTheDocument();
    await act(async () => { releaseA(); await heldA; });
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
    expect(screen.queryByText(/Updated to 0\.9\.92/)).toBeNull();
    expect(screen.getByRole('button', { name: 'Roll back now' })).toBeInTheDocument();
    expect(window.sessionStorage.getItem('propr.flyUpdate.wait')).toContain('guard-2');
  });
});

describe('at the app shell', () => {
  afterEach(() => {
    delete window.__PROPR_CONFIG__;
    vi.restoreAllMocks();
    vi.resetModules();
  });

  it('renders with the app even when nothing of the instance loads', async () => {
    vi.resetModules();
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    // A configuration the app cannot use: nothing behind the shell loads.
    window.__PROPR_CONFIG__ = { apiBaseUrl: 'this is not a URL' };
    remember();
    const { default: App } = await import('../App');
    render(<App />);
    expect(await screen.findByText(/Rolling back automatically in/)).toBeInTheDocument();
  }, 15_000);
});
