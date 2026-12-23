import { expect, test, type Locator, type Page, type Route } from '@playwright/test';
import { AGENT_DEFAULTS, AGENT_MODELS } from '@propr/shared';
import type { AgentConfig } from '../src/api/proprTypes';
import { capture, mockConfiguration, mockPiSetup, mockPiWithSavedGeminiKey, piAstra, piDiscoveryResponse } from './coding-agents-configuration.fixtures';

const agents = (['claude', 'codex', 'vibe', 'antigravity', 'opencode'] as const).map(type => ({
  id: `${type}-config`,
  type,
  alias: type,
  enabled: type !== 'vibe',
  dockerImage: 'propr/agent:test',
  configPath: AGENT_DEFAULTS[type].configPath,
  supportedModels: AGENT_MODELS[type].map(model => model.id),
  defaultModel: type === 'claude' ? 'claude-opus-5-6' : type === 'codex' ? 'gpt-6.1-sol' : AGENT_MODELS[type][0].id,
}));

async function openConfiguration(page: Page, mobile = false) {
  await page.goto('/ai-agents');
  if (mobile) await page.getByRole('button', { name: 'Configuration', exact: true }).click();
  return page.getByTestId(mobile ? 'ai-agents-mobile-configuration-scroll' : 'ai-agents-configuration-pane');
}

function agentCard(configuration: Locator, alias: string) {
  return configuration.locator('.coding-agent-card').filter({
    has: configuration.page().getByRole('button', { name: new RegExp(` ${alias} models$`) }),
  });
}

const codexLoginResponse = {
  '/api/agents/codex-config/login-sessions': {
    id: 'fixture-login', agentId: 'codex-config', agentAlias: 'codex', agentType: 'codex',
    status: 'succeeded', output: 'Login completed.', createdAt: new Date().toISOString(),
  },
};

async function expectHeaderRails(configuration: Locator) {
  const rails = await configuration.locator('.coding-agent-header').evaluateAll(elements => elements.map(element => {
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

test('adding Pi logs in first, discovers models and saves a ready default', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  const saved = await mockPiSetup(page);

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
  const model = provider.getByRole('checkbox', { name: 'Pi GPT-6.3 Astra' });
  await expect(model).not.toBeChecked();
  await model.check();
  await expect(provider.getByRole('radio', { name: 'Set Pi GPT-6.3 Astra as default' })).toBeChecked();
  await expect(editor.getByText('Available after login').locator('..')).not.toHaveAttribute('open');
  await capture(page, editor, 'pi-discovered-models');
  await editor.getByRole('button', { name: 'Save Changes' }).click();
  await expect(editor).toHaveCount(0);
  expect(saved()).toMatchObject({ supportedModels: [piAstra], defaultModel: piAstra });

  await page.getByRole('button', { name: 'More actions for pi' }).click();
  await page.getByRole('menuitem', { name: 'Edit models' }).click();
  await expect(model).toBeChecked();
  await editor.getByRole('button', { name: 'Cancel' }).click();
  const refreshing = page.waitForRequest(request => request.url().endsWith('/discovered-models/refresh'));
  await page.locator('.coding-agent-card').getByRole('button', { name: 'Discover models', exact: true }).click();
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
  const saved = await mockPiSetup(page, pi);
  let releaseDiscovery!: () => void;
  const discovery = new Promise<void>(resolve => { releaseDiscovery = resolve; });
  await page.route(`**/api/agents/${pi.id}/discovered-models/refresh`, route => discovery.then(() => route.fallback()));

  const card = (await openConfiguration(page)).locator('.coding-agent-card');
  const alert = card.getByRole('alert');
  await expect(alert).toContainText('Not signed in');
  await card.getByRole('button', { name: 'Log in', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Log in to pi' });
  const provider = dialog.getByRole('combobox', { name: 'Provider' });
  await expect(provider).toHaveValue('anthropic');
  await expect(dialog.getByText('Unlocks Pi Claude Opus 5.6, Pi Claude Sonnet 5.6, Pi Claude Opus 5.5, Pi Claude Sonnet 5.5.')).toBeVisible();
  await provider.selectOption('openai-codex');
  await expect(dialog.getByText('Unlocks Pi GPT-6.3 Astra, Pi GPT-6.2 Astra.')).toBeVisible();
  await dialog.getByRole('button', { name: 'Start login' }).click();
  const editor = page.getByRole('dialog', { name: 'Edit models for pi' });
  const checking = editor.getByRole('status').filter({ hasText: 'Checking models…' });
  try {
    await expect(checking).toBeVisible();
    await expect(editor.getByRole('button', { name: 'Discover models', exact: true })).toBeDisabled();
    await capture(page, editor.getByTestId('pi-model-discovery'), 'pi-checking-models');
  } finally {
    releaseDiscovery();
  }
  await expect(checking).toHaveCount(0);
  await expect(editor.getByRole('button', { name: 'Make Pi GPT-6.3 Astra the default' })).toBeVisible();
  await editor.getByRole('button', { name: 'Cancel' }).click();

  await expect(alert).toContainText('Default model needs login');
  await expect(alert).toContainText('Credentials are available for OpenAI (ChatGPT subscription).');
  await expect(alert).toContainText('To use the default model, Pi Claude Opus 5.6, log in to Anthropic.');
  await card.getByRole('button', { name: 'Expand pi models' }).click();
  await expect(card.getByRole('button', { name: /Select Pi GPT-6.3 Astra.*Ready/ })).toBeEnabled();
  await expect(card.getByRole('button', { name: /Select Pi Claude Opus 5\.6/ })).toBeEnabled();
  await card.getByRole('button', { name: 'Check again' }).click();
  const disclosure = card.getByText('Available after login', { exact: false });
  await expect(disclosure.locator('..')).not.toHaveAttribute('open');
  await capture(page, card, 'pi-card-actions');
  await disclosure.click();
  await expect(card.getByRole('button', { name: /Select Pi Claude Opus 5\.6.*Needs login/ })).toBeDisabled();

  await card.getByRole('button', { name: 'Log in', exact: true }).click();
  await expect(provider).toHaveValue('openai-codex');
  await expect(provider.locator('option[value="openai-codex"]')).toContainText('Logged in');
  await capture(page, dialog, 'pi-login-provider');
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await card.getByRole('button', { name: 'Edit models', exact: true }).click();
  await editor.getByRole('button', { name: 'Make Pi GPT-6.3 Astra the default' }).click();
  await editor.getByRole('button', { name: 'Save Changes' }).click();
  await expect(editor).toHaveCount(0);
  expect(saved()?.defaultModel).toBe(piAstra);
});

test('clearing a saved Pi key disables its default and allows switching to a stored login', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1100 });
  const saved = await mockPiWithSavedGeminiKey(page);

  const configuration = await openConfiguration(page);
  await configuration.getByRole('button', { name: 'More actions for pi' }).click();
  await configuration.getByRole('menuitem', { name: 'Edit agent' }).click();
  const editor = page.getByRole('dialog', { name: 'Edit agent' });
  const google = editor.getByRole('region', { name: 'Google Gemini' });
  await expect(google.getByRole('radio', { name: 'Set Pi Gemini 4 Argon as default' })).toBeChecked();
  await editor.getByRole('textbox', { name: /^GEMINI_API_KEY/ }).fill('');
  await expect(google).toHaveCount(0);
  await editor.getByRole('button', { name: 'Save Changes' }).click();
  expect(saved()).toBeUndefined();
  await expect(editor.getByText('Select a default model from a provider with credentials.')).toBeVisible();
  const discovery = editor.getByTestId('pi-model-discovery');
  await discovery.scrollIntoViewIfNeeded();
  await capture(page, discovery, 'pi-default-after-saved-key-removal');
  await editor.getByText('Available after login').click();
  await expect(editor.getByRole('radio', { name: 'Set Pi Gemini 4 Argon as default' })).toBeDisabled();
  await editor.getByRole('button', { name: 'Make Pi GPT-6.3 Astra the default' }).click();
  await editor.getByRole('button', { name: 'Save Changes' }).click();
  await expect(editor).toHaveCount(0);
  expect(saved()?.defaultModel).toBe(piAstra);
  expect(saved()?.envVars).toBeUndefined();
});

test('a Pi agent using existing config saves its first model with a key entered in the editor', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1100 });
  const pi = {
    id: 'pi-config', type: 'pi', alias: 'pi', enabled: true, dockerImage: 'propr/agent:test',
    configPath: '~/.pi/agent', supportedModels: [],
  } satisfies AgentConfig;
  let saved: AgentConfig | undefined;
  await mockConfiguration(page, [pi], (route, { pathname }) => {
    if (pathname === '/api/config/agents' && route.request().method() === 'POST') {
      [saved] = route.request().postDataJSON().agents;
      return route.fulfill({ json: { agents: [saved] } });
    }
    if (pathname === `/api/agents/${pi.id}/discovered-models`) {
      const { catalog, ...response } = piDiscoveryResponse(pi);
      return route.fulfill({ json: {
        ...response, providers: [], models: [], catalog: catalog.map(model => ({ ...model, credentialed: false })),
      } });
    }
  });

  const configuration = await openConfiguration(page);
  await configuration.getByRole('button', { name: 'More actions for pi' }).click();
  await configuration.getByRole('menuitem', { name: 'Edit agent' }).click();
  const editor = page.getByRole('dialog', { name: 'Edit agent' });
  await expect(editor.getByText('Log in to a provider to discover its models.')).toBeVisible();
  await editor.getByRole('combobox', { name: 'Pi model provider' }).selectOption('google');
  await editor.getByLabel('Pi model', { exact: true }).fill('Pi Gemini 4 Argon');
  await editor.getByRole('button', { name: 'Add', exact: true }).click();
  await editor.getByRole('button', { name: 'Save Changes' }).click();
  await expect(editor.getByText('Select a default model from a provider with credentials.')).toBeVisible();

  await editor.getByRole('textbox', { name: /^GEMINI_API_KEY/ }).fill(' fixture-gemini-key ');
  const google = editor.getByRole('region', { name: 'Google Gemini' });
  const defaultRadio = google.getByRole('radio', { name: 'Set Pi Gemini 4 Argon as default' });
  await expect(defaultRadio).toBeChecked();
  await expect(defaultRadio).toBeEnabled();
  await editor.getByRole('textbox', { name: /^GEMINI_API_KEY/ }).fill(' ');
  await editor.getByRole('button', { name: 'Save Changes' }).click();
  expect(saved).toBeUndefined();
  await editor.getByRole('textbox', { name: /^GEMINI_API_KEY/ }).fill(' fixture-gemini-key ');
  await expect(defaultRadio).toBeChecked();
  await editor.getByRole('button', { name: 'Cancel' }).focus();
  await capture(page, editor, 'pi-model-default-with-draft-key');

  await editor.getByRole('button', { name: 'Save Changes' }).click();
  await expect(editor).toHaveCount(0);
  expect(saved).toMatchObject({
    defaultModel: 'pi-google/gemini-4-argon',
    supportedModels: ['pi-google/gemini-4-argon'],
    envVars: { GEMINI_API_KEY: 'fixture-gemini-key' },
  });
});

// Use keyboard paste because WebKit rejects navigator.clipboard.readText() from automation.
async function readClipboard(page: Page, seed?: string) {
  await page.evaluate(() => {
    const probe = document.createElement('textarea');
    probe.id = 'clipboard-probe';
    probe.style.cssText = 'position:fixed;left:0;top:0;width:8px;height:8px;opacity:0';
    document.body.append(probe);
  });
  const probe = page.locator('#clipboard-probe');
  try {
    await probe.focus();
    if (seed !== undefined) {
      await probe.fill(seed);
      await page.keyboard.press('ControlOrMeta+A');
      await page.keyboard.press('ControlOrMeta+C');
      await probe.fill('');
    }
    await page.keyboard.press('ControlOrMeta+V');
    return await probe.inputValue();
  } finally {
    await probe.evaluate(element => element.remove());
  }
}

for (const [name, width] of [['desktop', 1440], ['mobile', 320]] as const) {
  const viewport = { width, height: 900 };
  test(`${name} keeps model aliases compact and providers independently collapsible`, async ({ page, context, browserName }) => {
    await page.setViewportSize(viewport);
    // Only Chromium gates the click-driven writeText behind a grant; WebKit rejects `clipboard-write` as an
    // unknown permission and already allows writes from a user click.
    if (browserName === 'chromium') await context.grantPermissions(['clipboard-write']);
    await mockConfiguration(page, agents, (route, { pathname }) => {
      if (/\/api\/agents\/[^/]+\/health$/.test(pathname)) return route.fulfill({ json: { agentId: pathname.split('/')[3], status: 'ready', model: 'fixture-model' } });
    });
    const configuration = await openConfiguration(page, name === 'mobile');

    for (const { type } of agents) {
      const action = type === 'claude' || type === 'codex' ? 'Collapse' : 'Expand';
      await expect(configuration.getByRole('button', { name: `${action} ${type} models` })).toBeVisible();
    }
    await expect(configuration.getByText('Ready', { exact: true })).toHaveCount(4);
    await expectHeaderRails(configuration);
    const claudeCard = agentCard(configuration, 'claude');
    const opusAlias = claudeCard.getByRole('button', { name: 'Copy opus56', exact: true });
    await expect(opusAlias).toHaveAttribute('title', 'Claude Opus 5.6 — Click to copy opus56');
    const modelRow = opusAlias.locator('xpath=../..');
    await expect(modelRow.getByRole('button', { name: /^Copy / })).toHaveCount(1);
    await expect(modelRow).toHaveCSS('grid-template-rows', /^\d+(?:\.\d+)?px$/);
    await expect(opusAlias).toHaveCSS('background-color', 'rgb(241, 245, 249)');
    await expect(configuration.getByText('ID / Alias', { exact: true })).toHaveCount(0);
    await expect(configuration.getByText('claude', { exact: true })).toHaveCount(1);
    const sentinel = `clipboard-sentinel-${browserName}-${name}-${Date.now()}`;
    // A fresh context can still see clipboard contents from earlier tests.
    expect(await readClipboard(page, sentinel)).toBe(sentinel);
    await opusAlias.click();
    await expect(opusAlias).toHaveText('Copied');
    expect(await readClipboard(page)).toBe('opus56');
    await expect(opusAlias).toHaveText('opus56');

    expect(await configuration.evaluate(element => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(1);
    await capture(page, configuration, `coding-agents-${name}`);

    await configuration.getByRole('button', { name: 'Expand antigravity models' }).click();
    const antigravityCard = agentCard(configuration, 'antigravity');
    // Antigravity CLI 1.4.0 dropped Gemini 3.1 Pro, the last legacy Antigravity model.
    await expect(antigravityCard.getByRole('button', { name: /^Show \d+ legacy models?$/ })).toHaveCount(0);
    for (const model of AGENT_MODELS.antigravity) {
      await expect(antigravityCard.getByRole('button', { name: `Copy ${model.shortAlias}`, exact: true })).toHaveCount(1);
    }
    await expect(antigravityCard.getByRole('button', { name: /^Copy / })).toHaveCount(AGENT_MODELS.antigravity.length);
    await expect(antigravityCard.getByRole('button', { name: /^Copy (flash36|flash37|flash38|argon|pro)$/ })).toHaveCount(0);
    await capture(page, antigravityCard, `antigravity-models-${name}`);
    await expect(configuration.getByRole('button', { name: 'Copy hydrogen', exact: true })).toBeVisible();
    await configuration.getByRole('button', { name: 'Collapse claude models' }).click();
    await expect(opusAlias).toBeHidden();
    await expect(configuration.getByRole('button', { name: 'Copy hydrogen', exact: true })).toBeVisible();
    const trigger = configuration.getByRole('button', { name: 'More actions for antigravity' });
    await trigger.scrollIntoViewIfNeeded();
    const firstModel = antigravityCard.getByRole('button', { name: 'Copy hydrogen', exact: true });
    const before = await firstModel.boundingBox();
    await trigger.click();
    await expect(configuration.getByRole('menuitem', { name: 'Log in' })).toBeFocused();
    const menu = configuration.getByRole('menu');
    const anchor = (await trigger.boundingBox())!;
    const overlay = (await menu.boundingBox())!;
    expect(await firstModel.boundingBox()).toEqual(before);
    expect(overlay.y >= anchor.y + anchor.height || overlay.y + overlay.height <= anchor.y).toBe(true);
    expect(Math.abs(overlay.x + overlay.width - anchor.x - anchor.width)).toBeLessThanOrEqual(1);
    await expect(menu).toBeInViewport({ ratio: 1 });
    await page.keyboard.press('ArrowDown');
    await expect(configuration.getByRole('menuitem', { name: 'Edit agent' })).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(configuration.getByRole('menu')).toHaveCount(0);
    await expect(configuration.getByRole('button', { name: 'More actions for antigravity' })).toBeFocused();

    if (process.env.PROPR_CAPTURE_PREVIEWS && name === 'desktop') {
      await configuration.getByRole('button', { name: 'More actions for antigravity' }).click();
      await capture(page, configuration, 'coding-agents-expanded');
    }
  });

  test(`${name} shows agent failures and prominent login with enabled-only checks`, async ({ page }) => {
    await page.setViewportSize({ ...viewport, height: 1000 });
    const checked: string[] = [];
    let codexReady = false;
    await mockConfiguration(page, agents, (route, { pathname }) => {
      const [, agentId] = pathname.match(/^\/api\/agents\/([^/]+)\/health$/) ?? [];
      if (agentId) {
        checked.push(agentId);
        return route.fulfill({ json: {
          agentId, model: 'lightweight-model',
          ...(agentId === 'codex-config' && !codexReady
            ? { status: 'error', errorCode: 'auth_required', error: 'Your login session has expired. Please log in again.' }
            : agentId === 'antigravity-config'
              ? { status: 'error', errorCode: 'rate_limit', error: 'Analysis failed: error: Individual quota reached. Resets in 93h37m0s.\nAGY_ERROR: {"error_id":"internal"}' }
              : { status: 'ready' }),
        } });
      }
    }, {
      ...codexLoginResponse,
      '/api/config/agent-tank/usage': { enabled: true, agents: {
        antigravity: { name: 'antigravity', usage: { models: [{ model: 'Gemini Flash', percentUsed: 100, resetsIn: '2h' }] } },
      } },
    });
    const configuration = await openConfiguration(page, name === 'mobile');
    const codexCard = agentCard(configuration, 'codex');
    const claudeCard = agentCard(configuration, 'claude');
    const disabledCard = agentCard(configuration, 'vibe');
    const rateLimitedCard = agentCard(configuration, 'antigravity');
    await expect(codexCard.getByRole('alert')).toContainText('Your login session has expired.');
    await expect(codexCard.getByRole('alert')).toContainText('Authentication expired');
    await expect(rateLimitedCard.getByRole('alert').locator('p')).toHaveText(['Rate limit exceeded', 'Antigravity quota resets in 3 days and 21 hours.']);
    await expectHeaderRails(configuration);
    await expect(codexCard.getByRole('button', { name: 'Log in', exact: true })).toBeVisible();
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
    expect([...checked].sort()).toEqual(agents.filter(agent => agent.enabled).map(agent => agent.id).sort());
    const codexModelCount = await codexCard.locator('.coding-agent-name').textContent();
    await codexCard.getByRole('button', { name: 'Collapse codex models' }).click();
    await expect(codexCard.getByRole('alert')).toBeVisible();
    expect(await configuration.evaluate(element => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(1);
    await capture(page, configuration, `agent-health-${name}`);
    await rateLimitedCard.getByRole('button', { name: 'View Quota / Usage' }).click();
    await expect(rateLimitedCard.getByRole('region', { name: 'antigravity quota / usage' }).getByText('100%')).toBeVisible();
    if (name === 'desktop') await capture(page, rateLimitedCard, 'agent-quota-usage');
    await rateLimitedCard.getByRole('button', { name: 'View Quota / Usage' }).click();
    await rateLimitedCard.getByRole('button', { name: 'Check again' }).click();
    await expect.poll(() => checked.filter(id => id === 'antigravity-config').length).toBe(2);
    await codexCard.getByRole('button', { name: 'Log in', exact: true }).click();
    await expect(page.getByRole('dialog')).toContainText('Log in to codex');
    await expect(page.getByRole('dialog')).toContainText('Sign-in completed for this agent.');
    codexReady = true;
    await page.getByRole('button', { name: 'Done', exact: true }).click();
    await expect(codexCard.getByText('Ready', { exact: true })).toBeVisible();
    await expect(codexCard.getByRole('alert')).toHaveCount(0);
    await expect(codexCard.locator('.coding-agent-name')).toHaveText(codexModelCount!);
    expect(checked.filter(id => id === 'codex-config')).toHaveLength(2);
  });

  test(`${name} refreshes after successful login during a pending health probe`, async ({ page }) => {
    await page.setViewportSize(viewport);
    const codex = agents.find(agent => agent.type === 'codex')!;
    let initialProbe!: Route;
    let refreshedProbe!: Route;
    let checks = 0;
    await mockConfiguration(page, [codex], (route, url) => {
      if (url.pathname !== '/api/agents/codex-config/health') return;
      checks++;
      if (checks === 1) initialProbe = route;
      else {
        expect(url.searchParams.get('fresh')).toBe('true');
        refreshedProbe = route;
      }
      // Keep these probes pending until the test fulfills them in order.
      return Promise.resolve();
    }, codexLoginResponse);
    const card = (await openConfiguration(page, name === 'mobile')).locator('.coding-agent-card');
    await expect(card.getByText('Checking agent…')).toBeVisible();
    await expect.poll(() => checks).toBe(1);
    await card.getByRole('button', { name: 'More actions for codex' }).click();
    await card.getByRole('menuitem', { name: 'Log in' }).click();
    await expect(page.getByRole('dialog')).toContainText('Sign-in completed for this agent.');
    await page.getByRole('button', { name: 'Done', exact: true }).click();
    await expect.poll(() => checks).toBe(2);
    await initialProbe.fulfill({ json: { agentId: codex.id, status: 'error', errorCode: 'auth_required', error: 'Login expired' } });
    await expect(card.getByText('Checking agent…')).toBeVisible();
    await expect(card.getByRole('alert')).toHaveCount(0);
    await refreshedProbe.fulfill({ json: { agentId: codex.id, status: 'ready', model: 'gpt-6-luna' } });
    await expect(card.getByText('Ready', { exact: true })).toBeVisible();
    await expect(card.getByRole('alert')).toHaveCount(0);
    await capture(page, card, `post-login-health-${name}`);
  });
}
