import { test, expect } from '@playwright/test';
import type { AgentConfig } from '../src/api/proprTypes';
import { mockConfiguration } from './coding-agents-configuration.fixtures';

const direct = (type: AgentConfig['type'], alias: string, models: string[]): AgentConfig => ({
  id: alias, alias, type, supportedModels: models, enabled: true, configPath: `~/${alias}`, dockerImage: 'fixture', defaultModel: models[0],
});
const agents = [
  direct('codex', 'primary', ['gpt-6.3-astra']), direct('claude', 'codex-lookalike', ['claude-sonnet-5-5']),
  direct('codex', 'second', ['gpt-6.3-astra', 'gpt-6-luna']), direct('claude', 'other', ['claude-sonnet-5-5']),
];

test('switches only the requested provider, preserves direct account selections and synthetic pools', async ({ page }) => {
  let stored: string[] = [], fail = false;
  const codexCoverage = { accountIds: ['primary', 'second'], models: { 'gpt-6.3-astra': 2, 'gpt-6-luna': 1 } };
  const settings = () => ({ providers: stored, coverage: stored.includes('codex') ? { codex: codexCoverage } : {} });
  const puts: string[] = [], unexpectedWrites: string[] = [];
  await mockConfiguration(page, agents, (route, { pathname }) => {
    const method = route.request().method();
    if (pathname === '/api/config/provider-account-groups') return route.fulfill({ json: settings() });
    if (pathname === '/api/config/provider-account-groups/codex' && method === 'PUT') {
      puts.push(pathname);
      if (fail) return route.fulfill({ status: 409, json: { error: 'Concurrent configuration change' } });
      stored = route.request().postDataJSON().enabled ? ['codex'] : [];
      return route.fulfill({ json: settings() });
    }
    if (pathname.endsWith('/health')) return route.fulfill({ json: { status: 'ready' } });
    if (pathname.startsWith('/api/config/') && method !== 'GET') unexpectedWrites.push(pathname);
    if (pathname.endsWith('/agent-tank/usage')) return route.fulfill({ json: { enabled: false, agents: {} } });
  });
  await page.setViewportSize({ width: 1440, height: 900 }); await page.goto('/ai-agents');
  const scope = page.getByTestId('ai-agents-configuration-pane');
  const switching = scope.getByRole('checkbox', { name: /Codex account switching/ });
  await expect(switching).not.toBeChecked();
  const group = scope.getByRole('region', { name: 'Codex account group' });
  await expect(group.getByRole('button', { name: /Codex accounts/ })).toHaveAttribute('aria-expanded', 'false');
  await group.getByRole('button', { name: /Codex accounts/ }).click();
  const pin = scope.getByRole('button', { name: /Select .* from second in Playground/ }).last();
  await pin.click();
  const selected = page.getByRole('button', { name: /^second: / });
  await switching.click(); await expect(switching).toBeChecked();
  await expect(group.getByRole('button', { name: /Codex accounts.*2 accounts.*2 health-ready/ })).toBeVisible();
  await expect(scope.getByRole('checkbox', { name: /Claude account switching/ })).not.toBeChecked();
  const claude = scope.getByRole('region', {name:'Claude account group'});
  await claude.getByRole('button', {name:/Claude accounts/}).click();
  await expect(claude.getByRole('button', { name: 'More actions for codex-lookalike' })).toBeVisible();
  await expect(selected).toBeVisible();
  for (const width of [320, 390, 459, 460, 1280, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    if (width === 320) await page.getByRole('button', { name: 'Configuration', exact: true }).click();
    const visible = width < 768 ? page.getByTestId('ai-agents-mobile-configuration-scroll') : scope;
    const provider = visible.getByRole('region', { name: 'Codex account group' });
    const disclosure = provider.getByRole('button', { name: /Codex accounts/ });
    if (await disclosure.getAttribute('aria-expanded') === 'false') await disclosure.click();
    await expect(provider.getByText('accounts-codex', { exact: true })).toBeVisible();
    await expect(provider.getByRole('button', { name: 'More actions for second' })).toBeVisible();
    expect(await provider.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  }
  await group.getByText('Model coverage (2)', { exact: true }).click();
  await expect(group.getByRole('listitem').filter({ hasText: 'GPT-6 Luna' })).toContainText('1 of 2 configured candidates');
  await group.getByRole('button', { name: 'Show usage for second' }).click();
  await expect(group.getByRole('region', { name: 'second quota / usage' })).toContainText('Usage tracking is disabled');
  const disclosure = group.getByRole('button', { name: /Codex accounts/ });
  await disclosure.press('Enter');
  await expect(group.getByRole('region', {name:'second quota / usage'})).toBeHidden();
  await expect(switching).toBeChecked();
  await disclosure.press('Enter');
  await expect(group.getByRole('region', {name:'second quota / usage'})).toBeVisible();
  await expect(group.getByText('Model coverage (2)', {exact:true}).locator('..')).toHaveJSProperty('open',true);
  fail = true; await switching.click();
  await expect(scope.getByRole('alert').filter({ hasText: 'Concurrent configuration change' })).toBeVisible();
  await expect(switching).toBeDisabled();
  fail = false; await scope.getByRole('button', { name: 'Reload settings' }).click();
  await expect(switching).toBeEnabled(); await expect(switching).toBeChecked();
  await switching.click(); await expect(switching).not.toBeChecked(); await expect(group).toBeVisible(); await expect(selected).toBeVisible();
  await scope.getByRole('button', { name: 'Synthetic Pools', exact: true }).click();
  await expect(scope.getByRole('region', {name:'Codex account group'})).toHaveCount(0);
  expect(puts).toHaveLength(3); expect(unexpectedWrites).toEqual([]);
});

test('a late group save does not discard an open physical account edit', async ({ page }) => {
  let confirmed!: () => void;
  const response = new Promise<void>(resolve => { confirmed = resolve; });
  let directWrites = 0;
  await mockConfiguration(page, agents, (route, { pathname }) => {
    if (pathname === '/api/config/provider-account-groups') return route.fulfill({ json: { providers: [] } });
    if (pathname.endsWith('/provider-account-groups/codex')) return response.then(() => route.fulfill({ json: { providers: ['codex'] } }));
    if (pathname === '/api/config/agents' && route.request().method() !== 'GET') directWrites++;
    if (pathname.endsWith('/health')) return route.fulfill({ json: { status: 'ready' } });
  });
  await page.setViewportSize({ width: 1280, height: 900 }); await page.goto('/ai-agents');
  await page.getByRole('region', {name:'Codex account group'}).getByRole('button', {name:/Codex accounts/}).click();
  await page.getByRole('checkbox', { name: /Codex account switching/ }).click();
  await page.getByRole('button', { name: 'More actions for second' }).click();
  await page.getByRole('menuitem', { name: 'Edit agent' }).click();
  const editor = page.getByRole('dialog', { name: 'Edit agent' });
  const path = editor.getByLabel('Config path');
  await path.fill('~/fixture-pending-edit'); confirmed();
  await expect(page.getByRole('checkbox', { name: /Codex account switching/, includeHidden: true }).last()).toBeChecked();
  await expect(path).toHaveValue('~/fixture-pending-edit');
  await editor.getByRole('button', { name: 'Cancel' }).click();
  expect(directWrites).toBe(0);
});

test('uses server eligibility when accounts are excluded, coverage is absent, or no account remains', async ({page}) => {
  const fixtures = [...agents, { ...agents[0], id: 'excluded', alias: 'excluded' }];
  let coverage: unknown = { codex: { accountIds: ['primary'], models: { 'gpt-6.3-astra': 1 } } };
  await mockConfiguration(page, fixtures, (route, { pathname }) => {
    if (pathname === '/api/config/provider-account-groups') return route.fulfill({ json: { providers: ['codex'], coverage } });
    if (pathname.endsWith('/health')) return route.fulfill({ json: { status: 'ready' } });
  });
  await page.setViewportSize({ width: 1280, height: 900 }); await page.goto('/ai-agents');
  const group = page.getByRole('region', { name: 'Codex account group' });
  await expect(group.getByRole('button', { name: /3 accounts.*health-ready/ })).toBeVisible();
  await group.getByRole('button', { name: /Codex accounts/ }).click();
  await group.getByText('Model coverage (1)', { exact: true }).click();
  await expect(group.getByRole('listitem')).toContainText('1 of 1 configured candidates');
  await expect(group.getByRole('listitem').filter({ hasText: 'GPT-6 Luna' })).toHaveCount(0);
  await expect(group.getByText(/Some accounts are excluded/)).toBeVisible();
  coverage = { codex: { accountIds: [], models: {} } }; await page.reload();
  await group.getByRole('button', { name: /3 accounts/ }).click();
  await expect(group.getByText('No model is eligible for automatic routing.')).toBeVisible();
  coverage = undefined; await page.reload();
  await group.getByRole('button', { name: /3 accounts/ }).click();
  await expect(group.getByText(/Account eligibility is unavailable/)).toBeVisible();
  await expect(group.locator('summary').filter({ hasText: /Model coverage/ })).toHaveCount(0);
});

test('saved group routing remains visible when the group disappears, without writing settings', async ({page}) => {
  const { installSettingsFixture } = await import('./settings-layout.fixture');
  const model = 'accounts-codex:gpt-6.3-astra';
  const settings = { worker_concurrency: 2, default_agent_alias: 'accounts-codex', planner_context_model: model,
    planner_generation_model: model, pr_review_model: model, analysis_model_fast: model, pr_review_context_model: model,
    pr_review_context_enabled: true, github_user_whitelist: [] };
  let writes = 0;
  await page.setViewportSize({width: 1440, height: 900});
  await installSettingsFixture(page);
  await page.route('**/api/config/settings', route => route.request().method() === 'POST'
    ? (writes++, route.fulfill({ json: { settings, success: true } })) : route.fulfill({ json: settings }));
  await page.route('**/api/config/agents', route => route.fulfill({ json: { agents: [agents[1]] } }));
  await page.route('**/api/config/summarization', route => route.fulfill({ json: { enabled: true, agent_alias: model, fallback_agent_alias: model } }));
  await page.route('**/api/instance/catalog', route => route.fulfill({ json: { agents: [agents[1]], repositories: [] } }));
  await page.goto('/settings');
  for (const [label, value] of [
    ['Default implementation agent', 'accounts-codex'], ['Plan context analysis model', model],
    ['Plan generation model', model], ['Default PR review model', model],
    ['Fast analysis model', model], ['Context scout model', model],
    ['Summarization model', model], ['Summarization fallback model', model],
  ]) {
    const select = page.getByLabel(label, { exact: true }); await expect(select).toHaveValue(value);
    await expect(select.locator('option:checked')).toContainText('unavailable');
  }
  expect(writes).toBe(0);
});

test('all seven physical providers can opt into native groups, with truthful quota modes and independent targets', async ({page}) => {
  test.setTimeout(90_000);
  const { AGENT_MODELS, GROUPABLE_ACCOUNT_PROVIDERS, QUOTA_AWARE_ACCOUNT_PROVIDERS } = await import('@propr/shared');
  const groupTypes = ['codex', 'claude', 'antigravity', 'grok', 'opencode', 'vibe', 'pi'] as const;
  const labels = {codex:'Codex', claude:'Claude', antigravity:'Antigravity', grok:'Grok', opencode:'OpenCode', vibe:'Vibe', pi:'Pi'};
  expect([...GROUPABLE_ACCOUNT_PROVIDERS].sort()).toEqual([...groupTypes].sort());
  const fixtures = [...groupTypes.flatMap(type => [
    direct(type, `${type}-one`, [AGENT_MODELS[type][0]?.id ?? 'fixture-model-one']),
    direct(type, `${type}-two`, [AGENT_MODELS[type][0]?.id ?? 'fixture-model-one']),
  ]), direct('dot', 'external-dot-one', ['dot-gpt-6.3-astra']), direct('dot', 'external-dot-two', ['dot-gpt-6.3-astra'])];
  const stored = new Set<string>();
  const writes: string[] = [];
  let wrongWrites = 0;
  await mockConfiguration(page, fixtures, (route, {pathname}) => {
    const settings = () => ({ providers:[...stored], coverage: Object.fromEntries([...stored].map(type => [
      type, { accountIds: fixtures.filter(a => a.type === type).map(a => a.id), models: { [fixtures.find(a=>a.type === type)!.supportedModels[0]]:2 } },
    ])) });
    if (pathname === '/api/config/provider-account-groups') return route.fulfill({ json:settings() });
    if (pathname.startsWith('/api/config/provider-account-groups/') && route.request().method()==='PUT') {
      const type = pathname.split('/').pop()!;
      writes.push(type);
      if (route.request().postDataJSON().enabled) stored.add(type); else stored.delete(type);
      return route.fulfill({json:settings()});
    }
    if (pathname.endsWith('/health')) return route.fulfill({json:{status:'ready'}});
    if (pathname.endsWith('/agent-tank/usage')) return route.fulfill({json:{enabled:true,agents:{}}});
    if (pathname.startsWith('/api/config/') && route.request().method()!=='GET') wrongWrites++;
  });
  await page.setViewportSize({width:1440,height:900}); await page.goto('/ai-agents');
  const desktop = page.getByTestId('ai-agents-configuration-pane');
  await desktop.getByRole('region',{name:'Grok account group'}).getByRole('button',{name:/Grok accounts/}).click();
  const pin = desktop.getByRole('button',{name:/Select .* from grok-two in Playground/});
  await desktop.getByRole('button',{name:'Expand grok-two models'}).click(); await pin.click();
  const selected = page.getByRole('button',{name:/^grok-two: /});
  for (const type of groupTypes) {
    const checkbox = desktop.getByRole('checkbox',{name:new RegExp(`${labels[type]} account switching`)});
    await expect(checkbox).not.toBeChecked(); await checkbox.click(); await expect(checkbox).toBeChecked();
  }
  await expect(desktop.getByRole('checkbox',{name:'Dot account switching'})).toHaveCount(0);
  await desktop.getByRole('region',{name:'Dot account group'}).getByRole('button',{name:/Dot accounts/}).click();
  await expect(desktop.getByText(/Dot uses Connected Dots repository routing/)).toBeVisible();
  expect(writes).toEqual([...groupTypes]); expect(wrongWrites).toBe(0);
  await expect(selected).toBeVisible();
  for (const width of [320,390,459,460,1280,1440]) {
    await page.setViewportSize({width,height:900});
    if (width===320) await page.getByRole('button',{name:'Configuration',exact:true}).click();
    const scope = width<768 ? page.getByTestId('ai-agents-mobile-configuration-scroll') : desktop;
    for (const type of groupTypes) {
      const group = scope.getByRole('region',{name:`${labels[type]} account group`});
      const disclosure = group.getByRole('button',{name: new RegExp(`${labels[type]} accounts.*2 accounts.*2 health-ready`)});
      if (await disclosure.getAttribute('aria-expanded')==='false') await disclosure.click();
      await expect(group.getByText(`accounts-${type}`,{exact:true})).toBeVisible();
      const tracked = QUOTA_AWARE_ACCOUNT_PROVIDERS.some(p=>p===type);
      await expect(group.getByText(tracked?/Verified remaining quota is preferred/:/Accounts take turns without quota weighting/)).toBeVisible();
      await expect(group.getByRole('button',{name:`More actions for ${type}-two`})).toBeVisible();
      if (type==='pi'||type==='vibe') {
        await expect(group.getByText(/Quota unknown · Agent Tank/)).toHaveCount(2);
      } else if (width===1440) {
        await group.getByRole('button',{name:`Show usage for ${type}-two`}).click();
        await expect(group.getByRole('region',{name:`${type}-two quota / usage`})).toContainText('No usage data available');
      }
      expect(await group.evaluate(el=>el.scrollWidth<=el.clientWidth+1)).toBe(true);
    }
    expect(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth)).toBe(true);
  }
  await desktop.getByRole('checkbox',{name:/Grok account switching/}).click();
  await expect(desktop.getByRole('region',{name:'Grok account group'})).toBeVisible();
  await expect(desktop.getByRole('region',{name:'Antigravity account group'})).toBeVisible();
  await expect(selected).toBeVisible();
  await desktop.getByRole('button',{name:'Synthetic Pools',exact:true}).click();
  await expect(desktop.getByRole('region',{name:'Antigravity account group'})).toHaveCount(0);
  expect(wrongWrites).toBe(0);
});
