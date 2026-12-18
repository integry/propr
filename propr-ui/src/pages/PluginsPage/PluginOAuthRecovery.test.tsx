import { act, fireEvent, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getPlugin, startPluginOAuth, type PluginView } from '../../api/pluginsApi';
import { exampleAt, renderPluginsPage } from './pluginFixtures.testUtils';

vi.mock('../../api/pluginsApi', async importOriginal => ({
  ...(await importOriginal<object>()),
  getPluginActivity: vi.fn().mockResolvedValue({ health: { state: 'healthy' }, deliveries: [] }),
  getPlugin: vi.fn(), startPluginOAuth: vi.fn(),
}));
vi.mock('../../api/proprApi', () => ({ getInstanceCatalog: vi.fn().mockResolvedValue({ agents: [], repositories: [] }) }));
vi.mock('../../api/extensionProfilesApi', () => ({
  getExtensionLibrary: vi.fn().mockResolvedValue({ oauth: { redirectUri: 'https://propr.example.invalid/callback' } }),
}));

const authority = 'https://auth.example.invalid/authorize?state=synthetic';
const detail = (plugin: PluginView) => ({ plugin: { ...plugin, audit: [] } });
const oauthRow = () => screen.getByTestId('extension-oauth-connection').closest('li')!;
const open = async (view: PluginView) => {
  vi.mocked(getPlugin).mockResolvedValue(detail(view));
  renderPluginsPage('/plugins/example-pack');
  await screen.findByRole('heading', { level: 1, name: /Example pack/ });
};

describe('Plugin OAuth recovery', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(startPluginOAuth).mockResolvedValue({ authorizationUrl: authority, server: 'example-remote' });
  });
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

  it('offers a manually opened HTTPS link when the initial popup is blocked', async () => {
    const popup = vi.spyOn(window, 'open').mockReturnValue(null);
    await open(exampleAt('installed'));
    await act(async () => { fireEvent.click(within(oauthRow()).getByRole('button', { name: 'Connect' })); });
    expect(popup).toHaveBeenCalledTimes(1);
    const recovery = within(oauthRow()).getByRole('link', { name: 'Open provider sign-in' });
    expect(recovery).toHaveAttribute('href', authority);
    expect(recovery).toHaveAttribute('target', '_blank');
    expect(recovery).toHaveAttribute('rel', 'noopener noreferrer');
    expect(oauthRow()).not.toHaveTextContent('synthetic');
    expect(within(oauthRow()).getByRole('status')).toHaveTextContent('Use the link');
    expect(getPlugin).toHaveBeenCalledTimes(1);

    vi.mocked(getPlugin).mockResolvedValueOnce(detail(exampleAt('connected')));
    await act(async () => { fireEvent.click(within(oauthRow()).getByRole('button', { name: 'Check connection' })); });
    expect(getPlugin).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId('extension-oauth-connection')).toHaveAttribute('data-state', 'connected');
    expect(within(oauthRow()).queryByRole('link', { name: 'Open provider sign-in' })).not.toBeInTheDocument();
  });

  it.each(['http://auth.example.invalid/authorize', 'https://username@auth.example.invalid/authorize'])('rejects an unsafe provider link (%s)', async authorizationUrl => {
    const tab = { opener: {}, location: { href: '' }, close: vi.fn() };
    vi.spyOn(window, 'open').mockReturnValue(tab as unknown as Window);
    vi.mocked(startPluginOAuth).mockResolvedValueOnce({ authorizationUrl, server: 'example-remote' });
    await open(exampleAt('installed'));
    await act(async () => { fireEvent.click(within(oauthRow()).getByRole('button', { name: 'Connect' })); });
    expect(tab.location.href).toBe('');
    expect(tab.close).toHaveBeenCalledOnce();
    expect(screen.getByRole('alert')).toHaveTextContent('The provider did not supply a safe HTTPS sign-in link.');
    expect(within(oauthRow()).queryByRole('link', { name: 'Open provider sign-in' })).not.toBeInTheDocument();
  });

  it('offers the manual link if the initial popup was closed while the API was responding', async () => {
    const tab = { opener: {}, closed: true, location: { href: '' }, close: vi.fn() };
    vi.spyOn(window, 'open').mockReturnValue(tab as unknown as Window);
    await open(exampleAt('installed'));
    await act(async () => { fireEvent.click(within(oauthRow()).getByRole('button', { name: 'Connect' })); });
    expect(tab.location.href).toBe('');
    expect(within(oauthRow()).getByRole('link', { name: 'Open provider sign-in' })).toHaveAttribute('href', authority);
  });

  it('uses same-origin callbacks as refresh hints without claiming that a reconnect completed', async () => {
    const tab = { opener: {}, location: { href: '' }, close: vi.fn() };
    vi.spyOn(window, 'open').mockReturnValue(tab as unknown as Window);
    let callback: ((event: MessageEvent) => void) | undefined;
    vi.stubGlobal('BroadcastChannel', class {
      set onmessage(handler: (event: MessageEvent) => void) { callback = handler; }
      close() { callback = undefined; }
    });
    await open(exampleAt('connected'));
    fireEvent.click(within(screen.getByRole('region', { name: /^2\. Connect/ })).getByRole('button'));
    await act(async () => { fireEvent.click(within(oauthRow()).getByRole('button', { name: 'Reconnect' })); });
    expect(tab.opener).toBeNull();
    expect(tab.location.href).toBe(authority);
    expect(within(oauthRow()).getByRole('status')).toHaveTextContent('An existing connection can still show Connected');

    await act(async () => { callback?.(new MessageEvent('message', { data: { type: 'propr-extension-oauth', outcome: 'connected' } })); });
    expect(getPlugin).toHaveBeenCalledTimes(2);
    expect(within(oauthRow()).getByRole('status')).toHaveTextContent('See the provider tab for the sign-in result');
    expect(within(oauthRow()).getByRole('button', { name: 'Check connection' })).toBeVisible();
  });

  it('refreshes split-origin callbacks on return and reports a failed status read without implying success', async () => {
    vi.stubGlobal('BroadcastChannel', undefined);
    vi.spyOn(window, 'open').mockReturnValue({ opener: {}, location: { href: '' }, close: vi.fn() } as unknown as Window);
    await open(exampleAt('installed'));
    await act(async () => { fireEvent.click(within(oauthRow()).getByRole('button', { name: 'Connect' })); });
    vi.mocked(getPlugin).mockRejectedValueOnce(new Error('Network disconnected'));
    await act(async () => { window.dispatchEvent(new Event('focus')); });
    expect(within(oauthRow()).getByRole('status')).toHaveTextContent('could not be checked');
    vi.mocked(getPlugin).mockResolvedValueOnce(detail(exampleAt('connected')));
    await act(async () => { window.dispatchEvent(new Event('focus')); });
    expect(screen.getByTestId('extension-oauth-connection')).toHaveAttribute('data-state', 'connected');
    expect(within(oauthRow()).queryByRole('status')).not.toBeInTheDocument();
    await act(async () => { window.dispatchEvent(new Event('focus')); });
    expect(getPlugin).toHaveBeenCalledTimes(3);
  });
});
