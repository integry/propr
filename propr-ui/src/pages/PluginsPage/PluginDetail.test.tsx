import { act, fireEvent, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  approvePlugin, disconnectPluginOAuth, getPlugin, installPlugin, PluginApiError, setPluginConnection, setPluginEnabled, setPluginRepositories, startPluginOAuth, uninstallPlugin,
  type PluginView,
} from '../../api/pluginsApi';
import { EXAMPLE_SETTINGS, exampleAt, examplePlugin, renderPluginsPage } from './pluginFixtures.testUtils';

vi.mock('../../api/pluginsApi', async importOriginal => ({
  ...(await importOriginal<object>()),
  getPluginActivity: vi.fn().mockResolvedValue({ health: { state: 'healthy', consecutiveFailures: 0, pauseAfterFailures: 10, lastError: null, lastErrorAt: null, degradedAt: null, pausedAt: null }, deliveries: [] }),
  getPlugin: vi.fn(), installPlugin: vi.fn(), approvePlugin: vi.fn(), setPluginConnection: vi.fn(), setPluginEnabled: vi.fn(),
  setPluginRepositories: vi.fn(), uninstallPlugin: vi.fn(), startPluginOAuth: vi.fn(), disconnectPluginOAuth: vi.fn(),
}));
vi.mock('../../api/proprApi', () => ({ getInstanceCatalog: vi.fn().mockResolvedValue({ agents: [], repositories: [{ name: 'acme/web' }, { name: 'acme/api' }] }) }));
vi.mock('../../api/extensionProfilesApi', () => ({
  getExtensionLibrary: vi.fn().mockResolvedValue({ oauth: { redirectUri: 'https://propr.example.com/api/instance/extensions/v1/oauth/callback', clientMetadataUrl: null, connections: {} } }),
}));

const detail = (plugin: PluginView) => ({ plugin: { ...plugin, audit: [] } });
const step = (title: string) => screen.getByRole('region', { name: new RegExp(`^\\d\\. ${title}`) });
const badge = () => screen.getAllByTestId('plugin-state')[0];
/** Opens a collapsed step (only the first step still to do starts expanded) and returns it. */
const expand = (title: string) => {
  const toggle = within(step(title)).getAllByRole('button')[0];
  if (toggle.getAttribute('aria-expanded') !== 'true') fireEvent.click(toggle);
  return step(title);
};
const onOff = () => within(expand('Enable')).getByRole('checkbox', { name: /Turn the plugin on/ });
/** Ticks or unticks the on/off checkbox, opening the Enable step first (outside the click's act, so it renders open). */
const toggleOnOff = async () => { const box = onOff(); await act(async () => { fireEvent.click(box); }); };
const open = async (plugin: PluginView) => {
  vi.mocked(getPlugin).mockResolvedValue(detail(plugin));
  renderPluginsPage('/plugins/example-pack');
  await screen.findByRole('heading', { level: 1, name: /Example pack/ });
};

describe('Plugin detail', () => {
  beforeEach(() => { vi.clearAllMocks(); });
  afterEach(() => { vi.restoreAllMocks(); });

  it('lists what the plugin adds and the permissions it asks for, with the steps in order', async () => {
    await open(examplePlugin());
    expect(screen.getAllByRole('region').filter(region => region.dataset.testid === 'plugin-step').map(region => region.getAttribute('aria-labelledby') && within(region).getAllByRole('button')[0].textContent))
      .toEqual(['1. InstallNextHide', '2. ConnectTo doShow', '3. ConfigureTo doShow', '4. EnableTo doShow', '5. Use itTo doShow']);
    const install = step('Install');
    const summary = within(install).getByText('What it adds', { selector: 'summary' });
    expect(summary.parentElement).not.toHaveAttribute('open');
    fireEvent.click(summary);
    expect(summary.parentElement).toHaveAttribute('open');
    expect(within(install).getByRole('list', { name: 'What it adds' })).toHaveTextContent('Runs 1 local server inside the task container');
    expect(within(install).getByRole('list', { name: 'Permissions' })).toHaveTextContent('tasks.read: Read tasks and their status');
    expect(screen.getByRole('link', { name: 'Homepage' })).toHaveAttribute('href', 'https://github.com/integry/propr/tree/main/packages/plugins/example-pack');
    expect(badge()).toHaveTextContent('Not installed');
  });

  it('puts installation after permissions and before optional manifest detail, with deployment conditions visible', async () => {
    const base = examplePlugin();
    await open({ ...base, manifest: {
      ...base.manifest!, id: 'vercel', homepage: 'https://github.com/integry/propr/tree/main/packages/plugins/vercel',
      description: 'Full manifest details; production only when allowed.',
      contributes: { ...base.manifest!.contributes, mcpServers: [] },
    } });
    expect(screen.getByText('Request a pull request preview on Vercel with a comment.')).toBeVisible();
    expect(screen.getByRole('link', { name: 'Setup guide' })).toHaveAttribute('href', 'https://github.com/integry/propr/tree/main/packages/plugins/vercel');
    expect(screen.getByText(/Production requests require an administrator to enable them/)).toBeVisible();
    const install = step('Install');
    const action = within(install).getByRole('button', { name: 'Install' });
    const details = within(install).getByText('What it adds', { selector: 'summary' });
    const permissions = within(install).getByRole('list', { name: 'Permissions' });
    expect(permissions.compareDocumentPosition(action) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(action.compareDocumentPosition(details) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(details.parentElement).not.toHaveAttribute('open');
    fireEvent.click(details);
    expect(within(install).getByText(/Full manifest details/)).toBeVisible();
    expect(within(install).getByText('Installation does not enable the plugin.')).toBeVisible();
  });

  it('shows the bundled Notion cube and inline attribution on a directly loaded detail', async () => {
    const base = examplePlugin();
    vi.mocked(getPlugin).mockResolvedValue(detail({ ...base, id: 'notion', manifest: { ...base.manifest!, id: 'notion', name: 'Notion', category: 'context' } }));
    renderPluginsPage('/plugins/notion');
    await screen.findByRole('heading', { level: 1, name: /Notion/ });
    const mark = screen.getByTestId('plugin-mark');
    expect(mark).toHaveAttribute('data-brand', 'notion');
    expect(mark.querySelector('img')).toHaveAttribute('alt', '');
    expect(screen.queryByRole('img', { name: 'Made for Notion' })).not.toBeInTheDocument();
    expect(screen.getByText('Notion and the Notion logo are trademarks of Notion Labs, Inc., and are used here with permission.')).toBeVisible();
    expect(screen.queryByText(/^Vercel, the Vercel design,/)).not.toBeInTheDocument();
  });

  it('blocks Install until the secret-variable acknowledgement naming the package, version and variables is ticked', async () => {
    await open(examplePlugin());
    const install = step('Install');
    const button = within(install).getByRole('button', { name: 'Install' });
    expect(button).toBeDisabled();
    const acknowledgement = within(install).getByTestId('plugin-secret-acknowledgement');
    expect(acknowledgement).toHaveTextContent('propr-fixture-mcp');
    expect(acknowledgement).toHaveTextContent('1.0.0');
    const checkbox = within(acknowledgement).getByRole('checkbox', { name: /propr-fixture-mcp@1\.0\.0 receives the secret variable FIXTURE_TOKEN/ });
    vi.mocked(installPlugin).mockResolvedValue({ plugin: exampleAt('installed') });
    fireEvent.click(checkbox);
    expect(button).toBeEnabled();
    await act(async () => { fireEvent.click(button); });
    expect(installPlugin).toHaveBeenCalledWith('example-pack', ['example-local']);
    expect(badge()).toHaveTextContent('Needs connection');
    expect(screen.getByText('Installed. Connect it, then enable it.')).toHaveAttribute('role', 'status');
  });

  it('blocks the enabled checkbox with the reason while a required connection is missing', async () => {
    await open(exampleAt('installed'));
    const enable = expand('Enable');
    expect(onOff()).toBeDisabled();
    expect(within(enable).getByRole('status')).toHaveTextContent('Connection Example API token (example-token) is not set');
  });

  it('stores a write-only token, then enables, disables and limits the plugin', async () => {
    await open(exampleAt('installed'));
    const connect = step('Connect');
    const token = within(connect).getAllByTestId('plugin-connection')[1];
    expect(within(token).getByRole('link', { name: 'How to get it' })).toHaveAttribute('href', 'https://example.com/docs/tokens');
    const field = within(token).getByLabelText('Example API token');
    expect(field.tagName).toBe('TEXTAREA');
    vi.mocked(setPluginConnection).mockResolvedValue({ plugin: exampleAt('connected') });
    fireEvent.change(field, { target: { value: 'tok_123' } });
    await act(async () => { fireEvent.click(within(token).getByRole('button', { name: 'Save' })); });
    expect(setPluginConnection).toHaveBeenCalledWith('example-pack', 'example-token', 'tok_123');
    expect(within(expand('Connect')).getAllByTestId('plugin-connection')[1]).toHaveTextContent('Stored by administrator 42');
    expect(within(expand('Connect')).getByLabelText('Replace Example API token')).toHaveValue('');
    expect(badge()).toHaveTextContent('Off');

    vi.mocked(setPluginRepositories).mockResolvedValue({ plugin: exampleAt('connected', ['acme/web']) });
    fireEvent.click(await within(expand('Configure')).findByRole('checkbox', { name: 'acme/web' }));
    await act(async () => { fireEvent.click(within(expand('Configure')).getByRole('button', { name: 'Save repositories' })); });
    expect(setPluginRepositories).toHaveBeenCalledWith('example-pack', ['acme/web']);
    expect(screen.getByTestId('plugin-repository-limit')).toHaveTextContent('Limited to acme/web.');

    vi.mocked(setPluginEnabled).mockResolvedValueOnce({ plugin: exampleAt('enabled', ['acme/web']) });
    await toggleOnOff();
    expect(setPluginEnabled).toHaveBeenLastCalledWith('example-pack', true);
    expect(badge()).toHaveTextContent('Enabled');
    expect(screen.getByTestId('plugin-contributions')).toHaveTextContent('MCP server example-remote · Active');
    expect(screen.getByTestId('plugin-command-example-notes')).toHaveTextContent('Command /example-notes · Write release notes for the work so far · in pull request and issue comments · Active');
    expect(within(screen.getByTestId('plugin-contributions')).getAllByRole('link', { name: 'Skills & MCP servers' })[0]).toHaveAttribute('href', '/settings?tab=agent-extensions');

    vi.mocked(setPluginEnabled).mockResolvedValueOnce({ plugin: exampleAt('connected', ['acme/web']) });
    await toggleOnOff();
    expect(setPluginEnabled).toHaveBeenLastCalledWith('example-pack', false);
    expect(badge()).toHaveTextContent('Off');
  });

  it('connects and disconnects an OAuth connection through the shared sign-in component', async () => {
    const tab = { opener: {}, location: { href: '' }, close: vi.fn() };
    vi.spyOn(window, 'open').mockReturnValue(tab as unknown as Window);
    await open(exampleAt('installed'));
    const oauth = within(expand('Connect')).getAllByTestId('plugin-connection')[0];
    vi.mocked(startPluginOAuth).mockResolvedValue({ authorizationUrl: 'https://auth.example.com/authorize?x=1', server: 'example-remote' });
    await act(async () => { fireEvent.click(await within(oauth).findByRole('button', { name: 'Connect' })); });
    expect(startPluginOAuth).toHaveBeenCalledWith('example-pack', 'example-account');
    expect(tab.opener).toBeNull();
    expect(tab.location.href).toBe('https://auth.example.com/authorize?x=1');

    vi.mocked(getPlugin).mockResolvedValue(detail(exampleAt('connected')));
    await act(async () => { window.dispatchEvent(new Event('focus')); });
    const connected = within(expand('Connect')).getAllByTestId('plugin-connection')[0];
    expect(within(connected).getByTestId('extension-oauth-connection')).toHaveAttribute('data-state', 'connected');
    expect(within(connected).getByText('Granted scopes: not available in this view')).toBeInTheDocument();
    expect(within(connected).queryByText(/none reported/i)).not.toBeInTheDocument();

    vi.mocked(disconnectPluginOAuth).mockResolvedValue({ plugin: exampleAt('installed') });
    fireEvent.click(within(connected).getByRole('button', { name: 'Disconnect' }));
    await act(async () => { fireEvent.click(within(connected).getByRole('button', { name: 'Disconnect' })); });
    expect(disconnectPluginOAuth).toHaveBeenCalledWith('example-pack', 'example-account');
  });

  it('keeps a confirmed disable when an older background read of the enabled plugin answers later', async () => {
    vi.spyOn(window, 'open').mockReturnValue({ opener: {}, location: { href: '' }, close: vi.fn() } as unknown as Window);
    await open(exampleAt('enabled'));
    vi.mocked(startPluginOAuth).mockResolvedValue({ authorizationUrl: 'https://auth.example.com/authorize', server: 'example-remote' });
    const oauth = within(expand('Connect')).getAllByTestId('plugin-connection')[0];
    await act(async () => { fireEvent.click(await within(oauth).findByRole('button', { name: 'Reconnect' })); });

    let answerRead: (value: ReturnType<typeof detail>) => void = () => {};
    vi.mocked(getPlugin).mockImplementationOnce(() => new Promise(resolve => { answerRead = resolve; }));
    await act(async () => { window.dispatchEvent(new Event('focus')); });
    expect(getPlugin).toHaveBeenCalledTimes(2);

    vi.mocked(setPluginEnabled).mockResolvedValueOnce({ plugin: exampleAt('connected') });
    await toggleOnOff();
    expect(setPluginEnabled).toHaveBeenLastCalledWith('example-pack', false);
    expect(badge()).toHaveTextContent('Off');

    await act(async () => { answerRead(detail(exampleAt('enabled'))); });
    expect(badge()).toHaveTextContent('Off');
    expect(onOff()).not.toBeChecked();
    expect(screen.getByText('Disabled. Its settings and connections are kept.')).toHaveAttribute('role', 'status');
  });

  it('drops a read that answers during a mutation and holds the OAuth controls until the mutation returns', async () => {
    vi.spyOn(window, 'open').mockReturnValue({ opener: {}, location: { href: '' }, close: vi.fn() } as unknown as Window);
    await open(exampleAt('enabled'));
    vi.mocked(startPluginOAuth).mockResolvedValue({ authorizationUrl: 'https://auth.example.com/authorize', server: 'example-remote' });
    const oauth = () => within(expand('Connect')).getAllByTestId('plugin-connection')[0];
    await act(async () => { fireEvent.click(await within(oauth()).findByRole('button', { name: 'Reconnect' })); });

    let answerDisable: (value: { plugin: PluginView }) => void = () => {};
    vi.mocked(setPluginEnabled).mockImplementationOnce(() => new Promise(resolve => { answerDisable = resolve; }));
    await toggleOnOff();
    expect(within(oauth()).getByRole('button', { name: 'Disconnect' })).toBeDisabled();
    expect(within(oauth()).getByRole('button', { name: 'Reconnect' })).toBeDisabled();

    vi.mocked(getPlugin).mockResolvedValueOnce(detail(exampleAt('enabled')));
    await act(async () => { window.dispatchEvent(new Event('focus')); });
    await act(async () => { answerDisable({ plugin: exampleAt('connected') }); });
    expect(badge()).toHaveTextContent('Off');
    expect(within(oauth()).getByRole('button', { name: 'Disconnect' })).toBeEnabled();
    expect(disconnectPluginOAuth).not.toHaveBeenCalled();
  });

  it('reads the plugin again after a refused action', async () => {
    await open(exampleAt('connected'));
    vi.mocked(getPlugin).mockResolvedValueOnce(detail(exampleAt('enabled')));
    vi.mocked(setPluginEnabled).mockRejectedValueOnce(new PluginApiError(409, 'Already enabled elsewhere'));
    await toggleOnOff();
    expect(screen.getByRole('alert')).toHaveTextContent('Already enabled elsewhere');
    expect(getPlugin).toHaveBeenCalledTimes(2);
    expect(badge()).toHaveTextContent('Enabled');
  });

  it('lists what uninstall removes and shows the API refusal text', async () => {
    await open(exampleAt('connected'));
    fireEvent.click(screen.getByRole('button', { name: 'Uninstall…' }));
    const confirm = screen.getByTestId('plugin-uninstall-confirm');
    expect(confirm).toHaveTextContent('Connection Example API token and its stored credential');
    expect(confirm).toHaveTextContent('MCP server example-local from Skills & MCP servers');
    expect(confirm).toHaveTextContent('Skill example-notes from Skills & MCP servers');
    expect(confirm).toHaveTextContent('Automation template example-weekly-digest');
    const refusal = 'Automations add items of plugin example-pack explicitly; remove them from "Weekly digest" (example-remote) before uninstalling';
    vi.mocked(uninstallPlugin).mockRejectedValueOnce(new PluginApiError(409, refusal));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Uninstall Example pack' })); });
    expect(screen.getByTestId('plugin-uninstall-error')).toHaveTextContent(refusal);
    expect(badge()).toHaveTextContent('Off');

    vi.mocked(uninstallPlugin).mockResolvedValueOnce({ plugin: examplePlugin() });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Uninstall Example pack' })); });
    expect(uninstallPlugin).toHaveBeenLastCalledWith('example-pack');
    expect(badge()).toHaveTextContent('Not installed');
    expect(within(step('Install')).getByRole('button', { name: 'Install' })).toBeInTheDocument();
  });

  it('requires fresh secret consent and a new confirmation after uninstalling and reinstalling in place', async () => {
    await open(examplePlugin());
    const install = () => within(step('Install')).getByRole('button', { name: 'Install' });
    const checkbox = () => within(step('Install')).getByRole('checkbox', { name: /propr-fixture-mcp@1\.0\.0 receives/ });
    fireEvent.click(checkbox());
    vi.mocked(installPlugin).mockResolvedValue({ plugin: exampleAt('installed') });
    await act(async () => { fireEvent.click(install()); });
    fireEvent.click(screen.getByRole('button', { name: 'Uninstall…' }));
    vi.mocked(uninstallPlugin).mockResolvedValue({ plugin: examplePlugin() });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Uninstall Example pack' })); });

    expect(checkbox()).not.toBeChecked();
    expect(install()).toBeDisabled();
    fireEvent.click(checkbox());
    await act(async () => { fireEvent.click(install()); });
    expect(screen.queryByTestId('plugin-uninstall-confirm')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Uninstall…' })).toBeVisible();
    expect(uninstallPlugin).toHaveBeenCalledTimes(1);
  });

  it('keeps uninstall confirmation only for the installation it was opened for', async () => {
    const installed = exampleAt('connected');
    vi.spyOn(window, 'open').mockReturnValue({ opener: {}, location: { href: '' }, close: vi.fn() } as unknown as Window);
    await open(installed);
    vi.mocked(startPluginOAuth).mockResolvedValue({ authorizationUrl: 'https://auth.example.com/authorize', server: 'example-remote' });
    const connect = within(step('Connect')).getAllByRole('button')[0];
    if (connect.getAttribute('aria-expanded') === 'false') fireEvent.click(connect);
    const oauth = within(step('Connect')).getAllByTestId('plugin-connection')[0];
    await act(async () => { fireEvent.click(await within(oauth).findByRole('button', { name: 'Reconnect' })); });
    fireEvent.click(screen.getByRole('button', { name: 'Uninstall…' }));

    const refreshAt = async (installedAt: number) => {
      vi.mocked(getPlugin).mockResolvedValueOnce(detail({
        ...installed, installation: { ...installed.installation!, installedAt, updatedAt: installedAt + 1 },
      }));
      await act(async () => { window.dispatchEvent(new Event('focus')); });
    };
    await refreshAt(installed.installation!.installedAt);
    expect(screen.getByTestId('plugin-uninstall-confirm')).toBeVisible();

    await refreshAt(installed.installation!.installedAt + 2);
    expect(getPlugin).toHaveBeenCalledTimes(3);
    expect(screen.queryByTestId('plugin-uninstall-confirm')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Uninstall…' })).toBeVisible();
    expect(uninstallPlugin).not.toHaveBeenCalled();
  });

  it('shows the error when an action is refused and when the plugin cannot be read', async () => {
    await open(exampleAt('connected'));
    vi.mocked(setPluginEnabled).mockRejectedValue(new PluginApiError(409, 'The plugin cannot be enabled: Required setting Verbosity (verbosity) is missing'));
    await toggleOnOff();
    expect(screen.getByRole('alert')).toHaveTextContent('Required setting Verbosity (verbosity) is missing');
  });

  it('shows the read refusal when the plugin cannot be loaded', async () => {
    vi.mocked(getPlugin).mockRejectedValue(new PluginApiError(404, 'Plugin not found'));
    renderPluginsPage('/plugins/missing');
    expect(await screen.findByRole('alert')).toHaveTextContent('Plugin not found');
    expect(screen.getByRole('link', { name: /All plugins/ })).toHaveAttribute('href', '/plugins');
  });

  it('asks for approval of an upgrade before its new acknowledgement is recorded', async () => {
    const installed = exampleAt('connected');
    await open({ ...installed, needsApproval: true, pendingPermissions: ['tasks.read'], pendingAcknowledgements: [{ server: 'example-local', package: 'propr-fixture-mcp', version: '1.1.0', secretEnv: ['FIXTURE_TOKEN'] }] });
    expect(badge()).toHaveTextContent('Needs approval');
    const approval = screen.getByTestId('plugin-approval');
    expect(approval).toHaveTextContent('tasks.read: Read tasks and their status');
    expect(within(approval).getByRole('button', { name: 'Approve' })).toBeDisabled();
    fireEvent.click(within(approval).getByRole('checkbox', { name: /propr-fixture-mcp@1\.1\.0/ }));
    expect(within(approval).getByRole('button', { name: 'Approve' })).toBeEnabled();
  });

  it('clears a ticked approval when a refresh after sign-in changes the package version or variables of that server', async () => {
    vi.spyOn(window, 'open').mockReturnValue({ opener: {}, location: { href: '' }, close: vi.fn() } as unknown as Window);
    const pending = (version: string, secretEnv: string[]): PluginView => ({
      ...exampleAt('connected'), needsApproval: true, pendingAcknowledgements: [{ server: 'example-local', package: 'propr-fixture-mcp', version, secretEnv }],
    });
    await open(pending('1.1.0', ['FIXTURE_TOKEN']));
    const approval = () => screen.getByTestId('plugin-approval');
    fireEvent.click(within(approval()).getByRole('checkbox', { name: /propr-fixture-mcp@1\.1\.0/ }));
    expect(within(approval()).getByRole('button', { name: 'Approve' })).toBeEnabled();

    vi.mocked(startPluginOAuth).mockResolvedValue({ authorizationUrl: 'https://auth.example.com/authorize', server: 'example-remote' });
    const oauth = within(expand('Connect')).getAllByTestId('plugin-connection')[0];
    await act(async () => { fireEvent.click(await within(oauth).findByRole('button', { name: 'Reconnect' })); });
    vi.mocked(getPlugin).mockResolvedValueOnce(detail(pending('1.2.0', ['FIXTURE_TOKEN'])));
    await act(async () => { window.dispatchEvent(new Event('focus')); });
    const upgraded = within(approval()).getByRole('checkbox', { name: /propr-fixture-mcp@1\.2\.0/ });
    expect(upgraded).not.toBeChecked();
    expect(within(approval()).getByRole('button', { name: 'Approve' })).toBeDisabled();

    fireEvent.click(upgraded);
    vi.mocked(getPlugin).mockResolvedValueOnce(detail(pending('1.2.0', ['FIXTURE_TOKEN', 'FIXTURE_SECRET'])));
    await act(async () => { window.dispatchEvent(new Event('focus')); });
    expect(within(approval()).getByRole('checkbox', { name: /FIXTURE_SECRET/ })).not.toBeChecked();
    expect(within(approval()).getByRole('button', { name: 'Approve' })).toBeDisabled();

    fireEvent.click(within(approval()).getByRole('checkbox', { name: /FIXTURE_SECRET/ }));
    vi.mocked(approvePlugin).mockResolvedValueOnce({ plugin: exampleAt('connected') });
    await act(async () => { fireEvent.click(within(approval()).getByRole('button', { name: 'Approve' })); });
    expect(approvePlugin).toHaveBeenCalledTimes(1);
    expect(approvePlugin).toHaveBeenCalledWith('example-pack', ['example-local']);
  });

  it.each([
    ['a list', 'owners', { type: 'array' as const, items: { type: 'string' as const }, label: 'Owners' }, 'Add entry to Owners'],
    ['a repository map', 'teams', { type: 'object' as const, format: 'repository-map' as const, additionalProperties: { type: 'string' as const }, label: 'Team per repository' }, 'Add repository to Team per repository'],
  ])('shows %s setting that a refresh after sign-in adds to the schema while the saved settings stay the same', async (_kind, key, setting, add) => {
    vi.spyOn(window, 'open').mockReturnValue({ opener: {}, location: { href: '' }, close: vi.fn() } as unknown as Window);
    await open(exampleAt('connected'));
    fireEvent.change(within(expand('Configure')).getByLabelText('Greeting'), { target: { value: 'hey' } });
    vi.mocked(startPluginOAuth).mockResolvedValue({ authorizationUrl: 'https://auth.example.com/authorize', server: 'example-remote' });
    const oauth = within(expand('Connect')).getAllByTestId('plugin-connection')[0];
    await act(async () => { fireEvent.click(await within(oauth).findByRole('button', { name: 'Reconnect' })); });
    const upgraded = exampleAt('connected');
    const schema = upgraded.manifest!.settings as unknown as typeof EXAMPLE_SETTINGS;
    upgraded.manifest = { ...upgraded.manifest!, settings: { ...schema, properties: { ...schema.properties, [key]: setting } } as never };
    vi.mocked(getPlugin).mockResolvedValueOnce(detail(upgraded));
    await act(async () => { window.dispatchEvent(new Event('focus')); });
    const field = within(expand('Configure')).getAllByTestId('plugin-setting').find(element => element.dataset.setting === key)!;
    expect(within(field).getByTestId('plugin-setting-state')).toHaveTextContent('Not set.');
    expect(within(field).getByRole('button', { name: add })).toBeEnabled();
    // The form starts afresh from the saved settings under the new schema.
    expect(within(expand('Configure')).getByLabelText('Greeting')).toHaveValue('hello');
  });

  it('clears a ticked install acknowledgement when the plugin read after a refusal changes that server', async () => {
    await open(examplePlugin());
    const install = () => step('Install');
    fireEvent.click(within(install()).getByRole('checkbox', { name: /propr-fixture-mcp@1\.0\.0/ }));
    const changed = examplePlugin();
    const servers = changed.manifest!.contributes.mcpServers.map(server => (server.kind === 'package' ? { ...server, version: '1.0.1' } : server));
    changed.manifest = { ...changed.manifest!, contributes: { ...changed.manifest!.contributes, mcpServers: servers } };
    vi.mocked(getPlugin).mockResolvedValueOnce(detail(changed));
    vi.mocked(installPlugin).mockRejectedValueOnce(new PluginApiError(409, 'The plugin manifest changed'));
    await act(async () => { fireEvent.click(within(install()).getByRole('button', { name: 'Install' })); });
    expect(installPlugin).toHaveBeenCalledWith('example-pack', ['example-local']);
    expect(within(install()).getByRole('checkbox', { name: /propr-fixture-mcp@1\.0\.1/ })).not.toBeChecked();
    expect(within(install()).getByRole('button', { name: 'Install' })).toBeDisabled();
  });
});
