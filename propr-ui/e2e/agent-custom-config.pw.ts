import { expect, test, type Page } from '@playwright/test';
import { AGENT_DEFAULTS, AGENT_TYPES, type AgentExecutionRuntimeCapability } from '@propr/shared';
import { installSettingsFixture } from './settings-layout.fixture';

const sprites: AgentExecutionRuntimeCapability = {
  runtime: 'sprites', bindMounts: false, goals: true, playgroundWithoutRepository: true,
  restrictedNetwork: 'dns-allowlist', runtimePackages: true, mcpPrivateNetwork: false, mcpReachableUrl: true,
  mcpReverseForward: true, reattach: false, workspaceTransports: ['clone', 'none'],
  extensions: { skills: true, remoteMcp: true, packageMcp: true, catalogMcp: false },
  agentTypes: ['claude', 'codex', 'antigravity', 'opencode', 'vibe', 'pi'], cliVersion: 'pinned',
};
const docker: AgentExecutionRuntimeCapability = { ...sprites, runtime: 'docker', bindMounts: true, agentTypes: AGENT_TYPES, cliVersion: 'selectable' };
const openCodeRefusal = 'ProPR cannot access the default OpenCode config from the worker on Sprites. Use a ProPR-managed OpenCode login.';

async function setupRemote(
  page: Page, existingConfigRefusals: AgentExecutionRuntimeCapability['existingConfigRefusals'], activeRuntimes = ['sprites'],
) {
  await page.context().route(url => !['127.0.0.1', 'localhost'].includes(url.hostname), route => route.abort());
  await installSettingsFixture(page);
  await page.route('**/api/agent-runtime-capabilities', route => route.fulfill({ json: {
    defaultRuntime: 'sprites', activeRuntimes, runtimes: [docker, { ...sprites, existingConfigRefusals }],
    agents: [], flyBeta: true, flyBetaDismissed: false,
  } }));
  await page.route('**/api/auth/user', route => route.fulfill({ json: {
    id: 'test-user', login: 'fixture', username: 'fixture', displayName: 'Fixture Operator', email: null, avatarUrl: null,
    role: 'admin', permissions: ['instance.manage_agents', 'instance.manage_settings'], authorizationSource: 'local',
  } }));
  await page.route('**/api/config/synthetic-agents', route => route.fulfill({ json: { synthetic_agents: [] } }));
}

for (const [type, viewport] of [
  ['opencode', { width: 1440, height: 900 }],
  ['pi', { width: 390, height: 844 }],
] as const) {
  test(`unmapped Sprites ${type} Add keeps stock config unavailable but saves a custom worker path`, async ({ page }) => {
    await page.setViewportSize(viewport);
    const reason = type === 'opencode' ? openCodeRefusal : 'The default Pi config is not available on Sprites.';
    await setupRemote(page, { [type]: reason });
    let saved: { type: string; configPath: string } | undefined;
    let posts = 0;
    await page.route('**/api/config/agents', route => {
      if (route.request().method() === 'POST') {
        posts += 1;
        saved = route.request().postDataJSON().agents[0];
      }
      return route.fulfill({ json: { agents: saved ? [saved] : [] } });
    });
    await page.goto('/ai-agents');
    if (viewport.width < 1024) await page.getByRole('button', { name: 'Configuration', exact: true }).click();
    await page.getByRole('button', { name: 'Add first agent' }).click();
    const modal = page.getByRole('dialog', { name: 'Add new agent' });
    await modal.getByRole('button', { name: type === 'opencode' ? 'OpenCode' : 'pi', exact: true }).click();
    await expect(modal.getByRole('button', { name: 'Use existing config' })).toBeDisabled();
    await expect(modal.getByText(reason)).toBeVisible();
    if (type === 'pi') {
      await expect(modal.getByRole('button', { name: 'Add Agent & Log In' })).toBeVisible();
      await expect(modal.getByRole('button', { name: 'Use an API key', exact: true })).toHaveCount(0, { timeout: 1_000 });
    }
    await modal.getByRole('button', { name: 'Use a custom config path' }).click();
    const configPath = modal.getByLabel('Config path');
    const add = modal.getByRole('button', { name: 'Add Agent', exact: true });
    await expect(configPath).toHaveValue('');
    await expect(add).toBeDisabled();
    await configPath.fill(AGENT_DEFAULTS[type].configPath);
    await expect(add).toBeDisabled();
    await configPath.fill(' \/ ');
    await expect(add).toBeDisabled();
    expect(posts).toBe(0);
    await configPath.fill('  /srv/fixture/agent-config  ');
    await expect(add).toBeEnabled();
    await add.click();
    await expect.poll(() => saved).toMatchObject({ type, configPath: '/srv/fixture/agent-config' });
    expect(posts).toBe(1);
    await expect(page.getByRole('dialog', { name: /^Log in to/ })).toHaveCount(0);
  });
}

test('switching a new agent type resets the prior custom path and setup', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const piRefusal = 'The default Pi config is not available on Sprites.';
  await setupRemote(page, { opencode: openCodeRefusal, pi: piRefusal });
  let saves = 0;
  let saved: { type: string; configPath: string } | undefined;
  await page.route('**/api/config/agents', route => {
    if (route.request().method() === 'POST') {
      saves += 1;
      saved = route.request().postDataJSON().agents[0];
    }
    return route.fulfill({ json: { agents: saved ? [saved] : [] } });
  });
  await page.goto('/ai-agents');
  await page.getByRole('button', { name: 'Add first agent' }).click();
  const modal = page.getByRole('dialog', { name: 'Add new agent' });
  const custom = modal.getByRole('button', { name: 'Use a custom config path' });
  const path = modal.getByLabel('Config path');
  const simpleAdd = modal.getByRole('button', { name: 'Add Agent', exact: true });
  const selectType = (name: string) => modal.getByRole('group', { name: 'Agent type' }).getByRole('button', { name, exact: true }).click();

  await selectType('OpenCode');
  await custom.click();
  await path.fill('/fixture/opencode-only');
  // A non-login agent must receive its own default, never a hidden previous draft.
  await selectType('vibe');
  await expect(path).toHaveValue(AGENT_DEFAULTS.vibe.configPath, { timeout: 1_000 });
  await expect(simpleAdd).toBeEnabled();

  await selectType('OpenCode');
  await custom.click();
  await path.fill('/fixture/another-opencode-only');
  // A login-capable agent starts in its default sign-in setup instead of submitting a prior path.
  await selectType('pi');
  await expect(path).toHaveCount(0, { timeout: 1_000 });
  await expect(modal.getByRole('button', { name: 'Add Agent & Log In' })).toBeVisible();
  await expect(modal.getByRole('button', { name: 'Use existing config' })).toBeDisabled();
  await expect(custom).toHaveAttribute('aria-pressed', 'false');
  await custom.click();
  await expect(path).toHaveValue('');
  await expect(simpleAdd).toBeDisabled();
  expect(saves).toBe(0);
  await path.fill('/fixture/pi-only');
  await simpleAdd.click();
  await expect.poll(() => saved).toMatchObject({ type: 'pi', configPath: '/fixture/pi-only' });
  expect(saves).toBe(1);
});

test('editing a saved custom worker path preserves it without reopening login', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await setupRemote(page, { opencode: openCodeRefusal });
  const existing = {
    id: 'existing-fixture-opencode', type: 'opencode', alias: 'fixture-opencode', enabled: true,
    dockerImage: AGENT_DEFAULTS.opencode.dockerImage, configPath: '/fixture/saved-opencode',
    supportedModels: AGENT_DEFAULTS.opencode.defaultModels, defaultModel: AGENT_DEFAULTS.opencode.defaultModels[0],
  };
  let savedPath: string | undefined;
  await page.route('**/api/config/agents', route => {
    if (route.request().method() === 'POST') savedPath = route.request().postDataJSON().agents[0].configPath;
    return route.fulfill({ json: { agents: [existing] } });
  });
  await page.goto('/ai-agents');
  await page.getByRole('button', { name: 'More actions for fixture-opencode' }).click();
  await page.getByRole('menuitem', { name: 'Edit agent' }).click();
  const modal = page.getByRole('dialog', { name: 'Edit agent' });
  await expect(modal.getByLabel('Config path')).toHaveValue(existing.configPath);
  await modal.getByRole('button', { name: 'Save Changes' }).click();
  await expect.poll(() => savedPath).toBe(existing.configPath);
  await expect(page.getByRole('dialog', { name: /^Log in to/ })).toHaveCount(0);
});

test('changing type or runtime resets an existing-config draft once the new stock option is refused', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await setupRemote(page, { opencode: openCodeRefusal }, ['sprites', 'docker']);
  let saves = 0;
  await page.route('**/api/config/agents', route => {
    if (route.request().method() === 'POST') saves += 1;
    return route.fulfill({ json: { agents: [] } });
  });
  await page.goto('/ai-agents');
  await page.getByRole('button', { name: 'Add first agent' }).click();
  const modal = page.getByRole('dialog', { name: 'Add new agent' });
  const stock = modal.getByRole('button', { name: 'Use existing config' });
  const custom = modal.getByRole('button', { name: 'Use a custom config path' });
  const path = modal.getByLabel('Config path');
  const login = modal.getByRole('button', { name: 'Add Agent & Log In' });
  const runners = modal.getByTestId('agent-runner-order');
  const addRunner = async (id: string) => {
    await runners.getByLabel('Runner to add').selectOption(id);
    await runners.getByRole('button', { name: 'Add runner' }).click();
  };
  await stock.click();
  await path.fill('/fixture/claude-only');
  await modal.getByRole('button', { name: 'OpenCode', exact: true }).click();
  await expect(stock).toBeDisabled();
  await expect(stock).toHaveAttribute('aria-pressed', 'false', { timeout: 1_000 });
  await expect(path).toHaveCount(0);
  await expect(login).toBeEnabled();

  await addRunner('docker');
  await expect(stock).toBeEnabled();
  await stock.click();
  await expect(path).toHaveValue(AGENT_DEFAULTS.opencode.configPath);
  await addRunner('sprites');
  await runners.getByRole('button', { name: 'Remove docker' }).click();
  await expect(stock).toBeDisabled();
  await expect(stock).toHaveAttribute('aria-pressed', 'false');
  await expect(path).toHaveCount(0);
  await expect(login).toBeEnabled();
  await custom.click();
  await expect(path).toHaveValue('');
  await expect(modal.getByRole('button', { name: 'Add Agent', exact: true })).toBeDisabled();
  expect(saves).toBe(0);
});
