import { expect, test } from '@playwright/test';
import type { AgentConfig } from '../src/api/proprTypes';
import { capture, mockConfiguration } from './coding-agents-configuration.fixtures';

for (const viewport of [{ width: 1440, height: 900 }, { width: 320, height: 740 }]) {
  test(`agent setup stays usable at ${viewport.width}px`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await mockConfiguration(page, [], () => undefined);
    await page.goto('/ai-agents');
    if (viewport.width === 320) {
      await page.getByRole('button', { name: 'Configuration', exact: true }).click();
    }
    await page.getByRole('button', { name: 'Add first agent' }).click();

    const dialog = page.getByRole('dialog', { name: 'Add new agent' });
    const alias = dialog.getByRole('textbox', { name: 'ID / Alias' });
    await expect(alias).toHaveAttribute('autocomplete', 'off');
    await expect(alias).toHaveValue('claude');
    await expect(dialog.getByRole('button', { name: 'Log in to a new account' })).toBeVisible();
    await expect(dialog.getByRole('combobox', { name: 'CLI Version' })).toHaveValue('default');
    await expect(dialog.getByText(/agent-credentials\/[\da-f-]{20,}/)).toHaveCount(0);

    const models = dialog.getByRole('table', { name: 'Supported models' });
    const opener = dialog.getByText('Supported models', { exact: true });
    if (!(await models.isVisible())) await opener.click();
    await expect(models.getByRole('checkbox', { name: 'Claude Haiku 5.5' })).toBeChecked();
    const opus = models.getByRole('checkbox', { name: 'Claude Opus 5.5' });
    const opusDefault = models.getByRole('radio', { name: 'Set Claude Opus 5.5 as default' });
    await opusDefault.check();
    await opus.uncheck();
    await expect(opusDefault).toBeDisabled();
    await expect(models.getByRole('radio', { checked: true })).toHaveCount(1);

    const label = models.getByRole('textbox', { name: 'Custom label for Claude Sonnet 5.5' });
    await expect(label).toHaveAttribute('placeholder', 'llm-claude-sonnet55');
    await label.fill('llm-test-sonnet');
    await models.getByRole('button', { name: 'Reset GitHub label for Claude Sonnet 5.5' }).click();
    await expect(label).toHaveValue('');

    const bounds = await dialog.evaluate(element => ({
      width: element.clientWidth,
      scrollWidth: element.scrollWidth,
      right: element.getBoundingClientRect().right,
      viewport: window.innerWidth,
    }));
    expect(bounds.scrollWidth - bounds.width).toBeLessThanOrEqual(1);
    expect(bounds.right).toBeLessThanOrEqual(bounds.viewport);
    await expect(dialog.getByRole('button', { name: 'Add Agent & Log In' })).toBeInViewport();
    await capture(page, dialog, `agent-guided-setup-${viewport.width}`);

    await dialog.focus();
    await page.keyboard.press('Shift+Tab');
    await expect(dialog.getByRole('button', { name: 'Add Agent & Log In' })).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(dialog.getByRole('checkbox', { name: 'Enabled', exact: true })).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Add first agent' })).toBeFocused();
  });
}

test('normal Claude sign-in shows a provider action and accepts a code without terminal UI', async ({ page }) => {
  await page.setViewportSize({ width: 1100, height: 850 });
  const authUrl = 'https://claude.com/cai/oauth/authorize?code=true&client_id=synthetic-client&response_type=code&redirect_uri=https%3A%2F%2Fplatform.claude.com%2Foauth%2Fcode%2Fcallback&code_challenge=test-challenge&code_challenge_method=S256&state=synthetic-state';
  const output = [
    'Warning: GH_TOKEN environment variable not set',
    'Opening browser to sign in…',
    "If the browser didn’t open, visit:",
    authUrl,
    'Paste code here if prompted >',
  ].join('\n');
  let saved: AgentConfig | undefined;
  let receivedInput: string | undefined;
  const sessionId = 'synthetic-guided-signin';
  const session = () => ({
    id: sessionId, agentId: saved?.id, agentType: 'claude',
    status: receivedInput ? 'succeeded' : 'running', output: receivedInput ? '' : output,
    createdAt: new Date().toISOString(),
  });
  await mockConfiguration(page, [], (route, { pathname }) => {
    if (pathname === '/api/config/agents' && route.request().method() === 'POST') {
      [saved] = route.request().postDataJSON().agents;
      return route.fulfill({ json: { agents: [saved] } });
    }
    const base = `/api/agents/${saved?.id}/login-sessions`;
    if (pathname === base || pathname === `${base}/${sessionId}`) {
      return route.fulfill({ json: session() });
    }
    if (pathname === `${base}/${sessionId}/input`) {
      receivedInput = route.request().postDataJSON().input;
      return route.fulfill({ json: session() });
    }
  });
  await page.goto('/ai-agents');
  await page.getByRole('button', { name: 'Add first agent' }).click();
  await page.getByRole('dialog', { name: 'Add new agent' })
    .getByRole('button', { name: 'Add Agent & Log In' }).click();
  const dialog = page.getByRole('dialog', { name: 'Log in to claude' });
  await expect(dialog.getByRole('link', { name: /open .*sign.in/i })).toHaveAttribute('href', authUrl);
  await expect(dialog.getByText('Warning: GH_TOKEN environment variable not set', { exact: false })).not.toBeVisible();
  await capture(page, dialog, 'claude-guided-signin');
  await dialog.getByRole('textbox', { name: /code/i }).fill('synthetic-code');
  await dialog.getByRole('button', { name: /submit|send|verify/i }).click();
  await expect.poll(() => receivedInput).toBe('synthetic-code\n');
  await expect(dialog.getByRole('button', { name: 'Done', exact: true })).toBeVisible();
});

test('Pi offers shipped providers and presents its Codex device code without a local input', async ({ page }) => {
  const deviceCode = 'TEST-12345';
  let saved: AgentConfig | undefined;
  let provider: string | undefined;
  await mockConfiguration(page, [], (route, { pathname }) => {
    if (pathname === '/api/config/agents' && route.request().method() === 'POST') {
      [saved] = route.request().postDataJSON().agents;
      return route.fulfill({ json: { agents: [saved] } });
    }
    const base = `/api/agents/${saved?.id}/login-sessions`;
    if (pathname === base || pathname === `${base}/pi-device-fixture`) {
      if (pathname === base) provider = route.request().postDataJSON().provider;
      return route.fulfill({ json: {
        id: 'pi-device-fixture', agentId: saved?.id, agentType: 'pi', provider,
        status: 'running', createdAt: new Date().toISOString(),
        output: [
          'Executing command: pi auth login',
          'Select OpenAI Codex login method: Device code login (headless)',
          `Open https://auth.openai.com/codex/device and enter code: ${deviceCode}`,
          'Waiting for authentication...',
        ].join('\n'),
      } });
    }
  });

  await page.goto('/ai-agents');
  await page.getByRole('button', { name: 'Add first agent' }).click();
  const setup = page.getByRole('dialog', { name: 'Add new agent' });
  await setup.getByRole('button', { name: 'pi', exact: true }).click();
  await setup.getByRole('button', { name: 'Add Agent & Log In' }).click();

  const dialog = page.getByRole('dialog', { name: 'Log in to pi' });
  const providers = dialog.getByRole('combobox', { name: 'Provider' });
  await expect(providers.locator('option[value="github-copilot"]')).toHaveCount(1);
  await expect(providers.locator('option[value="amazon-bedrock"]')).toHaveCount(1);
  await expect(providers.locator('option[value="xiaomi-token-plan-sgp"]')).toHaveCount(1);
  await providers.selectOption('openai-codex');
  await dialog.getByRole('button', { name: 'Start login' }).click();
  await expect(dialog.getByRole('link', { name: /open .*sign.in/i })).toHaveAttribute('href', 'https://auth.openai.com/codex/device');
  await expect(dialog.getByText(deviceCode, { exact: true })).toBeVisible();
  await expect(dialog.getByRole('button', { name: 'Copy code' })).toBeVisible();
  await expect(dialog.getByRole('textbox')).toHaveCount(0);
  await expect(dialog.getByText('Waiting for authentication...', { exact: false })).not.toBeVisible();
  await capture(page, dialog, 'pi-codex-guided-signin');
  expect(provider).toBe('openai-codex');
});
