import { expect, test, type Locator } from '@playwright/test';
import type { AgentConfig } from '../src/api/proprTypes';
import { capture, mockConfiguration } from './coding-agents-configuration.fixtures';

const primary = 'dot-gpt-6.3-astra';

function holdFreshCheck() {
  let complete: () => void = () => undefined;
  let requests = 0;
  const pending = new Promise<void>(resolve => { complete = resolve; });
  return {
    respond: () => { requests += 1; return pending; },
    async verify(scope: Locator, setup: Locator) {
      const check = scope.getByRole('button', { name: 'Refresh status' });
      await check.focus();
      await check.press('Enter');
      try {
        await expect(setup).toContainText('Checking…');
        await expect(check).toBeFocused();
        await expect(check).toHaveAttribute('aria-disabled', 'true');
        await check.press('Enter');
        await check.press('Space');
        await check.evaluate(button => (button as HTMLButtonElement).click());
        await expect(check).toBeFocused();
      } finally {
        complete();
      }
      await expect(check).not.toHaveAttribute('aria-disabled', 'true');
      await expect(check).toBeFocused();
      expect(requests).toBe(1);
    },
  };
}

for (const width of [1440, 320]) {
  test.describe(`Dot configuration at ${width}px`, () => {
    test.use({ hasTouch: width === 320 });

    test(`Dot displays optional subagent defaults and keeps the primary model at ${width}px`, async ({ page }) => {
      await page.setViewportSize({ width, height: 900 });
      const mobile = width === 320;
      let agents: AgentConfig[] = [];
      let healthRequests = 0;
      const submissions: AgentConfig[] = [];
      const freshCheck = holdFreshCheck();
      await mockConfiguration(page, [], (route, { pathname, searchParams }) => {
        if (agents[0] && pathname === '/api/agents/' + agents[0].id + '/health') {
          healthRequests += 1;
          const json = { agentId: agents[0].id, status: agents[0].enabled ? 'ready' : 'disabled', dotSetupStatus: 'configured',
            dotSetupChecks: { mcpHttps: 'verified', workerRegistration: 'verified',
              workerPolling: searchParams.get('fresh') === 'true' ? 'verified' : 'not_verified' } };
          if (searchParams.get('fresh') === 'true') return freshCheck.respond().then(() => route.fulfill({ json }));
          return route.fulfill({ json });
        }
        if (pathname !== '/api/config/agents') return;
        if (route.request().method() === 'POST') {
          const requested: AgentConfig[] = route.request().postDataJSON().agents;
          submissions.push(requested[0]);
          agents = requested.map(({ dotSubagentDefaults, ...agent }) => Object.keys(dotSubagentDefaults ?? {}).length
            ? { ...agent, dotSubagentDefaults } : agent);
        }
        return route.fulfill({ json: { agents } });
      });
      await page.goto('/ai-agents');
      if (width < 768) await page.getByRole('button', { name: 'Configuration', exact: true }).click();
      await page.getByRole('button', { name: width < 768 ? '+ Add' : '+ Add Agent', exact: true }).click();

      const added = page.getByRole('dialog', { name: 'Add new agent' });
      await expect(added.getByRole('group', { name: 'Subagent defaults' })).toHaveCount(0);
      const dot = added.getByRole('button', { name: 'Dot', exact: true });
      await expect(dot.getByTestId('dot-provider-logo')).toHaveAttribute('aria-hidden', 'true');
      await dot.click();
      await expect(added.getByText('Primary Dot model', { exact: true })).toBeVisible();
      await expect(added.getByText(/Chosen by the worker/)).toBeVisible();
      await expect(added.getByRole('table')).toHaveCount(0);
      const setup = added.locator('details').filter({ hasText: 'Dot worker setup' });
      await expect(setup).not.toHaveAttribute('open', '');
      await expect(setup).toContainText('Not checked');
      await setup.locator('summary').focus();
      await page.keyboard.press('Enter');
      await expect(setup.getByText('Unverified', { exact: true })).toHaveCount(3);
      await expect(added.getByRole('button', { name: 'Refresh status' })).toHaveCount(0);
      await page.keyboard.press('Enter');
      await expect(added.getByText('Subagent defaults', { exact: true })).toBeVisible();
      await expect(added.getByRole('combobox', { name: 'Subagent reasoning effort' })).toHaveValue('');

      const model = added.getByRole('combobox', { name: 'Subagent model', exact: true });
      const effort = added.getByRole('combobox', { name: 'Subagent reasoning effort' });
      await model.selectOption(':custom');
      await added.getByRole('textbox', { name: 'Custom subagent model ID' }).fill('bad model');
      await added.getByRole('button', { name: 'Add Agent', exact: true }).click();
      await expect(added.getByRole('alert')).toHaveText(/Enter a lowercase model ID/);
      expect(submissions).toHaveLength(0);

      await model.selectOption({ label: 'GPT-6.3 Astra' });
      await effort.selectOption('ultra');
      await model.selectOption('gpt-5.5');
      await expect(effort.getByRole('option', { name: 'Ultra' })).toHaveCount(0);
      await expect(effort).toHaveValue('');
      await expect(added.getByText(/Ultra is not supported by this model/)).toBeVisible();
      await model.selectOption('gpt-6.3-astra');
      await effort.selectOption('ultra');
      await added.getByText('GitHub trigger', { exact: true }).click();
      await added.getByRole('textbox', { name: 'Custom GitHub trigger' }).fill('dot-review');
      await added.getByText('GitHub trigger', { exact: true }).click();
      await expect(added.getByRole('group', { name: 'Subagent defaults' })).toHaveAccessibleDescription(/do not change the primary Dot model/);
      const geometry = await added.getByRole('group', { name: 'Subagent defaults' }).evaluate(node => ({
        content: node.scrollWidth, visible: node.clientWidth,
      }));
      expect(geometry.content).toBeLessThanOrEqual(geometry.visible + 1);
      await capture(page, added, `dot-subagent-defaults-${width}`);
      if (!mobile) {
        await added.getByRole('checkbox', { name: 'Enabled' }).focus();
        await page.keyboard.press('Space');
      }
      await added.getByRole('button', { name: 'Add Agent', exact: true }).click();
      await expect.poll(() => submissions[0]).toMatchObject({
        type: 'dot', defaultModel: primary, supportedModels: [primary],
        dotSubagentDefaults: { model: 'gpt-6.3-astra', reasoningEffort: 'ultra' },
        modelCustomLabels: { [primary]: 'dot-review' },
      });
      await expect(added).toBeHidden();

      await page.getByRole('button', { name: 'More actions for dot' }).click();
      await page.getByRole('menuitem', { name: 'Edit agent' }).click();
      const editor = page.getByRole('dialog', { name: 'Edit agent' });
      const editSetup = editor.locator('details').filter({ hasText: 'Dot worker setup' });
      if (mobile) {
        await expect(editSetup).toContainText('Not checked');
        expect(healthRequests).toBe(0);
        await editSetup.locator('summary').tap();
        await expect(editSetup.getByText('Unverified', { exact: true })).toHaveCount(3);
      } else {
        await expect(editSetup).toContainText('Setup complete');
        await editSetup.locator('summary').click();
        await expect(editSetup.getByText('No recent activity', { exact: true })).toBeVisible();
      }
      await freshCheck.verify(editor, editSetup);
      await expect(editSetup).toContainText('Setup complete');
      await expect(editSetup.getByText('Verified', { exact: true })).toHaveCount(2);
      await expect(editSetup.getByText('Recent activity', { exact: true })).toBeVisible();
      await expect(editSetup.getByRole('link', { name: 'Dot worker setup guide' })).toBeVisible();
      await capture(page, editor, `dot-setup-checklist-${width}`);
      await editSetup.locator('summary').click();
      const savedModel = editor.getByRole('combobox', { name: 'Subagent model', exact: true });
      const savedEffort = editor.getByRole('combobox', { name: 'Subagent reasoning effort' });
      await expect(savedModel).toHaveValue('gpt-6.3-astra');
      await expect(savedEffort).toHaveValue('ultra');
      await savedModel.selectOption('');
      await savedEffort.selectOption('');
      await editor.getByRole('button', { name: 'Save Changes' }).click();
      await expect.poll(() => submissions.length).toBe(2);
      expect(submissions[1].dotSubagentDefaults).toEqual({});
      expect(agents[0]).not.toHaveProperty('dotSubagentDefaults');
      expect(submissions[1].defaultModel).toBe(primary);
      expect(submissions[1].modelCustomLabels).toEqual({ [primary]: 'dot-review' });
    });
  });
}

for (const legacyHealth of [false, true]) {
  test(`Dot distinguishes configured from a live connection (${legacyHealth ? 'legacy' : 'typed'} health)`, async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    const dot: AgentConfig = {
      id: 'dot-test', type: 'dot', alias: 'external-worker', enabled: true, configPath: '', dockerImage: '',
      supportedModels: [primary], defaultModel: primary,
    };
    const freshCheck = holdFreshCheck();
    await mockConfiguration(page, [dot], (route, { pathname, searchParams }) => {
      if (pathname !== '/api/agents/dot-test/health') return;
      if (searchParams.get('fresh') === 'true') return freshCheck.respond().then(() => route.fulfill({
        json: { agentId: dot.id, status: 'ready', ...(legacyHealth ? {} : { dotSetupStatus: 'configured' }),
          detail: 'Dot worker configured. ProPR checks the connection when a task is claimed.' },
      }));
      return route.fulfill({
        json: { agentId: dot.id, status: 'error', errorCode: 'runtime_unavailable', dotSetupStatus: 'worker_not_configured' },
      });
    });
    await page.goto('/ai-agents');
    const workspace = page.getByTestId('ai-agents-configuration-pane');
    await workspace.getByRole('button', { name: 'Expand external-worker configuration and models' }).click();
    await expect(workspace.getByText('Dot worker setup', { exact: true })).toBeVisible();
    const setup = workspace.locator('details').filter({ hasText: 'Dot worker setup' });
    await setup.locator('summary').click();
    await expect(workspace.getByText(/Enable this instance’s MCP endpoint over HTTPS/)).toBeVisible();
    await expect(workspace.getByText(/Register a worker/)).toBeVisible();
    await expect(workspace.getByText('/api/mcp', { exact: true })).toBeVisible();
    await expect(workspace.getByRole('link', { name: 'Dot worker setup guide' })).toHaveAttribute('href', 'https://docs.propr.dev/docs/features/dot-agent#connect-a-trusted-worker-once');
    await expect(workspace.getByTestId('dot-provider-logo')).toHaveAttribute('aria-hidden', 'true');
    await freshCheck.verify(workspace, setup);
    await expect(workspace.getByText('Configured', { exact: true })).toBeVisible();
    await expect(workspace.getByText('Configured', { exact: true })).toHaveAttribute('title', /checks the connection when a task is claimed/);
    await expect(workspace.getByText('Connected', { exact: true })).toHaveCount(0);
    const search = page.getByRole('combobox', { name: 'Search and add models to compare' });
    await search.fill('external-worker');
    const pickerOption = page.getByRole('option', { name: /GPT-6.3 Astra.*external-worker/i });
    await expect(pickerOption.getByTestId('dot-provider-logo')).toHaveAttribute('aria-hidden', 'true');
  });
}
