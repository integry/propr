import { expect, test } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';

// Exercise the real configuration dialog with local API fixtures; no credentials
// or model inference are needed to verify what is sent to the configuration API.
test('Vibe offers GLM models and saves the selected default', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1080 });
  let saved: { agents: Array<{ type: string; supportedModels: string[]; defaultModel: string }> } | undefined;
  await page.route('**/api/**', async route => {
    const pathname = new URL(route.request().url()).pathname;
    if (pathname === '/api/auth/demo-mode') return route.fulfill({ json: { demoMode: false } });
    if (pathname === '/api/auth/user') return route.fulfill({ json: {
      id: 'test-user', login: 'test-user', username: 'test-user', displayName: 'Test User',
      email: null, avatarUrl: null, role: 'admin',
      permissions: ['instance.manage_agents', 'instance.manage_settings', 'instance.manage_runtime'],
      authorizationSource: 'local',
    } });
    if (pathname === '/api/config/agents') {
      if (route.request().method() !== 'GET') saved = route.request().postDataJSON();
      return route.fulfill({ json: { success: true, ...(saved ?? { agents: [] }) } });
    }
    if (pathname.includes('/versions')) return route.fulfill({ json: {
      agentType: 'vibe', defaultVersion: '3.2.10', availableTags: [], recentVersions: [],
    } });
    if (pathname === '/api/config/synthetic-agents') return route.fulfill({ json: { synthetic_agents: [] } });
    if (pathname === '/api/config/agent-tank/status') return route.fulfill({ json: { available: true } });
    if (pathname === '/api/notifications/unread-count') return route.fulfill({ json: { unreadCount: 0 } });
    if (pathname === '/api/notifications') return route.fulfill({ json: { notifications: [], unreadCount: 0, nextCursor: null } });
    return route.fulfill({ status: 503, json: { error: 'Unavailable in model selection fixture' } });
  });
  await page.goto('/ai-agents');
  await page.getByRole('button', { name: '+ Add Agent' }).click();
  await page.getByRole('button', { name: 'vibe', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Add new agent' });
  const models = dialog.getByRole('table', { name: 'Supported models' });
  await expect(models.getByRole('rowheader', { name: /GLM 5\.4/ })).toBeVisible();
  await expect(models.getByRole('rowheader', { name: /GLM 5\.3/ })).toBeVisible();
  await expect(models.getByRole('rowheader', { name: /GLM 5\.2/ })).toHaveCount(0);
  await expect(models.getByRole('textbox', { name: 'Custom label for GLM 5.4' }))
    .toHaveAttribute('placeholder', 'llm-vibe-glm');
  await expect(models.getByRole('textbox', { name: 'Custom label for GLM 5.3' }))
    .toHaveAttribute('placeholder', 'llm-vibe-glm53');
  const generated = models.getByRole('button', { name: 'Generated GitHub trigger for GLM 5.3' });
  await generated.click();
  await expect(models.getByText('llm-vibe-glm53', { exact: true })).toBeVisible();
  await generated.click();
  await expect(models.getByRole('radio', { name: 'Set Mistral Medium 3.5 as default' })).toBeChecked();
  const glm = models.getByRole('radio', { name: 'Set GLM 5.4 as default' });
  await glm.check();
  await expect(glm).toBeChecked();
  await expect(page.getByText('zai-glm-5-4', { exact: true })).toHaveCount(0);
  await expect(page.getByText('zai-glm-5-3', { exact: true })).toHaveCount(0);
  await expect(page.getByText('mistral-medium-3.5', { exact: true })).toHaveCount(0);
  if (process.env.PROPR_CAPTURE_PREVIEW) {
    const directory = resolve(process.cwd(), '../.propr/previews');
    mkdirSync(directory, { recursive: true });
    await page.getByRole('heading', { name: 'Add new agent' }).locator('../..').screenshot({ path: resolve(directory, 'vibe-glm-selection.png') });
  }
  await page.getByRole('button', { name: 'Add Agent', exact: true }).click();
  await expect.poll(() => saved?.agents[0]?.defaultModel).toBe('zai-glm-5-4');
  await expect(page.getByRole('heading', { name: 'Add new agent' })).toBeHidden();
  expect(saved?.agents[0]?.type).toBe('vibe');
  expect(saved?.agents[0]?.supportedModels).toEqual(['mistral-medium-3.5', 'zai-glm-5-4', 'zai-glm-5-3']);
});
