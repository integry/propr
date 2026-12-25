import { expect, test } from '@playwright/test';
import type { DotConnection } from '../src/api/dotWakeEmailApi';
import type { AgentConfig } from '../src/api/proprTypes';
import { mockConfiguration } from './coding-agents-configuration.fixtures';

const dot: AgentConfig = {
  id: 'dot-route-fixture', type: 'dot', alias: 'dot', enabled: true, configPath: '', dockerImage: '',
  supportedModels: ['dot-gpt-6.3-astra'], defaultModel: 'dot-gpt-6.3-astra',
};
const worker = (id: string, label: string) => ({
  connectionId: id, generation: id, label, enabled: false, recipient: '', lastCheckedAt: '2026-12-20T14:00:00Z',
});
for (const width of [1440, 1280, 390, 320]) test(`an administrator routes a repository without SMTP at ${width}px`, async ({ page }) => {
  await page.setViewportSize({ width, height: 900 });
  const a = worker('aaaaaaaa-0000-4000-8000-000000000001', 'Design');
  const b = worker('bbbbbbbb-0000-4000-8000-000000000002', 'Build');
  const settings = { enabled: false, recipient: '', sender: null, relayConfigured: false, workers: [a, b],
    repositories: ['fixtures/ui', 'fixtures/api'], repoRouting: {} as Record<string, DotConnection[]> };
  await mockConfiguration(page, [dot], (route, { pathname }) => {
    if (pathname !== '/api/config/agents/dot/wake-email') return;
    if (route.request().method() === 'GET') return route.fulfill({ json: settings });
    const body = route.request().postDataJSON();
    expect(body.expectedConnections).toEqual(settings.repoRouting[body.repository] ?? []);
    settings.repoRouting[body.repository] = body.connections;
    return route.fulfill({ status: 204 });
  });
  async function openRouting() {
    await page.goto('/ai-agents');
    if (width < 768) await page.getByRole('button', { name: 'Configuration', exact: true }).click();
    await page.getByRole('button', { name: 'Expand dot configuration and models' }).click();
    await page.locator('summary:visible').filter({ hasText: 'Connected Dots' }).click();
  }
  await openRouting();
  await expect(page.getByRole('form', { name: 'Email wake-up preferences' })).toHaveCount(0);
  const editor = page.getByRole('form', { name: 'Routing for fixtures/ui' });
  await expect(editor.getByText('All eligible Dots take turns.')).toBeVisible();
  await editor.getByRole('checkbox', { name: /Design aaaaaaaa/ }).check();
  const scope = page.getByTestId(width < 768 ? 'ai-agents-mobile-configuration-scroll' : 'ai-agents-configuration-pane');
  await scope.getByRole('button', {name:'Collapse dot configuration and models'}).click();
  await expect(scope.getByText('Dot worker setup', {exact:true})).toBeHidden();
  await expect(scope.getByText('Pending work',{exact:true})).toBeHidden();
  await expect(scope.getByText('Connected Dots',{exact:true})).toBeHidden();
  await expect(scope.locator('summary').filter({ hasText: /Email wake-up/ })).toBeHidden();
  expect(settings.repoRouting['fixtures/ui']).toBeUndefined();
  await scope.getByRole('button', {name:'Expand dot configuration and models'}).click();
  await expect(editor.getByRole('checkbox', {name:/Design aaaaaaaa/})).toBeChecked();
  await expect(editor.getByRole('button', {name:'Save routing'})).toBeEnabled();
  await editor.getByRole('button', { name: 'Save routing' }).click();
  await expect(editor.getByRole('status')).toHaveText('Routing saved.');
  expect(settings.repoRouting['fixtures/ui']).toEqual([{ connectionId: a.connectionId, generation: a.generation }]);
  await editor.getByRole('checkbox', { name: /Build bbbbbbbb/ }).check();
  await editor.getByRole('button', { name: 'Save routing' }).click();
  await expect(editor.getByRole('status')).toHaveText('Routing saved.');
  await openRouting();
  await expect(editor.getByRole('checkbox', { name: /Design/ })).toBeChecked();
  await expect(editor.getByRole('checkbox', { name: /Build/ })).toBeChecked();
  await page.getByRole('combobox', { name: 'Repository', exact: true }).selectOption('fixtures/api');
  const other = page.getByRole('form', { name: 'Routing for fixtures/api' });
  await expect(other.getByText('All eligible Dots take turns.')).toBeVisible();
  expect(await other.evaluate(node => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1);
});
