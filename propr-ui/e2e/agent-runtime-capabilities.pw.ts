import { expect, test, type Page } from '@playwright/test';
import { AGENT_DEFAULTS, AGENT_MODELS, AGENT_TYPES, getManagedAgentConfigPath, runtimeLabel, type AgentExecutionCapabilities, type AgentExecutionRuntimeCapability } from '@propr/shared';
import { mkdir } from 'node:fs/promises';
import { capture, installSettingsFixture } from './settings-layout.fixture';
import { attention, dashboardResponses, fixture as dashboardFixture, running } from './dashboard-sections.fixture';
import { fixture as taskFixture } from './new-task.fixture';

const docker: AgentExecutionRuntimeCapability = {
  runtime: 'docker', bindMounts: true, goals: true, playgroundWithoutRepository: true,
  restrictedNetwork: 'proxy', runtimePackages: true, mcpPrivateNetwork: true, mcpReachableUrl: true,
  mcpReverseForward: false, reattach: true, workspaceTransports: ['bind', 'clone'],
  extensions: { skills: true, remoteMcp: true, packageMcp: true, catalogMcp: true }, agentTypes: AGENT_TYPES,
  cliVersion: 'selectable',
};
const sprites: AgentExecutionRuntimeCapability = {
  ...docker, runtime: 'sprites', bindMounts: false, goals: false,
  restrictedNetwork: 'dns-allowlist', mcpPrivateNetwork: false, mcpReverseForward: true,
  reattach: false, workspaceTransports: ['clone', 'none'], extensions: { ...docker.extensions, catalogMcp: false },
  agentTypes: ['claude', 'codex', 'antigravity', 'opencode', 'vibe'], cliVersion: 'pinned',
};
const fly: AgentExecutionRuntimeCapability = {
  ...sprites, runtime: 'fly-machines', restrictedNetwork: 'refused', mcpReverseForward: false,
  agentTypes: ['claude', 'codex', 'opencode', 'vibe'], cliVersion: 'image',
};

const agent = {
  id: 'codex', alias: 'codex', type: 'codex', enabled: true, dockerImage: 'propr/agent:test',
  configPath: AGENT_DEFAULTS.codex.configPath, supportedModels: [AGENT_MODELS.codex[0].id], defaultModel: AGENT_MODELS.codex[0].id,
};

async function runtimeFixture(page: Page, runtime: AgentExecutionRuntimeCapability) {
  const response: AgentExecutionCapabilities = {
    defaultRuntime: runtime.runtime, activeRuntimes: [runtime.runtime],
    runtimes: [docker, sprites, fly].map(descriptor => descriptor.runtime === runtime.runtime ? runtime : descriptor),
    agents: [{ id: agent.id, alias: agent.alias, runtime: runtime.runtime, typeSupported: true, pinnedCliVersion: '0.171.0' }],
    flyBeta: runtime.runtime !== 'docker', flyBetaDismissed: false,
  };
  await page.route('**/api/agent-runtime-capabilities', route => route.fulfill({ json: response }));
  await page.route('**/api/agent-runtime-capabilities/dismiss-fly-beta', route => {
    expect(route.request().method()).toBe('POST');
    response.flyBetaDismissed = true;
    return route.fulfill({ json: { success: true } });
  });
  await page.route('**/api/auth/demo-mode', route => route.fulfill({ json: { demoMode: false } }));
  await page.route('**/api/auth/user', route => route.fulfill({ json: {
    id: 'test-user', login: 'fixture', username: 'fixture', displayName: 'Fixture Operator', email: null, avatarUrl: null,
    role: 'admin', permissions: ['instance.manage_agents', 'instance.manage_settings'], authorizationSource: 'local',
  } }));
}

for (const runtime of [docker, sprites, fly]) {
  test(`PyPI server compatibility is shown in the Extension Library on ${runtime.runtime}`, async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 1000 });
    await installSettingsFixture(page);
    await runtimeFixture(page, runtime);
    await page.route('**/api/instance/extensions/v1**', route => route.fulfill({ json: {
      instanceId: 'fixture', bundles: [], catalog: [], library: {
        version: 1, revision: 1, servers: [{
          kind: 'package', ecosystem: 'pypi', name: 'world-clock', package: 'mcp-server-time', version: '2026.11.27',
          enabled: true, autoApply: true, capability: 'read', tools: ['get_current_time'], args: [], env: [],
          secretEnv: [], repositories: [], agents: [],
        }], skills: [], skillBundles: [], secrets: {},
      },
    } }));
    await page.goto('/settings?tab=agent-extensions');
    const library = page.getByRole('region', { name: 'MCP servers', exact: true });
    const row = library.getByTestId('extension-server');
    await expect(row.getByText('world-clock')).toBeVisible();
    const note = 'PyPI servers run only on the Docker runtime; on Sprites and Fly Machines they are skipped.';
    await expect(row.getByText(note)).toHaveCount(runtime.bindMounts ? 0 : 1);
    if (process.env.PROPR_CAPTURE_PREVIEWS && runtime === fly) {
      await mkdir('../.propr/previews', { recursive: true });
      await library.screenshot({ animations: 'disabled', path: '../.propr/previews/pypi-runtime-library.png' });
    }

    await library.getByRole('button', { name: 'Add server' }).click();
    const form = library.getByTestId('extension-server-form');
    const serverType = form.getByLabel('Server type');
    await expect(form.getByText(note)).toHaveCount(runtime.bindMounts ? 0 : 1);
    await serverType.selectOption({ label: 'Local package (PyPI)' });
    await expect(serverType.locator('option:checked')).toHaveText('Local package (PyPI)');
    await expect(form.getByText(note)).toHaveCount(runtime.bindMounts ? 0 : 1);
    if (process.env.PROPR_CAPTURE_PREVIEWS && runtime === fly) {
      await form.getByLabel(/^Server name/).fill('team-clock');
      await form.getByLabel('Package', { exact: true }).fill('mcp-server-time');
      await form.getByLabel('Exact version', { exact: true }).fill('2026.11.27');
      await form.getByRole('heading', { name: 'Add server' }).scrollIntoViewIfNeeded();
      const bounds = (await form.boundingBox())!;
      await page.screenshot({
        animations: 'disabled', clip: { ...bounds, height: 480 }, path: '../.propr/previews/pypi-runtime-form.png',
      });
    }
  });
}

test('MCP settings on Fly with Sprites shows the public OAuth endpoint', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await installSettingsFixture(page);
  await runtimeFixture(page, sprites);
  const origin = 'https://propr-example.fly.dev';
  await page.route('**/api/admin/mcp', route => route.fulfill({ json: {
    status: { enabled: true, operatorForced: 'on', origin, resource: `${origin}/api/mcp`, scopeCeiling: ['read'] },
    settings: { enabled: false, connectEnabled: false, scopeCeiling: ['read'] },
    scopes: ['read'],
  } }));
  await page.goto('/settings');
  await page.getByRole('tab', { name: 'Integrations & MCP' }).click();
  const card = page.getByRole('region', { name: 'MCP server', exact: true });
  await expect(card.getByText(`Reachable from the internet at ${origin}/api/mcp. Clients sign in with OAuth.`)).toBeVisible();
  await expect(card.getByRole('note')).toHaveCount(0);
  if (process.env.PROPR_CAPTURE_PREVIEWS) {
    await mkdir('../.propr/previews', { recursive: true });
    await card.screenshot({ animations: 'disabled', path: '../.propr/previews/mcp-public-fly.png' });
  }
});

for (const [runtime, guidance] of [
  [sprites, 'Set PROPR_SPRITES_MCP_FORWARD=1 to enable automatic access, or set PROPR_SPRITES_MCP_URL to a public HTTPS MCP URL.'],
  [fly, 'Set PROPR_FLY_MCP_URL to an MCP URL the Machines can reach.'],
] as const) {
  test(`MCP setup guidance on ${runtime.runtime} appears with agent configuration`, async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await installSettingsFixture(page);
    await runtimeFixture(page, { ...runtime, mcpUnavailable: guidance });
    await page.route('**/api/admin/mcp', route => route.fulfill({ json: {
      status: { enabled: false, missingHttpsOrigin: true, scopeCeiling: ['read'] },
      settings: { enabled: false, connectEnabled: false, scopeCeiling: ['read'] },
      scopes: ['read'],
    } }));
    await page.goto('/settings');
    await page.getByRole('tab', { name: 'Integrations & MCP' }).click();
    const card = page.getByRole('region', { name: 'MCP server', exact: true });
    await expect(card.getByText(/External clients can’t connect because this instance has no public HTTPS URL/)).toBeVisible();
    await expect(card.getByRole('note')).toHaveCount(0);
    if (process.env.PROPR_CAPTURE_PREVIEWS && runtime === sprites) {
      await mkdir('../.propr/previews', { recursive: true });
      await card.screenshot({ animations: 'disabled', path: '../.propr/previews/mcp-no-public-url.png' });
    }

    await page.goto('/ai-agents');
    const warning = page.getByRole('note').filter({ hasText: guidance });
    await expect(warning).toContainText(`Agent runs on ${runtimeLabel(runtime.runtime)} can’t reach ProPR MCP.`);
    if (process.env.PROPR_CAPTURE_PREVIEWS) {
      await mkdir('../.propr/previews', { recursive: true });
      await warning.screenshot({ animations: 'disabled', path: `../.propr/previews/mcp-agent-${runtime.runtime}.png` });
    }
  });
}

test('restricted Sprites with an HTTP MCP endpoint show HTTPS guidance in agent configuration', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await installSettingsFixture(page);
  const guidance = 'Set PROPR_SPRITES_MCP_URL to a public HTTPS MCP URL.';
  await runtimeFixture(page, { ...sprites, mcpUnavailable: guidance });
  await page.goto('/ai-agents');

  const warning = page.getByRole('note').filter({ hasText: guidance });
  await expect(warning).toContainText('Agent runs on Sprites can’t reach ProPR MCP.');
  if (process.env.PROPR_CAPTURE_PREVIEWS) {
    await mkdir('../.propr/previews', { recursive: true });
    await warning.screenshot({ animations: 'disabled', path: '../.propr/previews/mcp-agent-sprites-restricted.png' });
  }
});

for (const runtime of [sprites, fly]) {
  test(`The repository-free playground is available on ${runtime.runtime}`, async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await installSettingsFixture(page);
    await runtimeFixture(page, runtime);
    await page.route('**/api/config/agents', route => route.fulfill({ json: { agents: [agent] } }));
    await page.route('**/api/config/synthetic-agents', route => route.fulfill({ json: { synthetic_agents: [] } }));
    await page.route('**/api/agents/codex/health**', route => route.fulfill({ json: {
      agentId: agent.id, status: 'ready', model: agent.defaultModel,
    } }));
    await page.goto('/ai-agents');
    await expect(page.getByText(`${runtimeLabel(runtime.runtime)} Beta`, { exact: true })).toBeVisible();
    await expect(page.getByText('Ready', { exact: true })).toBeVisible();

    const playground = page.getByTestId('ai-agents-playground-panel').filter({ visible: true });
    await playground.getByPlaceholder('Type a message to test...').fill('Explain how caching reduces latency.');
    await expect(playground.getByText(/Unavailable on/)).toHaveCount(0);
    await expect(playground.getByRole('button', { name: 'Send message' })).toBeEnabled();
    if (process.env.PROPR_CAPTURE_PREVIEWS) {
      await mkdir('../.propr/previews', { recursive: true });
      await page.getByTestId('ai-agents-panel-group').screenshot({
        animations: 'disabled', path: `../.propr/previews/playground-${runtime.runtime}.png`,
      });
    }
  });
}

test('Fly beta notice is dismissible on the Dashboard and always visible in Settings', async ({ page }) => {
  await dashboardFixture(page, { width: 1440, height: 900 });
  await installSettingsFixture(page);
  // The last-installed broad route is checked first; prefer the Dashboard fixture for its own requests.
  const dashboard = dashboardResponses(attention, running);
  await page.route(url => url.pathname in dashboard, route => route.fulfill({ json: dashboard[new URL(route.request().url()).pathname] }));
  await runtimeFixture(page, fly);
  await page.route('**/api/instance/catalog', route => route.fulfill({ json: {
    agents: [agent], defaultAgentAlias: agent.alias, repositories: [{ name: 'example/workspace', enabled: true }],
  } }));
  await page.route('**/api/config/repos', route => route.fulfill({ json: {
    success: true, repos_to_monitor: [{ id: 'workspace', name: 'example/workspace', enabled: true }],
  } }));
  await page.goto('/');
  const notice = page.getByRole('complementary', { name: 'Fly.io beta' });
  await expect(notice).toBeVisible();
  await expect(notice.getByRole('link')).toHaveCount(3);
  await capture(page, 'fly-beta-dashboard', notice);
  await notice.getByRole('button', { name: 'Dismiss Fly.io beta notice' }).click();
  await expect(notice).toHaveCount(0);
  const loaded = page.waitForResponse(response => response.url().endsWith('/api/agent-runtime-capabilities'));
  await page.reload();
  expect((await (await loaded).json()).flyBetaDismissed).toBe(true);
  await expect(notice).toHaveCount(0);
  await page.goto('/settings');
  await page.getByRole('tab', { name: 'Agent extensions & packages' }).click();
  await expect(notice).toBeVisible();
  await expect(notice.getByRole('button')).toHaveCount(0);
  await capture(page, 'fly-beta-settings', notice);
  await page.getByRole('tab', { name: 'Sandbox & network' }).click();
  const network = page.getByRole('region', { name: 'Agent network' });
  await expect(network.getByText(/Fly Machines refuses restricted-network runs/)).toBeVisible();
  await capture(page, 'fly-machines-network-settings', network);
});

test('Fly Machines shows the workspace requirement in New Goal and effective restriction in New Task', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await taskFixture(page);
  await runtimeFixture(page, fly);
  await page.route(url => url.pathname === '/api/goals', route => route.fulfill({ json: { goals: [] } }));
  await page.route('**/api/goals/capabilities', route => route.fulfill({ json: { agents: [] } }));
  await page.route(url => url.pathname === '/api/task-submission-extensions', route => route.fulfill({ json: {
    qualified: true, revision: 1, servers: [], skills: [],
    runtimeHints: {
      runtime: 'fly-machines', restrictedNetwork: 'refused', droppedExtensions: ['Repository metadata', 'world-clock'],
      droppedCatalogStdio: ['Repository metadata'], droppedPypi: ['world-clock'],
    },
  } }));
  await page.goto('/goals?new=1');
  const goal = page.getByRole('dialog', { name: 'New goal' });
  await expect(goal.getByText(/Goals run on Docker, Sprites and Fly Machines/)).toBeVisible();
  await expect(goal.getByRole('button', { name: 'Start goal' })).toBeDisabled();
  await capture(page, 'fly-new-goal', goal);
  await page.goto('/tasks/new');
  await page.getByRole('button', { name: 'Select a repository' }).click();
  await page.getByRole('button', { name: /acme.*billing/ }).click();
  await expect(page.getByText(/Fly Machines refuses runs in this repository/)).toBeVisible();
  await page.locator('summary', { hasText: 'Advanced Options' }).click();
  await expect(page.getByText(/Preinstalled stdio servers need Docker/)).toBeVisible();
  const extensionsNote = page.getByRole('note').filter({ hasText: 'PyPI MCP servers need Docker with bind mounts.' });
  await expect(extensionsNote).toContainText('Fly Machines cannot apply these extensions. This run will omit Repository metadata, world-clock.');
  if (process.env.PROPR_CAPTURE_PREVIEWS) {
    await mkdir('../.propr/previews', { recursive: true });
    await extensionsNote.screenshot({ animations: 'disabled', path: '../.propr/previews/pypi-runtime-new-task.png' });
  }
  await capture(page, 'fly-new-task', page.getByText(/Fly Machines refuses runs in this repository/));
});

test('Sprites limits the CLI picker and Docker displays no runtime restrictions or beta notices', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await installSettingsFixture(page);
  await runtimeFixture(page, sprites);
  await page.route('**/api/config/agents', route => route.fulfill({ json: { agents: [agent] } }));
  await page.route('**/api/config/synthetic-agents', route => route.fulfill({ json: { synthetic_agents: [] } }));
  await page.route('**/api/agents/codex/health**', route => route.fulfill({ json: {
    agentId: agent.id, status: 'ready', model: agent.defaultModel,
  } }));
  await page.goto('/ai-agents');
  await page.getByRole('button', { name: 'More actions for codex' }).click();
  await page.getByRole('menuitem', { name: 'Edit agent' }).click();
  await expect(page.getByText(/Sprites uses the pinned CLI version/)).toBeVisible();
  await expect(page.getByRole('combobox', { name: 'CLI Version' })).toBeDisabled();
  await expect(page.getByRole('button', { name: 'pi', exact: true })).toBeDisabled();
  await capture(page, 'sprites-cli-version', page.getByText(/Sprites uses the pinned CLI version/));
  await page.getByRole('button', { name: 'Close agent configuration' }).click();

  await runtimeFixture(page, docker);
  await page.reload();
  await expect(page.getByRole('button', { name: 'More actions for codex' })).toBeVisible();
  await expect(page.getByRole('complementary', { name: 'Fly.io beta' })).toHaveCount(0);
  await expect(page.getByText('Beta', { exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: 'More actions for codex' }).click();
  await page.getByRole('menuitem', { name: 'Edit agent' }).click();
  await expect(page.getByRole('combobox', { name: 'CLI Version' })).toBeEnabled();
  await expect(page.getByRole('button', { name: 'pi', exact: true })).toBeEnabled();
  await capture(page, 'docker-cli-version', page.getByRole('combobox', { name: 'CLI Version' }));
});

const openCodeRefusal = 'ProPR cannot access the default OpenCode config from the worker on Sprites. Use a ProPR-managed OpenCode login.';

for (const mapped of [false, true]) {
  test(`Sprites OpenCode add existing-config option is ${mapped ? 'available when worker-mapped' : 'disabled when unmapped'}`, async ({ page }) => {
    await installSettingsFixture(page);
    await runtimeFixture(page, { ...sprites, existingConfigRefusals: mapped ? {} : { opencode: openCodeRefusal } });
    await page.route('**/api/config/agents', route => route.fulfill({ json: { agents: [] } }));
    await page.route('**/api/config/synthetic-agents', route => route.fulfill({ json: { synthetic_agents: [] } }));
    await page.goto('/ai-agents');
    await page.getByRole('button', { name: 'Add first agent' }).click();
    const modal = page.getByRole('dialog', { name: 'Add new agent' });
    await expect(modal.getByTestId('agent-runner-order')).toBeVisible();
    await modal.getByRole('button', { name: 'OpenCode', exact: true }).click();
    const existing = modal.getByRole('button', { name: 'Use existing config' });
    if (mapped) {
      await expect(existing).toBeEnabled();
      await existing.click();
      await expect(modal.getByLabel('Config path')).toHaveValue(AGENT_DEFAULTS.opencode.configPath);
    } else {
      await expect(existing).toBeDisabled();
      await expect(modal.getByText(openCodeRefusal)).toBeVisible();
      await expect(modal.getByRole('button', { name: 'Add Agent & Log In' })).toBeEnabled();
    }
  });
}

test('Sprites shows an unmapped OpenCode agent as unavailable and can switch it to managed login on mobile', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await installSettingsFixture(page);
  await runtimeFixture(page, { ...sprites, existingConfigRefusals: { opencode: openCodeRefusal } });
  const openCode = {
    ...agent, id: 'existing-opencode', type: 'opencode', alias: 'opencode',
    configPath: AGENT_DEFAULTS.opencode.configPath, supportedModels: AGENT_DEFAULTS.opencode.defaultModels,
    defaultModel: AGENT_DEFAULTS.opencode.defaultModels[0],
  };
  let savedPath: string | undefined;
  await page.route('**/api/config/agents', route => {
    if (route.request().method() === 'POST') savedPath = route.request().postDataJSON().agents[0].configPath;
    return route.fulfill({ json: { agents: [{ ...openCode, configPath: savedPath ?? openCode.configPath }] } });
  });
  await page.route('**/api/config/synthetic-agents', route => route.fulfill({ json: { synthetic_agents: [] } }));
  await page.route('**/api/agents/existing-opencode/health**', route => route.fulfill({ json: {
    agentId: openCode.id, status: 'error', errorCode: 'runtime_unavailable', error: openCodeRefusal,
  } }));
  await page.goto('/ai-agents');
  await page.getByRole('button', { name: 'Configuration', exact: true }).click();
  const unavailable = page.getByRole('alert').filter({ hasText: openCodeRefusal });
  await expect(unavailable).toContainText('Agent runtime unavailable');
  await page.getByRole('button', { name: 'More actions for opencode' }).click();
  await page.getByRole('menuitem', { name: 'Edit agent' }).click();
  const dialog = page.getByRole('dialog', { name: 'Edit agent' });
  await expect(dialog.getByRole('button', { name: 'Save Changes' })).toBeDisabled();
  await dialog.getByRole('button', { name: 'Use managed login' }).click();
  await expect(dialog.getByLabel('Config path')).toHaveCount(0);
  await dialog.getByRole('button', { name: 'Save & Log In' }).click();
  await expect(page.getByRole('dialog', { name: 'Log in to opencode' })).toBeVisible();
  expect(savedPath).toBe(getManagedAgentConfigPath(openCode.id, 'opencode'));
});

const vibeConfigHelp = 'ProPR cannot access the default Vibe config from the worker on Sprites. If a Mistral API key is not already configured, add one in the agent settings or choose a Vibe config directory the worker can read.';

test('Sprites Vibe Add and Edit offer an API key or worker config, never managed login', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await installSettingsFixture(page);
  await runtimeFixture(page, { ...sprites, existingConfigRefusals: { vibe: vibeConfigHelp } });
  const vibe = {
    ...agent, id: 'existing-vibe', type: 'vibe', alias: 'vibe',
    configPath: AGENT_DEFAULTS.vibe.configPath, supportedModels: AGENT_DEFAULTS.vibe.defaultModels,
    defaultModel: AGENT_DEFAULTS.vibe.defaultModels[0],
  };
  let saved: { configPath: string; envVars?: Record<string, string> } | undefined;
  await page.route('**/api/config/agents', route => {
    if (route.request().method() === 'POST') saved = route.request().postDataJSON().agents.at(-1);
    return route.fulfill({ json: { agents: [vibe] } });
  });
  await page.route('**/api/config/synthetic-agents', route => route.fulfill({ json: { synthetic_agents: [] } }));
  await page.route('**/api/agents/existing-vibe/health**', route => route.fulfill({ json: {
    agentId: vibe.id, status: 'error', errorCode: 'auth_required', error: vibeConfigHelp,
  } }));
  await page.goto('/ai-agents');
  await page.getByRole('button', { name: 'Configuration', exact: true }).click();
  await page.getByRole('button', { name: 'More actions for vibe' }).click();
  await page.getByRole('menuitem', { name: 'Edit agent' }).click();
  const edit = page.getByRole('dialog', { name: 'Edit agent' });
  await expect(edit.getByText(vibeConfigHelp)).toBeVisible();
  await expect(edit.getByRole('button', { name: /managed login|save & log in/i })).toHaveCount(0);
  await expect(edit.getByRole('button', { name: 'Save Changes' })).toBeEnabled();
  await edit.getByLabel('Config path').fill('/fixture/mapped-vibe');
  await expect(edit.getByText(vibeConfigHelp)).toHaveCount(0);
  await edit.getByRole('button', { name: 'Close agent configuration' }).click();

  await page.getByRole('button', { name: '+ Add', exact: true }).click();
  const add = page.getByRole('dialog', { name: 'Add new agent' });
  await add.getByRole('button', { name: 'vibe', exact: true }).click();
  await expect(add.getByText(vibeConfigHelp)).toBeVisible();
  await expect(add.getByRole('button', { name: /log in/i })).toHaveCount(0);
  await add.getByLabel('ID / Alias').fill('vibe-key-test');
  await add.getByLabel('Mistral API Key').fill('synthetic-browser-key');
  await add.getByRole('button', { name: 'Add Agent', exact: true }).click();
  await expect.poll(() => saved?.configPath).toBe(AGENT_DEFAULTS.vibe.configPath);
  expect(saved?.envVars?.MISTRAL_API_KEY).toBe('synthetic-browser-key');
});
