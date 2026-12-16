import { expect, test } from '@playwright/test';
import type { AgentConfig } from '../src/api/proprTypes';
import { capture, mockConfiguration } from './coding-agents-configuration.fixtures';

const primary = 'dot-gpt-6.3-astra';
for (const width of [1440, 320]) {
  test(`Dot displays optional subagent defaults and keeps the primary model at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    let agents: AgentConfig[] = [];
    const submissions: AgentConfig[] = [];
    await mockConfiguration(page, [], (route, { pathname }) => {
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
    await expect(added.getByText('Subagent defaults', { exact: true })).toBeVisible();
    await expect(added.getByRole('combobox', { name: 'Subagent reasoning effort' })).toHaveValue('');

    const model = added.getByRole('textbox', { name: 'Subagent model ID' });
    await model.fill('bad model');
    await added.getByRole('button', { name: 'Add Agent', exact: true }).click();
    await expect(added.getByRole('alert')).toHaveText(/Enter a lowercase model ID/);
    expect(submissions).toHaveLength(0);

    await model.fill('  gpt-6.3-astra  ');
    await added.getByRole('combobox', { name: 'Subagent reasoning effort' }).selectOption('xhigh');
    await expect(added.getByRole('group', { name: 'Subagent defaults' })).toHaveAccessibleDescription(/do not change the primary Dot model/);
    const geometry = await added.getByRole('group', { name: 'Subagent defaults' }).evaluate(node => ({
      content: node.scrollWidth, visible: node.clientWidth,
    }));
    expect(geometry.content).toBeLessThanOrEqual(geometry.visible + 1);
    await capture(page, added, `dot-subagent-defaults-${width}`);
    await added.getByRole('button', { name: 'Add Agent', exact: true }).click();
    await expect.poll(() => submissions[0]).toMatchObject({
      type: 'dot', defaultModel: primary, supportedModels: [primary],
      dotSubagentDefaults: { model: 'gpt-6.3-astra', reasoningEffort: 'xhigh' },
    });
    await expect(added).toBeHidden();

    await page.getByRole('button', { name: 'More actions for dot' }).click();
    await page.getByRole('menuitem', { name: 'Edit agent' }).click();
    const editor = page.getByRole('dialog', { name: 'Edit agent' });
    const savedModel = editor.getByRole('textbox', { name: 'Subagent model ID' });
    const savedEffort = editor.getByRole('combobox', { name: 'Subagent reasoning effort' });
    await expect(savedModel).toHaveValue('gpt-6.3-astra');
    await expect(savedEffort).toHaveValue('xhigh');
    await savedModel.clear();
    await savedEffort.selectOption('');
    await editor.getByRole('button', { name: 'Save Changes' }).click();
    await expect.poll(() => submissions.length).toBe(2);
    expect(submissions[1].dotSubagentDefaults).toEqual({});
    expect(agents[0]).not.toHaveProperty('dotSubagentDefaults');
    expect(submissions[1].defaultModel).toBe(primary);
  });
}

for (const legacyHealth of [false, true]) {
  test(`Dot distinguishes configured from a live connection (${legacyHealth ? 'legacy' : 'typed'} health)`, async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    const dot: AgentConfig = {
      id: 'dot-test', type: 'dot', alias: 'external-worker', enabled: true, configPath: '', dockerImage: '',
      supportedModels: [primary], defaultModel: primary,
    };
    await mockConfiguration(page, [dot], (route, { pathname, searchParams }) => {
      if (pathname !== '/api/agents/dot-test/health') return;
      return route.fulfill({ json: searchParams.get('fresh') === 'true'
        ? { agentId: dot.id, status: 'ready', ...(legacyHealth ? {} : { dotSetupStatus: 'configured' }), detail: 'Dot worker configured. ProPR checks the connection when a task is claimed.' }
        : { agentId: dot.id, status: 'error', errorCode: 'runtime_unavailable', dotSetupStatus: 'worker_not_configured' } });
    });
    await page.goto('/ai-agents');
    const workspace = page.getByTestId('ai-agents-configuration-pane');
    await expect(workspace.getByText('Dot worker setup required')).toBeVisible();
    await expect(workspace.getByText(/Enable this instance’s MCP endpoint over HTTPS/)).toBeVisible();
    await expect(workspace.getByText(/Register a trusted Dot worker/)).toBeVisible();
    await expect(workspace.getByText('/api/mcp', { exact: true })).toBeVisible();
    await expect(workspace.getByRole('link', { name: 'Dot worker setup guide' })).toHaveAttribute('href', 'https://docs.propr.dev/docs/features/dot-agent#connect-a-trusted-worker-once');
    await expect(workspace.getByTestId('dot-provider-logo')).toHaveAttribute('aria-hidden', 'true');
    await workspace.getByRole('button', { name: 'Check again' }).click();
    await expect(workspace.getByText('Configured', { exact: true })).toBeVisible();
    await expect(workspace.getByText('Configured', { exact: true })).toHaveAttribute('title', /checks the connection when a task is claimed/);
    await expect(workspace.getByText('Dot worker setup required')).toBeHidden();
    const search = page.getByRole('combobox', { name: 'Search and add models to compare' });
    await search.fill('external-worker');
    const pickerOption = page.getByRole('option', { name: /GPT-6.3 Astra.*external-worker/i });
    await expect(pickerOption.getByTestId('dot-provider-logo')).toHaveAttribute('aria-hidden', 'true');
  });
}
