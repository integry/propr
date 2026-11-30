import { expect, test, type Locator, type Page } from '@playwright/test';
import { AGENT_DEFAULTS, AGENT_MODELS, type AgentType } from '@propr/shared';
import type { AgentConfig } from '../src/api/proprTypes';

const agents = (['claude', 'codex', 'vibe', 'antigravity', 'opencode'] as const).map(type => ({
  id: `${type}-config`,
  type,
  alias: type,
  enabled: type !== 'vibe',
  dockerImage: 'propr/agent:test',
  configPath: AGENT_DEFAULTS[type].configPath,
  supportedModels: AGENT_MODELS[type].map(model => model.id),
  defaultModel: type === 'claude' ? 'claude-opus-5-5' : type === 'codex' ? 'gpt-6.1-sol' : AGENT_MODELS[type][0].id,
}));

function configurationResponses(configuredAgents: AgentConfig[]): Record<string, unknown> {
  return {
    '/api/auth/demo-mode': { demoMode: false },
    '/api/auth/user': {
      id: 'configuration-fixture', login: 'configuration-fixture', username: 'configuration-fixture',
      displayName: 'Configuration Fixture', email: null, avatarUrl: null, role: 'admin',
      permissions: ['instance.manage_agents'], authorizationSource: 'local',
    },
    '/api/config/agents': { agents: configuredAgents },
    '/api/config/synthetic-agents': { synthetic_agents: [] },
    '/api/config/agent-tank/status': { available: false },
    '/api/notifications/unread-count': { unreadCount: 0 },
    '/api/notifications': { notifications: [], unreadCount: 0, nextCursor: null },
  };
}

async function expectHeaderRails(configuration: Locator) {
  const headers = configuration.locator('.coding-agent-header');
  const rails = await headers.evaluateAll(elements => elements.map(element => {
    const left = (selector: string) => element.querySelector(selector)!.getBoundingClientRect().left;
    const path = element.querySelector('.coding-agent-path')!.getBoundingClientRect();
    const status = element.querySelector('.coding-agent-status')!.getBoundingClientRect();
    return { path: path.left, status: status.left, toggle: left('label'), menu: left('[aria-haspopup="menu"]'), pathRight: path.right };
  }));
  expect(rails).toHaveLength(agents.length);
  for (const rail of rails) {
    for (const slot of ['path', 'status', 'toggle', 'menu'] as const) {
      expect(Math.abs(rail[slot] - rails[0][slot])).toBeLessThanOrEqual(1);
    }
    expect(rail.pathRight).toBeLessThanOrEqual(rail.status);
  }
  await expect(configuration.getByText('Inactive', { exact: true })).toBeVisible();
}

const piAstra = 'pi-openai-codex/gpt-6.2-astra';

function piDiscoveryResponse(agent: AgentConfig) {
  return {
    agentId: agent.id,
    providers: ['openai-codex'],
    models: [
      { id: piAstra, model: 'gpt-6.2-astra', name: 'Pi GPT-6.2 Astra', shortName: 'GPT-6.2 Astra', contextWindowLabel: '1.05M', inCatalog: true },
      { id: 'pi-openai-codex/gpt-6-luna', model: 'gpt-6-luna', name: 'GPT-6 Luna', shortName: 'GPT-6 Luna', contextWindowLabel: '272K', inCatalog: false },
    ].map(model => ({ ...model, provider: 'openai-codex', thinking: true, images: true })),
    catalog: AGENT_MODELS.pi.map(model => ({
      id: model.id, provider: model.id.slice(3).split('/')[0], credentialed: model.id === piAstra,
    })),
    discoveredAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 300_000).toISOString(),
    cached: false,
  };
}

test('adding Pi logs in first, discovers models and saves a ready default', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  let pi: AgentConfig | undefined;
  let signedIn = false;
  const responses = configurationResponses([]);
  await page.route('**/api/**', async route => {
    const pathname = new URL(route.request().url()).pathname;
    if (pathname === '/api/config/agents' && route.request().method() === 'POST') {
      [pi] = route.request().postDataJSON().agents;
      return route.fulfill({ json: { agents: [pi] } });
    }
    const agentBase = `/api/agents/${pi?.id}`;
    if (pi && pathname === `${agentBase}/credentials`) {
      return route.fulfill({ json: { agentId: pi.id, credentials: [], loginPresent: signedIn, piProviders: signedIn ? ['openai-codex'] : [] } });
    }
    if (pi && pathname === `${agentBase}/login-sessions`) {
      expect(pi.supportedModels).toEqual([]);
      expect(pi.defaultModel).toBeUndefined();
      expect(route.request().postDataJSON()).toEqual({ provider: 'openai-codex' });
      signedIn = true;
      return route.fulfill({ json: { id: 'setup-login', agentId: pi.id, agentAlias: pi.alias, agentType: pi.type,
        provider: 'openai-codex', status: 'succeeded', output: '' } });
    }
    if (pi && pathname.startsWith(`${agentBase}/discovered-models`)) {
      expect(signedIn).toBe(true);
      return route.fulfill({ json: piDiscoveryResponse(pi) });
    }
    if (pi && pathname === `${agentBase}/health`) {
      return route.fulfill({ json: { agentId: pi.id, status: pi.defaultModel ? 'ready' : 'error', model: pi.defaultModel } });
    }
    return route.fulfill(pathname in responses
      ? { json: responses[pathname] }
      : { status: 503, json: { error: 'Unavailable in configuration fixture' } });
  });

  await page.goto('/ai-agents');
  await page.getByRole('button', { name: 'Add first agent' }).click();
  const add = page.getByRole('dialog', { name: 'Add new agent' });
  await add.getByRole('button', { name: 'pi', exact: true }).click();
  await expect(add.getByRole('checkbox', { name: /Claude Opus/ })).toHaveCount(0);
  await add.getByRole('button', { name: 'Add Agent & Log In' }).click();

  const login = page.getByRole('dialog', { name: 'Log in to pi' });
  await login.getByRole('combobox', { name: 'Provider' }).selectOption('openai-codex');
  await expect(login.getByRole('button', { name: /Sign in with an account/ })).toHaveAttribute('aria-pressed', 'true');
  await expect(login.getByRole('button', { name: /Save an API key/ })).toBeVisible();
  await login.getByRole('button', { name: 'Start login' }).click();

  const editor = page.getByRole('dialog', { name: 'Edit models for pi' });
  const provider = editor.getByRole('region', { name: 'OpenAI (ChatGPT subscription)' });
  const model = provider.getByRole('checkbox', { name: 'Pi GPT-6.2 Astra' });
  await expect(model).not.toBeChecked();
  await model.check();
  await expect(provider.getByRole('radio', { name: 'Set Pi GPT-6.2 Astra as default' })).toBeChecked();
  await expect(editor.getByText('Available after login').locator('..')).not.toHaveAttribute('open');
  if (process.env.PROPR_CAPTURE_PREVIEWS) {
    await page.mouse.move(0, 0);
    await editor.screenshot({ animations: 'disabled', path: '../.propr/previews/pi-discovered-models.png' });
  }
  await editor.getByRole('button', { name: 'Save Changes' }).click();
  await expect(editor).toHaveCount(0);
  expect(pi?.supportedModels).toEqual([piAstra]);
  expect(pi?.defaultModel).toEqual(piAstra);

  const card = page.locator('.coding-agent-card');
  await card.getByRole('button', { name: 'More actions for pi' }).click();
  await card.getByRole('menuitem', { name: 'Edit models' }).click();
  await expect(model).toBeChecked();
  await editor.getByRole('button', { name: 'Cancel' }).click();
  const refreshing = page.waitForRequest(request => request.url().endsWith('/discovered-models/refresh'));
  await card.getByRole('button', { name: 'Discover models', exact: true }).click();
  expect((await refreshing).method()).toBe('POST');
  await expect(model).toBeChecked();
});

test('Pi shows model readiness after logging in to a provider other than the default', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  const pi = {
    id: 'pi-config', type: 'pi', alias: 'pi', enabled: true, runtime: 'sprites',
    dockerImage: 'propr/agent:test', configPath: '~/.propr/agent-credentials/pi-config/.pi/agent',
    supportedModels: AGENT_DEFAULTS.pi.defaultModels, defaultModel: AGENT_DEFAULTS.pi.defaultModels[0],
  } satisfies AgentConfig;
  let signedIn = false;
  let savedDefault = pi.defaultModel;
  const responses = configurationResponses([pi]);
  await page.route('**/api/**', async route => {
    const pathname = new URL(route.request().url()).pathname;
    if (pathname === '/api/config/agents' && route.request().method() === 'POST') {
      const updated = route.request().postDataJSON().agents;
      savedDefault = updated[0].defaultModel;
      return route.fulfill({ json: { agents: updated } });
    }
    if (pathname === '/api/agents/pi-config/credentials') {
      return route.fulfill({ json: { agentId: pi.id, credentials: [], loginPresent: signedIn, piProviders: signedIn ? ['openai-codex'] : [] } });
    }
    if (pathname.startsWith('/api/agents/pi-config/discovered-models')) {
      return route.fulfill({ json: piDiscoveryResponse(pi) });
    }
    if (pathname === '/api/agents/pi-config/health') {
      if (savedDefault === piAstra) return route.fulfill({ json: { agentId: pi.id, status: 'ready', model: piAstra } });
      return route.fulfill({ json: {
        agentId: pi.id, status: 'error', model: pi.defaultModel, errorCode: 'auth_required',
        error: signedIn ? 'Credentials are available for another Pi provider.' : 'No login is stored for this agent.',
        credentials: {
          status: 'not_ready', provider: 'anthropic',
          reason: signedIn ? 'different_provider_configured' : 'credentials_not_configured',
          providerStatuses: { anthropic: 'not_ready', 'openai-codex': signedIn ? 'ready' : 'not_ready', google: 'not_ready', openrouter: 'not_ready' },
        },
      } });
    }
    if (pathname === '/api/agents/pi-config/login-sessions') {
      expect(route.request().postDataJSON()).toEqual({ provider: 'openai-codex' });
      signedIn = true;
      return route.fulfill({ json: {
        id: 'fixture-login', agentId: pi.id, agentAlias: pi.alias, agentType: pi.type, provider: 'openai-codex',
        status: 'succeeded', output: 'Saved 1 credential file to this agent’s credential store.',
        createdAt: new Date().toISOString(),
      } });
    }
    return route.fulfill(pathname in responses
      ? { json: responses[pathname] }
      : { status: 503, json: { error: 'Unavailable in configuration fixture' } });
  });

  await page.goto('/ai-agents');
  const card = page.getByTestId('ai-agents-configuration-pane').locator('.coding-agent-card');
  const alert = card.getByRole('alert');
  await expect(alert).toContainText('Not signed in');
  await card.getByRole('button', { name: 'Log in', exact: true }).click();
  const dialog = page.getByRole('dialog');
  const provider = dialog.getByRole('combobox', { name: 'Provider' });
  await expect(provider).toHaveValue('anthropic');
  await expect(dialog.getByText('Unlocks Pi Claude Opus 5.5, Pi Claude Sonnet 5.5.')).toBeVisible();
  await provider.selectOption('openai-codex');
  await expect(dialog.getByText('Unlocks Pi GPT-6.2 Astra.')).toBeVisible();
  await dialog.getByRole('button', { name: 'Start login' }).click();
  const editor = page.getByRole('dialog', { name: 'Edit models for pi' });
  await expect(editor.getByRole('button', { name: 'Make Pi GPT-6.2 Astra the default' })).toBeVisible();
  await editor.getByRole('button', { name: 'Cancel' }).click();

  await expect(alert).toContainText('Default model needs login');
  await expect(alert).toContainText('Credentials are available for OpenAI (ChatGPT subscription).');
  await expect(alert).toContainText('To use the default model, Pi Claude Opus 5.5, log in to Anthropic.');
  await card.getByRole('button', { name: 'Expand pi models' }).click();
  await expect(card.getByRole('button', { name: /Select Pi GPT-6.2 Astra.*Ready/ })).toBeEnabled();
  const disclosure = card.getByText('Available after login', { exact: false });
  await expect(disclosure.locator('..')).not.toHaveAttribute('open');
  if (process.env.PROPR_CAPTURE_PREVIEWS) {
    await page.mouse.move(0, 0);
    await card.screenshot({ animations: 'disabled', path: '../.propr/previews/pi-card-actions.png' });
  }
  await disclosure.click();
  await expect(card.getByRole('button', { name: /Select Pi Claude Opus 5.5.*Needs login/ })).toBeDisabled();

  await card.getByRole('button', { name: 'Log in', exact: true }).click();
  await expect(provider).toHaveValue('openai-codex');
  await expect(provider.locator('option[value="openai-codex"]')).toContainText('Logged in');
  if (process.env.PROPR_CAPTURE_PREVIEWS) {
    await page.mouse.move(0, 0);
    await page.getByRole('dialog', { name: 'Log in to pi' }).screenshot({ animations: 'disabled', path: '../.propr/previews/pi-login-provider.png' });
  }
  await page.getByRole('dialog', { name: 'Log in to pi' }).getByRole('button', { name: 'Cancel' }).click();
  await card.getByRole('button', { name: 'Edit models', exact: true }).click();
  await editor.getByRole('button', { name: 'Make Pi GPT-6.2 Astra the default' }).click();
  await editor.getByRole('button', { name: 'Save Changes' }).click();
  await expect(editor).toHaveCount(0);
  expect(savedDefault).toBe(piAstra);
});

/**
 * Adds a temporary, visually hidden textarea outside the app, runs `action` against it and always removes it,
 * even when an assertion inside `action` fails.
 */
async function withClipboardProbe<T>(page: Page, action: (probe: Locator) => Promise<T>) {
  await page.evaluate(() => {
    const probe = document.createElement('textarea');
    probe.id = 'clipboard-probe';
    probe.setAttribute('aria-label', 'Clipboard probe');
    probe.style.cssText = 'position:fixed;left:0;top:0;width:8px;height:8px;opacity:0';
    document.body.append(probe);
  });
  const probe = page.locator('#clipboard-probe');
  try {
    return await action(probe);
  } finally {
    await page.evaluate(() => document.getElementById('clipboard-probe')?.remove());
  }
}

/**
 * Reads the native clipboard back with a real paste into a temporary field outside the app. WebKit
 * rejects navigator.clipboard.readText() from automation, but a keyboard paste works in every engine.
 */
async function readClipboard(page: Page) {
  return withClipboardProbe(page, async probe => {
    await probe.focus();
    await page.keyboard.press('ControlOrMeta+V');
    return probe.inputValue();
  });
}

/**
 * Overwrites the native clipboard with `sentinel` through a real keyboard select-all and copy in a temporary
 * field outside the app. A fresh browser context does not clear the OS clipboard, so this guarantees a stale
 * value from an earlier test cannot satisfy the next copy assertion.
 */
async function seedClipboard(page: Page, sentinel: string) {
  await withClipboardProbe(page, async probe => {
    await probe.fill(sentinel);
    await probe.focus();
    await page.keyboard.press('ControlOrMeta+A');
    await page.keyboard.press('ControlOrMeta+C');
  });
  expect(await readClipboard(page)).toBe(sentinel);
}

for (const viewport of [
  { name: 'desktop', width: 1440, height: 900 },
  { name: 'mobile', width: 320, height: 900 },
]) {
  test(`${viewport.name} keeps model aliases compact and providers independently collapsible`, async ({ page, context, browserName }) => {
    await page.setViewportSize(viewport);
    // Only Chromium gates the click-driven writeText behind a grant; WebKit rejects `clipboard-write` as an
    // unknown permission and already allows writes from a user click.
    if (browserName === 'chromium') await context.grantPermissions(['clipboard-write']);
    const responses = configurationResponses(agents);
    await page.route('**/api/**', async route => {
      const pathname = new URL(route.request().url()).pathname;
      if (/\/api\/agents\/[^/]+\/health$/.test(pathname)) return route.fulfill({ json: { agentId: pathname.split('/')[3], status: 'ready', model: 'fixture-model' } });
      if (pathname in responses) return route.fulfill({ json: responses[pathname] });
      return route.fulfill({ status: 503, json: { error: 'Unavailable in configuration fixture' } });
    });
    await page.goto('/ai-agents');
    if (viewport.name === 'mobile') await page.getByRole('button', { name: 'Configuration', exact: true }).click();
    const configuration = page.getByTestId(viewport.name === 'desktop'
      ? 'ai-agents-configuration-pane'
      : 'ai-agents-mobile-configuration-scroll');

    await expect(configuration.getByRole('button', { name: 'Collapse claude models' })).toBeVisible();
    await expect(configuration.getByRole('button', { name: 'Collapse codex models' })).toBeVisible();
    for (const provider of ['vibe', 'antigravity', 'opencode'] as AgentType[]) {
      await expect(configuration.getByRole('button', { name: `Expand ${provider} models` })).toBeVisible();
    }
    await expect(configuration.getByText('Ready', { exact: true })).toHaveCount(4);
    await expectHeaderRails(configuration);
    const claudeCard = configuration.locator('.coding-agent-card').filter({
      has: page.getByRole('button', { name: /claude models$/ }),
    });
    const opusAlias = claudeCard.getByRole('button', { name: 'Copy opus55', exact: true });
    await expect(opusAlias).toHaveAttribute('title', 'Claude Opus 5.5 — Click to copy opus55');
    const modelRow = opusAlias.locator('xpath=../..');
    await expect(modelRow.getByRole('button', { name: /^Copy / })).toHaveCount(1);
    await expect(modelRow).toHaveCSS('grid-template-rows', /^\d+(?:\.\d+)?px$/);
    await expect(opusAlias).toHaveCSS('background-color', 'rgb(241, 245, 249)');
    await expect(configuration.getByText('ID / Alias', { exact: true })).toHaveCount(0);
    await expect(configuration.getByText('claude', { exact: true })).toHaveCount(1);
    const sentinel = `clipboard-sentinel-${browserName}-${viewport.name}-${Date.now()}`;
    expect(sentinel).not.toBe('opus55');
    await seedClipboard(page, sentinel);
    await opusAlias.click();
    await expect(opusAlias).toHaveText('Copied');
    expect(await readClipboard(page)).toBe('opus55');
    await expect(opusAlias).toHaveText('opus55');

    const overflow = await configuration.evaluate(element => ({ client: element.clientWidth, scroll: element.scrollWidth }));
    expect(overflow.scroll).toBeLessThanOrEqual(overflow.client + 1);
    if (process.env.PROPR_CAPTURE_PREVIEWS) {
      await page.mouse.move(0, 0);
      await configuration.screenshot({ animations: 'disabled', path: `../.propr/previews/coding-agents-${viewport.name}.png` });
    }

    await configuration.getByRole('button', { name: 'Expand antigravity models' }).click();
    const antigravityCard = configuration.locator('.coding-agent-card').filter({
      has: page.getByRole('button', { name: 'Collapse antigravity models' }),
    });
    // Antigravity CLI 1.4.0 dropped Gemini 3.1 Pro, the last legacy Antigravity model.
    await expect(antigravityCard.getByRole('button', { name: /^Show \d+ legacy models?$/ })).toHaveCount(0);
    for (const model of AGENT_MODELS.antigravity) {
      await expect(antigravityCard.getByRole('button', { name: `Copy ${model.shortAlias}`, exact: true })).toHaveCount(1);
    }
    await expect(antigravityCard.getByRole('button', { name: /^Copy / })).toHaveCount(AGENT_MODELS.antigravity.length);
    await expect(antigravityCard.getByRole('button', { name: 'Copy flash36', exact: true })).toHaveCount(0);
    await expect(antigravityCard.getByRole('button', { name: 'Copy flash37', exact: true })).toHaveCount(0);
    await expect(antigravityCard.getByRole('button', { name: 'Copy pro', exact: true })).toHaveCount(0);
    if (process.env.PROPR_CAPTURE_PREVIEWS) {
      await antigravityCard.screenshot({ animations: 'disabled', path: `../.propr/previews/antigravity-models-${viewport.name}.png` });
    }
    await expect(configuration.getByRole('button', { name: 'Copy flash38', exact: true })).toBeVisible();
    await configuration.getByRole('button', { name: 'Collapse claude models' }).click();
    await expect(opusAlias).toBeHidden();
    await expect(configuration.getByRole('button', { name: 'Copy flash38', exact: true })).toBeVisible();
    await configuration.getByRole('button', { name: 'More actions for antigravity' }).click();
    await expect(configuration.getByRole('menuitem', { name: 'Log in' })).toBeFocused();
    const menu = await configuration.getByRole('menu').boundingBox();
    const trigger = await configuration.getByRole('button', { name: 'More actions for antigravity' }).boundingBox();
    const firstModel = await configuration.getByRole('button', { name: 'Copy flash38', exact: true }).locator('xpath=../..').boundingBox();
    expect(menu!.y).toBeGreaterThanOrEqual(trigger!.y + trigger!.height);
    expect(Math.abs(menu!.x + menu!.width - trigger!.x - trigger!.width)).toBeLessThanOrEqual(1);
    expect(firstModel!.y).toBeGreaterThanOrEqual(menu!.y + menu!.height);
    await page.keyboard.press('ArrowDown');
    await expect(configuration.getByRole('menuitem', { name: 'Edit path' })).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(configuration.getByRole('menu')).toHaveCount(0);
    await expect(configuration.getByRole('button', { name: 'More actions for antigravity' })).toBeFocused();

    if (process.env.PROPR_CAPTURE_PREVIEWS && viewport.name === 'desktop') {
      await configuration.getByRole('button', { name: 'More actions for antigravity' }).click();
      await configuration.screenshot({ animations: 'disabled', path: '../.propr/previews/coding-agents-expanded.png' });
    }
  });
}


for (const viewport of [
  { name: 'desktop', width: 1440, height: 1000 },
  { name: 'mobile', width: 320, height: 1000 },
]) {
  test(`${viewport.name} shows agent failures and prominent login with enabled-only checks`, async ({ page }) => {
    await page.setViewportSize(viewport);
    const checked: string[] = [];
    let codexReady = false;
    await page.route('**/api/**', async route => {
      const pathname = new URL(route.request().url()).pathname;
      const healthMatch = pathname.match(/^\/api\/agents\/([^/]+)\/health$/);
      if (healthMatch) {
        checked.push(healthMatch[1]);
        return route.fulfill({ json: {
          agentId: healthMatch[1], model: 'lightweight-model',
          ...(healthMatch[1] === 'codex-config' && !codexReady
            ? { status: 'error', errorCode: 'auth_required', error: 'Your login session has expired. Please log in again.' }
            : healthMatch[1] === 'antigravity-config'
              ? { status: 'error', errorCode: 'rate_limit', error: 'Provider rate limit reached. Try again later.' }
              : { status: 'ready' }),
        } });
      }
      const responses: Record<string, unknown> = {
        ...configurationResponses(agents),
        '/api/config/agent-tank/usage': { enabled: true, agents: {
          antigravity: { name: 'antigravity', usage: { models: [{ model: 'Gemini Flash', percentUsed: 100, resetsIn: '2h' }] } },
        } },
        '/api/agents/codex-config/login-sessions': {
          id: 'fixture-login', agentId: 'codex-config', agentAlias: 'codex', agentType: 'codex',
          status: 'succeeded', output: 'Login completed.', createdAt: new Date().toISOString(),
        },
      };
      if (pathname in responses) return route.fulfill({ json: responses[pathname] });
      return route.fulfill({ status: 503, json: { error: 'Unavailable in configuration fixture' } });
    });
    await page.goto('/ai-agents');
    if (viewport.name === 'mobile') await page.getByRole('button', { name: 'Configuration', exact: true }).click();
    const configuration = page.getByTestId(viewport.name === 'desktop'
      ? 'ai-agents-configuration-pane'
      : 'ai-agents-mobile-configuration-scroll');
    const codexCard = configuration.locator('.coding-agent-card').filter({ has: page.getByRole('button', { name: /codex models$/ }) });
    const claudeCard = configuration.locator('.coding-agent-card').filter({ has: page.getByRole('button', { name: /claude models$/ }) });
    const disabledCard = configuration.locator('.coding-agent-card').filter({ has: page.getByRole('button', { name: /vibe models$/ }) });
    const rateLimitedCard = configuration.locator('.coding-agent-card').filter({ has: page.getByRole('button', { name: /antigravity models$/ }) });
    await expect(codexCard.getByRole('alert')).toContainText('Your login session has expired.');
    await expect(codexCard.getByRole('alert')).toContainText('Authentication expired');
    await expect(rateLimitedCard.getByRole('alert')).toContainText('Rate limit exceeded');
    await expectHeaderRails(configuration);
    await expect(codexCard.getByRole('button', { name: 'Log in', exact: true })).toBeVisible();
    await expect(claudeCard.getByText('Ready', { exact: true })).toBeVisible();
    await expect(claudeCard.locator('.coding-agent-header').getByText('Ready', { exact: true })).toBeVisible();
    await expect(claudeCard.getByRole('button', { name: 'Log in', exact: true })).toHaveCount(0);
    await expect(rateLimitedCard.getByRole('button', { name: 'Log in', exact: true })).toHaveCount(0);
    await expect(rateLimitedCard.getByRole('button', { name: 'View Quota / Usage' })).toBeVisible();
    for (const card of [codexCard, rateLimitedCard]) {
      const retry = card.getByRole('button', { name: 'Check again' });
      await expect(retry).toHaveCSS('border-top-color', 'rgb(203, 213, 225)');
      await expect(retry).toHaveCSS('color', 'rgb(51, 65, 85)');
    }
    await expect(disabledCard.getByText('Checking agent…')).toHaveCount(0);
    expect(checked).not.toContain('vibe-config');
    expect(new Set(checked).size).toBe(4);
    expect(checked).toHaveLength(4);
    const codexModelCount = await codexCard.locator('.coding-agent-name').textContent();
    await codexCard.getByRole('button', { name: 'Collapse codex models' }).click();
    await expect(codexCard.getByRole('alert')).toBeVisible();
    const overflow = await configuration.evaluate(element => ({ client: element.clientWidth, scroll: element.scrollWidth }));
    expect(overflow.scroll).toBeLessThanOrEqual(overflow.client + 1);
    if (process.env.PROPR_CAPTURE_PREVIEWS) {
      await page.mouse.move(0, 0);
      await configuration.screenshot({ animations: 'disabled', path: `../.propr/previews/agent-health-${viewport.name}.png` });
    }
    await rateLimitedCard.getByRole('button', { name: 'View Quota / Usage' }).click();
    await expect(rateLimitedCard.getByRole('region', { name: 'antigravity quota / usage' }).getByText('100%')).toBeVisible();
    if (process.env.PROPR_CAPTURE_PREVIEWS && viewport.name === 'desktop') {
      await rateLimitedCard.screenshot({ animations: 'disabled', path: '../.propr/previews/agent-quota-usage.png' });
    }
    await rateLimitedCard.getByRole('button', { name: 'View Quota / Usage' }).click();
    await rateLimitedCard.getByRole('button', { name: 'Check again' }).click();
    await expect.poll(() => checked.filter(id => id === 'antigravity-config').length).toBe(2);
    await codexCard.getByRole('button', { name: 'Log in', exact: true }).click();
    await expect(page.getByRole('dialog')).toContainText('Log in to codex');
    await expect(page.getByRole('dialog')).toContainText('Login completed. New jobs can now use these credentials.');
    codexReady = true;
    await page.getByRole('button', { name: 'Close', exact: true }).click();
    await expect(codexCard.getByText('Ready', { exact: true })).toBeVisible();
    await expect(codexCard.getByRole('alert')).toHaveCount(0);
    await expect(codexCard.locator('.coding-agent-name')).toHaveText(codexModelCount!);
    expect(checked.filter(id => id === 'codex-config')).toHaveLength(2);
  });
}

for (const viewport of [
  { name: 'desktop', width: 1440, height: 900 },
  { name: 'mobile', width: 320, height: 900 },
]) {
  test(`${viewport.name} refreshes after successful login during a pending health probe`, async ({ page }) => {
    await page.setViewportSize(viewport);
    const codex = agents.find(agent => agent.type === 'codex')!;
    let initialProbe!: import('@playwright/test').Route;
    let refreshedProbe!: import('@playwright/test').Route;
    let checks = 0;
    await page.route('**/api/**', async route => {
      const url = new URL(route.request().url());
      if (url.pathname === '/api/agents/codex-config/health') {
        checks++;
        if (checks === 1) initialProbe = route;
        else {
          expect(url.searchParams.get('fresh')).toBe('true');
          refreshedProbe = route;
        }
        return;
      }
      const responses: Record<string, unknown> = {
        ...configurationResponses([codex]),
        '/api/agents/codex-config/login-sessions': {
          id: 'fixture-login', agentId: 'codex-config', agentAlias: 'codex', agentType: 'codex',
          status: 'succeeded', output: 'Login completed.', createdAt: new Date().toISOString(),
        },
      };
      return route.fulfill(url.pathname in responses
        ? { json: responses[url.pathname] }
        : { status: 503, json: { error: 'Unavailable in configuration fixture' } });
    });
    await page.goto('/ai-agents');
    if (viewport.name === 'mobile') await page.getByRole('button', { name: 'Configuration', exact: true }).click();
    const configuration = page.getByTestId(viewport.name === 'desktop'
      ? 'ai-agents-configuration-pane' : 'ai-agents-mobile-configuration-scroll');
    const card = configuration.locator('.coding-agent-card');
    await expect(card.getByText('Checking agent…')).toBeVisible();
    await expect.poll(() => checks).toBe(1);
    await card.getByRole('button', { name: 'More actions for codex' }).click();
    await card.getByRole('menuitem', { name: 'Log in' }).click();
    await expect(page.getByRole('dialog')).toContainText('Login completed. New jobs can now use these credentials.');
    await page.getByRole('button', { name: 'Close', exact: true }).click();
    await expect.poll(() => checks).toBe(2);
    await initialProbe.fulfill({ json: {
      agentId: codex.id, status: 'error', errorCode: 'auth_required', error: 'Login expired',
    } });
    await expect(card.getByText('Checking agent…')).toBeVisible();
    await expect(card.getByRole('alert')).toHaveCount(0);
    await refreshedProbe.fulfill({ json: { agentId: codex.id, status: 'ready', model: 'gpt-6-luna' } });
    await expect(card.getByText('Ready', { exact: true })).toBeVisible();
    await expect(card.getByRole('alert')).toHaveCount(0);
    if (process.env.PROPR_CAPTURE_PREVIEWS) {
      await page.mouse.move(0, 0);
      await card.screenshot({ animations: 'disabled', path: `../.propr/previews/post-login-health-${viewport.name}.png` });
    }
  });
}
