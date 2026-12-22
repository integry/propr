import { SLACK_SETUP } from '@propr/shared';
import { pluginBadge } from './pluginUi';
import { pluginStepStatuses } from './pluginSteps';
import { act, fireEvent, renderHook, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getPlugin, getPluginWebhooks, setPluginConnection, setPluginEnabled, uninstallPlugin, type PluginView } from '../../api/pluginsApi';
import { getRunnersStatus } from '../../api/runnersApi';
import { runnerFixture } from '../SettingsPage/runners/runnersFixtures.testUtils';
import { exampleAt, renderPluginsPage, runnerPluginAt } from './pluginFixtures.testUtils';
import { usePluginRunners } from './usePluginRunners';

vi.mock('../../api/pluginsApi', async importOriginal => ({
  ...(await importOriginal<object>()),
  getPluginActivity: vi.fn().mockResolvedValue({ health: { state: 'healthy', consecutiveFailures: 0, pauseAfterFailures: 10, lastError: null, lastErrorAt: null, degradedAt: null, pausedAt: null }, deliveries: [] }),
  getPlugin: vi.fn(), getPluginWebhooks: vi.fn(), setPluginConnection: vi.fn(), setPluginEnabled: vi.fn(), uninstallPlugin: vi.fn(),
}));
vi.mock('../../api/runnersApi', async importOriginal => ({ ...(await importOriginal<object>()), getRunnersStatus: vi.fn() }));
vi.mock('../../api/proprApi', () => ({ getInstanceCatalog: vi.fn().mockResolvedValue({ agents: [], repositories: [{ name: 'acme/web' }] }) }));
vi.mock('../../api/extensionProfilesApi', () => ({
  getExtensionLibrary: vi.fn().mockResolvedValue({ oauth: { redirectUri: 'https://propr.example.com/api/instance/extensions/v1/oauth/callback', clientMetadataUrl: null, connections: {} } }),
}));

const step = (title: string) => screen.getByRole('region', { name: new RegExp(`^\\d\\. ${title}`) });
const toggle = (title: string) => within(step(title)).getAllByRole('button')[0];
const progress = () => within(screen.getByRole('navigation', { name: 'Setup progress' })).getAllByRole('button');
const open = async (plugin: PluginView, name: RegExp) => {
  vi.mocked(getPlugin).mockResolvedValue({ plugin: { ...plugin, audit: [] } });
  renderPluginsPage(`/plugins/${plugin.id}`);
  await screen.findByRole('heading', { level: 1, name });
};
const status = (runners: ReturnType<typeof runnerFixture>[]) => ({ asOf: '2026-12-15T10:00:00.000Z', runners, providerTypes: [], atLimitAlertSeconds: 300 });
const cloudRunner = (id: string, usedBy: string[], plugin = 'cloud-machines', provider = 'machine') => runnerFixture({
  id, name: id, kind: 'plugin', connection: 'not_applicable', usedBy,
  provider: { plugin, provider, mode: 'ephemeral', maxMachines: 2, minWarm: 0, runsPerMachine: 1, idleSeconds: 0, joinTimeoutSeconds: 300, settings: {} },
});

describe('Plugin setup steps', () => {
  beforeEach(() => { vi.clearAllMocks(); });
  afterEach(() => { vi.restoreAllMocks(); });

  it('collapses done steps to a summary and expands and highlights the first step still to do', async () => {
    await open(exampleAt('installed'), /Example pack/);
    expect(toggle('Install')).toHaveAttribute('aria-expanded', 'false');
    expect(within(step('Install')).getByTestId('plugin-step-summary')).toHaveTextContent('Version 0.1.0 installed by administrator 42');
    expect(within(step('Install')).queryByRole('list', { name: 'What it adds' })).toBeNull();

    expect(step('Connect')).toHaveAttribute('data-current', 'true');
    expect(toggle('Connect')).toHaveAttribute('aria-expanded', 'true');
    expect(toggle('Connect')).toHaveTextContent('Next');
    expect(within(step('Connect')).getAllByTestId('plugin-connection')).toHaveLength(2);
    expect(screen.getByTestId('plugin-next-step')).toHaveTextContent('Next: 2. Connect. Set Example account and Example API token.');

    // The progress row: five steps, Connect marked as the current one.
    expect(progress().map(button => button.getAttribute('aria-label'))).toEqual(['1. Install: done', '2. Connect: next', '3. Configure: done', '4. Enable: to do', '5. Use it: to do']);
    expect(progress()[1]).toHaveAttribute('aria-current', 'step');
    expect(progress().filter(button => button.hasAttribute('aria-current'))).toHaveLength(1);

    // A done step expands on demand, and shows what it adds again.
    fireEvent.click(toggle('Install'));
    expect(toggle('Install')).toHaveAttribute('aria-expanded', 'true');
    expect(within(step('Install')).getByRole('list', { name: 'What it adds' })).toHaveTextContent('Runs 1 local server inside the task container');
    fireEvent.click(toggle('Install'));
    expect(toggle('Install')).toHaveAttribute('aria-expanded', 'false');

    // The progress row opens a step and moves focus to it.
    vi.useFakeTimers();
    try {
      fireEvent.click(progress()[3]);
      act(() => { vi.runAllTimers(); });
    } finally { vi.useRealTimers(); }
    expect(toggle('Enable')).toHaveAttribute('aria-expanded', 'true');
    expect(toggle('Enable')).toHaveFocus();
  });

  it('moves on to the next step when the current one is done, without stealing focus on page load', async () => {
    await open(exampleAt('installed'), /Example pack/);
    expect(document.activeElement).toBe(document.body);
    const token = within(step('Connect')).getAllByTestId('plugin-connection')[1];
    fireEvent.change(within(token).getByLabelText('Example API token'), { target: { value: 'tok_123' } });
    const save = within(token).getByRole('button', { name: 'Save' });
    save.focus();
    vi.mocked(setPluginConnection).mockResolvedValue({ plugin: exampleAt('connected') });
    await act(async () => { fireEvent.click(save); });
    // Connect collapses to its summary; Enable (Configure is already done) opens and takes the focus the Save button lost.
    expect(toggle('Connect')).toHaveAttribute('aria-expanded', 'false');
    expect(within(step('Connect')).getByTestId('plugin-step-summary')).toHaveTextContent('2 connections set.');
    expect(step('Enable')).toHaveAttribute('data-current', 'true');
    expect(toggle('Enable')).toHaveAttribute('aria-expanded', 'true');
    expect(toggle('Enable')).toHaveFocus();
  });

  it('returns lost focus to the finished Enable toggle when there is no next step', async () => {
    await open(exampleAt('connected'), /Example pack/);
    const control = within(step('Enable')).getByRole('checkbox', { name: /Turn the plugin on/ });
    control.focus();
    expect(control).toHaveFocus();
    vi.mocked(setPluginEnabled).mockResolvedValueOnce({ plugin: exampleAt('enabled') });

    await act(async () => { fireEvent.click(control); control.blur(); });
    expect(screen.getByTestId('plugin-next-step')).toHaveTextContent(/^Set up\./);
    expect(toggle('Enable')).toHaveAttribute('aria-expanded', 'false');
    expect(toggle('Enable')).toHaveFocus();
  });

  it('keeps focus outside the wizard when a pending Enable action finishes', async () => {
    await open(exampleAt('connected'), /Example pack/);
    let resolveEnable: (value: { plugin: PluginView }) => void = () => {};
    vi.mocked(setPluginEnabled).mockImplementationOnce(() => new Promise(resolve => { resolveEnable = resolve; }));
    const control = within(step('Enable')).getByRole('checkbox', { name: /Turn the plugin on/ });
    control.focus();
    fireEvent.click(control);

    const back = screen.getByRole('link', { name: 'All plugins' });
    back.focus();
    await act(async () => { resolveEnable({ plugin: exampleAt('enabled') }); });
    expect(toggle('Enable')).toHaveAttribute('aria-expanded', 'false');
    expect(back).toHaveFocus();
  });

  it('shows Enabled once: in the header badge, not again in the Enable step', async () => {
    await open(exampleAt('enabled'), /Example pack/);
    // Every step is done, so every step starts collapsed.
    expect(screen.getAllByTestId('plugin-step').every(element => element.dataset.expanded === 'false')).toBe(true);
    fireEvent.click(toggle('Enable'));
    expect(within(step('Enable')).getByRole('checkbox', { name: /Turn the plugin on/ })).toBeChecked();
    const shown = screen.getAllByText((_text, element) => Boolean(element && element.children.length === 0 && /\bEnabled\b/.test(element.textContent ?? '')));
    expect(shown).toEqual([screen.getByTestId('plugin-state')]);
    expect(screen.getByTestId('plugin-state')).toHaveTextContent('Enabled');
    // The header says it is set up, with what to do with it.
    expect(screen.getByTestId('plugin-next-step')).toHaveTextContent('Set up. Its MCP servers and skills apply to runs automatically. Comment /example-notes in pull request and issue comments.');
  });

  it('asks for a runner of the plugin\'s type, linked to Settings → Runners, while no runner uses it', async () => {
    vi.mocked(getRunnersStatus).mockResolvedValue(status([
      cloudRunner('other-pool', ['claude'], 'other-plugin'),
      cloudRunner('retired-pool', ['claude'], 'cloud-machines', 'retired-machine'),
    ]));
    await open(runnerPluginAt('enabled'), /Cloud Machines/);
    const use = step('Use it');
    expect(use).toHaveAttribute('data-current', 'true');
    await waitFor(() => expect(within(use).getByTestId('plugin-runner-use')).toHaveTextContent('No runner uses this plugin yet. Create one in Settings → Runners.'));
    expect(within(use).getByTestId('plugin-use-runners')).toHaveTextContent('Create a runner of type Cloud Machine in Settings → Runners.');
    expect(within(use).getByRole('link', { name: 'Settings → Runners' })).toHaveAttribute('href', '/settings?tab=runners');
    expect(within(use).getByRole('link', { name: 'Settings → AI models & reasoning' })).toHaveAttribute('href', '/settings?tab=models');
    expect(screen.getByTestId('plugin-next-step')).toHaveTextContent('Next: 5. Use it. No runner uses this plugin yet.');
    // Enabled and every earlier step done, but the plugin is not in use: the progress row still points at Use it.
    expect(progress()[4]).toHaveAttribute('aria-current', 'step');
    expect(screen.getByTestId('plugin-state')).toHaveTextContent('Enabled');
  });

  it('uses the current normalized provider IDs even when the manifest changes during a status read', async () => {
    const plugin = runnerPluginAt('enabled');
    let response: (value: ReturnType<typeof status>) => void = () => {};
    vi.mocked(getRunnersStatus).mockImplementationOnce(() => new Promise(resolve => { response = resolve; }));
    const { result, rerender } = renderHook(({ plugin }: { plugin: PluginView }) => usePluginRunners(plugin), { initialProps: { plugin } });
    const manifest = plugin.manifest!;
    const [oldProvider] = manifest.contributes.runnerProviders!;
    const updated = { ...plugin, manifest: {
      ...manifest, contributes: { ...manifest.contributes, runnerProviders: [{ ...oldProvider, id: 'renewed-machine' }] },
    } };
    rerender({ plugin: updated });
    await act(async () => { response(status([
      cloudRunner('retired-pool', ['claude']),
      cloudRunner('current-pool', ['codex'], ' cloud-machines ', ' renewed-machine '),
      cloudRunner('wrong-case', ['claude'], 'cloud-machines', 'Renewed-Machine'),
      cloudRunner('other-plugin-pool', ['claude'], 'other-plugin', 'renewed-machine'),
    ])); });
    expect(result.current.runners?.map(runner => runner.id)).toEqual(['current-pool']);
    rerender({ plugin });
    expect(result.current.runners?.map(runner => runner.id)).toEqual(['retired-pool']);
    expect(getRunnersStatus).toHaveBeenCalledTimes(1);
  });

  it('counts the runners of the plugin and says whether an enabled agent lists them', async () => {
    vi.mocked(getRunnersStatus).mockResolvedValueOnce(status([cloudRunner('cloud-a', [])]));
    await open(runnerPluginAt('enabled'), /Cloud Machines/);
    await waitFor(() => expect(within(step('Use it')).getByTestId('plugin-runner-use')).toHaveTextContent('1 runner uses this plugin, but no enabled agent lists it yet.'));
    expect(within(step('Use it')).getByTestId('plugin-runner')).toHaveTextContent('cloud-a · no enabled agent lists it');

    // Back from the settings tab: the runners are read again.
    vi.mocked(getRunnersStatus).mockResolvedValueOnce(status([cloudRunner('cloud-a', ['claude']), cloudRunner('cloud-b', ['claude', 'codex'])]));
    await act(async () => { window.dispatchEvent(new Event('focus')); });
    await waitFor(() => expect(step('Use it')).toHaveAttribute('data-done', 'true'));
    expect(within(step('Use it')).getByTestId('plugin-step-summary')).toHaveTextContent('2 runners use this plugin, listed by 2 agents: claude, codex.');
    expect(screen.getByTestId('plugin-next-step')).toHaveTextContent('Set up. 2 runners use this plugin');
  });

  it('does not read the runners for a plugin without a runner type', async () => {
    await open(exampleAt('enabled'), /Example pack/);
    expect(getRunnersStatus).not.toHaveBeenCalled();
  });

  it('keeps Use it open until an enabled runner is listed by an enabled agent', async () => {
    const disabled = { ...cloudRunner('disabled-pool', ['claude']), enabled: false, health: 'disabled' as const };
    vi.mocked(getRunnersStatus).mockResolvedValueOnce(status([disabled]));
    await open(runnerPluginAt('enabled'), /Cloud Machines/);
    await waitFor(() => expect(screen.getByTestId('plugin-next-step')).toHaveTextContent('The runner for this plugin is disabled.'));
    expect(progress()[4]).toHaveAttribute('aria-current', 'step');
    expect(step('Use it')).toHaveAttribute('data-expanded', 'true');
    expect(within(step('Use it')).getByTestId('plugin-runner')).toHaveTextContent('disabled-pool · disabled · listed by claude');

    vi.mocked(getRunnersStatus).mockResolvedValueOnce(status([disabled, cloudRunner('enabled-pool', [])]));
    await act(async () => { window.dispatchEvent(new Event('focus')); });
    expect(screen.getByTestId('plugin-next-step')).toHaveTextContent('1 enabled runner uses this plugin, but no enabled agent lists it yet.');
    expect(progress()[4]).toHaveAttribute('aria-current', 'step');

    vi.mocked(getRunnersStatus).mockResolvedValueOnce(status([disabled, cloudRunner('enabled-pool', ['codex'])]));
    await act(async () => { window.dispatchEvent(new Event('focus')); });
    expect(step('Use it')).toHaveAttribute('data-done', 'true');
    expect(screen.getByTestId('plugin-next-step')).toHaveTextContent('Set up. 1 enabled runner uses this plugin, listed by 1 agent: codex.');
  });

  it('retains disable and uninstall for an unavailable installed plugin without setup progress', async () => {
    const removed = { ...exampleAt('enabled'), manifest: null, available: false, connections: [], contributions: undefined };
    await open(removed, /example-pack/);
    expect(screen.getByTestId('plugin-state')).toHaveTextContent('Degraded');
    expect(screen.queryByTestId('plugin-next-step')).toBeNull();
    expect(screen.queryByRole('navigation', { name: 'Setup progress' })).toBeNull();
    expect(screen.queryByTestId('plugin-step')).toBeNull();
    const disable = screen.getByRole('button', { name: 'Disable plugin' });
    vi.mocked(setPluginEnabled).mockResolvedValueOnce({ plugin: {
      ...removed, state: 'installed', installation: { ...removed.installation!, enabled: false },
    } });
    await act(async () => { fireEvent.click(disable); });
    expect(setPluginEnabled).toHaveBeenCalledWith('example-pack', false);
    expect(screen.queryByRole('button', { name: 'Disable plugin' })).toBeNull();
    expect(screen.queryByText(/in step 4/)).toBeNull();
    expect(screen.queryByRole('checkbox', { name: /Turn the plugin on/ })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Uninstall…' }));
    vi.mocked(uninstallPlugin).mockResolvedValueOnce({ plugin: { ...removed, state: 'available', installation: null } });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Uninstall example-pack' })); });
    expect(uninstallPlugin).toHaveBeenCalledWith('example-pack');
    expect(screen.queryByRole('region', { name: 'Uninstall' })).toBeNull();
    expect(screen.queryByText(/It can only be disabled or uninstalled|It can only be uninstalled/)).toBeNull();
  });

  it('hides Limit to repositories for a runner provider, and keeps it for a plugin whose contributions read it', async () => {
    vi.mocked(getRunnersStatus).mockResolvedValue(status([]));
    await open(runnerPluginAt('connected'), /Cloud Machines/);
    fireEvent.click(toggle('Configure'));
    const configure = step('Configure');
    expect(within(configure).getByTestId('plugin-settings-none')).toHaveTextContent('This plugin has no settings.');
    expect(within(configure).getByTestId('plugin-runner-settings-note')).toHaveTextContent('entered when you create the runner in Settings → Runners');
    expect(within(configure).queryByText(/Limit to repositories/)).toBeNull();
    expect(within(configure).queryByTestId('plugin-repository-limit')).toBeNull();
  });

  it('keeps a saved repository limit visible so it can be cleared, even when nothing reads it', async () => {
    vi.mocked(getRunnersStatus).mockResolvedValue(status([]));
    await open(runnerPluginAt('connected', ['acme/web']), /Cloud Machines/);
    fireEvent.click(toggle('Configure'));
    expect(within(step('Configure')).getByTestId('plugin-repository-limit')).toHaveTextContent('Limited to acme/web.');
  });

  it('shows Limit to repositories for a plugin with MCP servers, skills or commands', async () => {
    await open(exampleAt('connected'), /Example pack/);
    fireEvent.click(toggle('Configure'));
    expect(within(step('Configure')).getByTestId('plugin-repository-limit')).toHaveTextContent('Applies in all repositories.');
  });

  it('points a webhook plugin\'s Use it step at the webhook URLs in Connect', async () => {
    vi.mocked(getPluginWebhooks).mockResolvedValue({ webhooks: [], rejected: { count: 0, lastAt: null, lastReason: null }, keyCreatedAt: 1, keyCreatedBy: 'system' });
    const view = exampleAt('enabled');
    view.manifest = { ...view.manifest!, contributes: { ...view.manifest!.contributes, webhooks: [{ name: 'events', description: 'Example service events', scheme: 'hmac-sha256' }] } };
    await open(view, /Example pack/);
    fireEvent.click(toggle('Use it'));
    expect(toggle('Connect')).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(within(step('Use it')).getByRole('button', { name: 'Show webhook URLs' }));
    expect(toggle('Connect')).toHaveAttribute('aria-expanded', 'true');
    expect(await within(step('Connect')).findByRole('region', { name: 'Webhook URLs' })).toBeInTheDocument();
  });
});

it('does not advertise a broken Slack install as Set up and leaves it possible to disable', async () => {
  const view = exampleAt('enabled');
  const slack: PluginView = { ...view, id: 'slack', manifest: { ...view.manifest!, id: 'slack', name: 'Slack' },
    enableBlockers: [SLACK_SETUP.token, SLACK_SETUP.channel] };
  expect(pluginBadge(slack)).toBe('degraded');
  await open(slack, /Slack/);
  expect(screen.getByTestId('plugin-next-step')).not.toHaveTextContent('Set up.');
  expect(screen.getByTestId('plugin-next-step')).toHaveTextContent(SLACK_SETUP.token);
  fireEvent.click(toggle('Enable'));
  expect(screen.getByText('Slack setup needs attention:')).toBeVisible();
  expect(screen.getByRole('checkbox', { name: /Turn the plugin on/ })).toBeEnabled();
});

it('describes a configured Slack mentions-only install without implying outbound notifications', () => {
  const view = exampleAt('enabled');
  const slack: PluginView = { ...view, id: 'slack', installation: { ...view.installation!, settings: { ...view.installation!.settings, events: [] } } };
  const use = pluginStepStatuses(slack, { runners: [], error: '' }).find(step => step.key === 'use');
  expect(use?.summary).toBe('Receives Slack mentions. ProPR event notifications are off.');
});
