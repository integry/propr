import { act, fireEvent, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getPlugin, PluginApiError, setPluginConnection, type PluginView } from '../../api/pluginsApi';
import { exampleAt, renderPluginsPage } from './pluginFixtures.testUtils';

vi.mock('../../api/pluginsApi', async importOriginal => ({
  ...(await importOriginal<object>()),
  getPluginActivity: vi.fn().mockResolvedValue({ health: { state: 'healthy', consecutiveFailures: 0, pauseAfterFailures: 10, lastError: null, lastErrorAt: null, degradedAt: null, pausedAt: null }, deliveries: [] }),
  getPlugin: vi.fn(), setPluginConnection: vi.fn(),
}));
vi.mock('../../api/proprApi', () => ({ getInstanceCatalog: vi.fn().mockResolvedValue({ agents: [], repositories: [] }) }));
vi.mock('../../api/extensionProfilesApi', () => ({
  getExtensionLibrary: vi.fn().mockResolvedValue({ oauth: { redirectUri: 'https://propr.example.com/api/instance/extensions/v1/oauth/callback', clientMetadataUrl: null, connections: {} } }),
}));

const TOKEN = 'tok_check_sentinel_123';
type Check = NonNullable<PluginView['connections'][number]['check']>;
type Refused = NonNullable<PluginView['connections'][number]['refused']>;

/** The example plugin whose API token declares a connection check (`checked`), at `step`, with the stored token's check state. */
function examplePlugin(step: 'installed' | 'connected', options: { checked?: boolean; check?: Check; refused?: Refused } = {}): PluginView {
  const view = exampleAt(step);
  const checked = options.checked ?? true;
  return {
    ...view,
    manifest: view.manifest && {
      ...view.manifest,
      connections: view.manifest.connections.map(c => (c.name === 'example-token' && checked ? { ...c, check: 'checkConnection' } : c)),
    },
    connections: view.connections.map(c => (c.name === 'example-token'
      ? { ...c, ...(options.check && { check: options.check }), ...(options.refused && { refused: options.refused }) } : c)),
  };
}

const tokenRow = () => within(screen.getByRole('region', { name: /^\d\. Connect/ })).getAllByTestId('plugin-connection')[1];
const open = async (plugin: PluginView) => {
  vi.mocked(getPlugin).mockResolvedValue({ plugin: { ...plugin, audit: [] } });
  renderPluginsPage('/plugins/example-pack');
  await screen.findByRole('heading', { level: 1, name: /Example pack/ });
};
const enter = (value: string) => {
  fireEvent.change(within(tokenRow()).getByRole('textbox'), { target: { value } });
};

describe('Plugin connection check', () => {
  beforeEach(() => { vi.clearAllMocks(); });
  afterEach(() => { vi.restoreAllMocks(); });

  it('shows Checking… while the save waits for the service, then Verified with the plugin\'s note', async () => {
    await open(examplePlugin('installed'));
    let resolve!: (value: { plugin: PluginView }) => void;
    vi.mocked(setPluginConnection).mockReturnValue(new Promise(r => { resolve = r; }));
    enter(TOKEN);
    act(() => { fireEvent.click(within(tokenRow()).getByRole('button', { name: 'Save' })); });
    expect(within(tokenRow()).getByRole('status')).toHaveTextContent('Checking…');
    await act(async () => {
      resolve({ plugin: examplePlugin('connected', { check: { status: 'verified', reason: 'Example accepted the token.', at: Date.UTC(2026, 11, 15) } }) });
    });
    const status = within(tokenRow()).getByRole('status');
    expect(status).toHaveAttribute('data-check', 'verified');
    expect(status).toHaveTextContent(/^Verified · .*Example accepted the token\.$/);
    expect(within(tokenRow()).queryByText('Checking…')).toBeNull();
    expect(within(tokenRow()).getByRole('textbox')).toHaveValue('');
    expect(document.body.textContent).not.toContain(TOKEN);
  });

  it('shows the reason next to the field when the service rejects the token, and keeps the entered value', async () => {
    await open(examplePlugin('installed'));
    const reason = 'The Example API token was not saved: Example refused the token (HTTP 401). Create one with read access and paste it whole.';
    vi.mocked(setPluginConnection).mockRejectedValue(new PluginApiError(400, reason));
    enter(TOKEN);
    await act(async () => { fireEvent.click(within(tokenRow()).getByRole('button', { name: 'Save' })); });
    expect(within(tokenRow()).getByRole('alert')).toHaveTextContent(reason);
    expect(within(tokenRow()).queryByText('Checking…')).toBeNull();
    expect(within(tokenRow()).getByRole('textbox')).toHaveValue(TOKEN);
    expect(screen.getAllByRole('alert')).toHaveLength(1);
  });

  it('shows a saved but unverified token as a warning with the reason', async () => {
    await open(examplePlugin('connected', { check: { status: 'unverified', reason: 'Example could not be reached: http_failed', at: Date.UTC(2026, 11, 15) } }));
    const status = within(tokenRow()).getByRole('status');
    expect(status).toHaveAttribute('data-check', 'unverified');
    expect(status).toHaveTextContent('Saved, not verified: Example could not be reached: http_failed');
    expect(tokenRow()).toHaveTextContent('Stored by administrator 42');
  });

  it('shows no check state for a connection without a check', async () => {
    await open(examplePlugin('installed', { checked: false }));
    let resolve!: (value: { plugin: PluginView }) => void;
    vi.mocked(setPluginConnection).mockReturnValue(new Promise(r => { resolve = r; }));
    enter(TOKEN);
    act(() => { fireEvent.click(within(tokenRow()).getByRole('button', { name: 'Save' })); });
    expect(within(tokenRow()).queryByText('Checking…')).toBeNull();
    await act(async () => { resolve({ plugin: examplePlugin('connected', { checked: false }) }); });
    expect(within(tokenRow()).queryByRole('status')).toBeNull();
  });

  it('flags a stored token the service refused after it was saved, and does not call Connect done', async () => {
    const reason = 'Example answered HTTP 403 (the saved token has no access to the runner app: it was revoked or belongs to another app)';
    await open(examplePlugin('connected', {
      check: { status: 'verified', at: Date.UTC(2026, 11, 15) },
      refused: { reason, at: Date.UTC(2026, 11, 16, 21, 20), runner: 'flym4' },
    }));
    const connect = screen.getByRole('region', { name: /^\d\. Connect/ });
    // Connect is the next step again, not Done, and opens on its own.
    expect(connect).toHaveTextContent(/^2\. ConnectNext/);
    const alert = within(tokenRow()).getByRole('alert');
    expect(alert).toHaveAttribute('data-refused', 'provider');
    expect(alert).toHaveTextContent(/^Refused after it was saved · .*, runner flym4: Example answered HTTP 403 \(.*\)\. Runs and logins on its runners fail until you replace it above\.$/);
  });
});
