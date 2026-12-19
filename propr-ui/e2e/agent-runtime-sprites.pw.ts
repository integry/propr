import { expect, test, type Locator, type Page } from '@playwright/test';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { openSettingsSearchResult } from './settings-search.fixture';

const PREFIX = 'propr-a21b1d274add47ba-';

/** The Sprites version radio; its accessible name starts with its label. */
function versionRadio(versions: Locator, version: 1 | 2) {
  return versions.getByRole('radio', { name: new RegExp(`^Sprites ${version}(?!\\d)`) });
}

/** The radio for the version the instance currently uses, which carries the "in use" mark. */
function inUseRadio(versions: Locator, version: 1 | 2) {
  return versions.getByRole('radio', { name: new RegExp(`^Sprites ${version}\\s*in use`) });
}

async function mockApi(page: Page, { versionUnavailable = false } = {}) {
  const removals: unknown[] = [];
  const capacity = { poolSize: 2, maxPoolSize: 2, workerConcurrency: 2 };
  let version = 1;
  let sprites = [
    { name: `${PREFIX}7f3c9e2a`, status: 'cold', createdAt: '2026-11-27T22:56:00.000Z' },
  ];
  await page.routeWebSocket('**/socket.io/**', socket => socket.close());
  await page.route('**/api/**', async route => {
    const pathname = new URL(route.request().url()).pathname;
    if (pathname === '/api/admin/sprites/version' && route.request().method() === 'PUT') {
      const body = route.request().postDataJSON();
      expect(body).toEqual({ version: version === 1 ? 2 : 1 });
      version = body.version;
      return route.fulfill({ json: { version } });
    }
    if (pathname === '/api/admin/sprites/capacity' && route.request().method() === 'PUT') {
      capacity.poolSize = route.request().postDataJSON().poolSize;
      return route.fulfill({ json: capacity });
    }
    if (pathname === '/api/admin/sprites/remove' && route.request().method() === 'POST') {
      removals.push(route.request().postDataJSON());
      const deleted = sprites.length;
      sprites = [];
      return route.fulfill({ json: { deleted, failed: [] } });
    }
    const responses: Record<string, unknown> = {
      '/api/auth/demo-mode': { demoMode: false },
      '/api/auth/user': { id: 'preview-admin', username: 'preview-admin', login: 'preview-admin', displayName: 'Instance administrator', email: null, avatarUrl: null, role: 'admin', permissions: ['instance.manage_settings', 'instance.manage_agents', 'instance.manage_runtime'], authorizationSource: 'local' },
      '/api/config/settings': { worker_concurrency: 2, auto_followup_score_threshold: 4, ultrafix_rating_goal: 7, ultrafix_max_cycles: 5, ultrafix_pause_seconds: 60, model_reasoning_level: '', github_user_whitelist: [] },
      '/api/config/followup-keywords': { followup_keywords: [] },
      '/api/config/followup-ignore-keywords': { followup_ignore_keywords: [] },
      '/api/config/pr-label': { pr_label: 'propr' },
      '/api/config/primary-processing-labels': { primary_processing_labels: ['AI'] },
      '/api/config/agents': { agents: [] },
      '/api/config/summarization': { enabled: false, agent_alias: '', fallback_agent_alias: '' },
      '/api/config/agent-tank': { mode: 'disabled', enabled: false },
      '/api/config/agent-tank/status': { available: false },
      '/api/config/agent-tank/detect': { detected: false },
      '/api/instance/catalog': { agents: [], repositories: [] },
      '/api/notifications/config': { push: { configured: false, vapidPublicKey: null } },
      '/api/notifications/unread-count': { unreadCount: 0 },
      '/api/admin/sprites': { configured: true, prefix: PREFIX, count: sprites.length, busy: 0, sprites, capacity,
        ...(versionUnavailable ? { versionUnavailable: true } : { version }) },
    };
    return pathname in responses ? route.fulfill({ json: responses[pathname] }) : route.fulfill({ status: 503, json: { error: 'Unavailable in isolated UI fixture' } });
  });
  return removals;
}

test('Settings → Maintenance → Agent runtime removes this instance\'s Sprites after a confirmation naming the count', async ({ page }) => {
  const removals = await mockApi(page);
  const capture = process.env.PROPR_CAPTURE_PREVIEWS ? path.resolve('../.propr/previews') : null;
  if (capture) await mkdir(capture, { recursive: true });
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto('/settings?tab=maintenance');
  await openSettingsSearchResult(page, 'remove sprites', 'Maintenance › Agent runtime');
  const section = page.getByRole('region', { name: 'Agent runtime', exact: true });
  await expect(section.getByText(`${PREFIX}7f3c9e2a`)).toBeVisible();
  await expect(section.getByText(PREFIX, { exact: true })).toBeVisible();
  if (capture) await section.screenshot({ path: path.join(capture, 'agent-runtime-sprites.png') });

  await section.getByRole('button', { name: 'Remove all Sprites of this instance' }).click();
  const dialog = page.getByRole('dialog', { name: 'Remove 1 Sprite?' });
  await expect(dialog).toBeVisible();
  if (capture) await page.screenshot({ path: path.join(capture, 'agent-runtime-sprites-confirm.png') });
  expect(removals).toEqual([]);

  await dialog.getByRole('button', { name: 'Remove 1 Sprite' }).click();
  await expect(section.getByText('Removed 1 Sprite.')).toBeVisible();
  await expect(section.getByRole('status').first()).toHaveText('No Sprites');
  await expect(section.getByRole('button', { name: 'Remove all Sprites of this instance' })).toHaveCount(0);
  expect(removals).toEqual([{ count: 1 }]);
  if (capture) await section.screenshot({ path: path.join(capture, 'agent-runtime-sprites-removed.png') });
});

test('Settings → Agent runtime shows capacity and saves a smaller task pool', async ({ page }) => {
  await mockApi(page);
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto('/settings?tab=maintenance');
  await openSettingsSearchResult(page, 'task pool size', 'Maintenance › Agent runtime');
  const section = page.getByRole('region', { name: 'Agent runtime', exact: true });
  const poolSize = section.getByRole('spinbutton', { name: 'Task pool size' });
  await expect(poolSize).toHaveValue('2');
  await expect(section.getByText('Worker concurrency: 2 jobs per worker')).toBeVisible();
  if (process.env.PROPR_CAPTURE_PREVIEWS) {
    const capture = path.resolve('../.propr/previews');
    await mkdir(capture, { recursive: true });
    await section.screenshot({ path: path.join(capture, 'agent-runtime-capacity.png') });
  }
  await poolSize.fill('1');
  await section.getByRole('button', { name: 'Save pool size' }).click();
  await expect(section.getByText('Sprite pool size saved.')).toBeVisible();
  await expect(poolSize).toHaveValue('1');
  await section.getByRole('button', { name: 'Refresh' }).click();
  await expect(poolSize).toHaveValue('1');
});

test('Settings → Agent runtime saves the Sprites version without removing Sprites', async ({ page }) => {
  const removals = await mockApi(page);
  await page.goto('/settings?tab=maintenance');
  await openSettingsSearchResult(page, 'sprites version', 'Maintenance › Agent runtime');
  const section = page.getByRole('region', { name: 'Agent runtime', exact: true });
  const versions = section.getByRole('group', { name: 'Sprites version' });
  const save = section.getByRole('button', { name: 'Save version' });
  await expect(versionRadio(versions, 1)).toBeChecked();
  await expect(inUseRadio(versions, 1)).toHaveCount(1);
  await expect(save).toBeDisabled();
  await expect(versions.getByText(/as your Fly organization’s default says/)).toBeVisible();
  await versionRadio(versions, 2).check();
  await expect(inUseRadio(versions, 1)).toHaveCount(1);
  await save.click();
  await expect(section.getByText('Sprites 2 saved for new runs and logins.')).toBeVisible();
  await page.reload();
  await openSettingsSearchResult(page, 'sprites version', 'Maintenance › Agent runtime');
  await expect(versionRadio(versions, 2)).toBeChecked();
  await expect(inUseRadio(versions, 2)).toHaveCount(1);
  await expect(save).toBeDisabled();
  await versionRadio(versions, 1).check();
  await save.click();
  await expect(section.getByText('Sprites 1 saved for new runs and logins.')).toBeVisible();
  await section.getByRole('button', { name: 'Refresh' }).click();
  await expect(section.getByText('Sprites 1 saved for new runs and logins.')).toHaveCount(0);
  await expect(versions.getByRole('radio')).toHaveCount(2);
  await expect(versionRadio(versions, 1)).toBeChecked();
  await expect(section.getByRole('spinbutton', { name: 'Task pool size' })).toHaveValue('2');
  expect(removals).toEqual([]);
});

test('An unreadable Sprites version does not hide inventory or suggest a default', async ({ page }) => {
  const removals = await mockApi(page, { versionUnavailable: true });
  await page.goto('/settings?tab=maintenance');
  await openSettingsSearchResult(page, 'sprites version', 'Maintenance › Agent runtime');
  const section = page.getByRole('region', { name: 'Agent runtime', exact: true });
  await expect(section.getByRole('alert')).toHaveText('Could not read the Sprites version. Refresh to try again.');
  await expect(section.getByRole('group', { name: 'Sprites version' })).toHaveCount(0);
  await expect(section.getByRole('radio')).toHaveCount(0);
  await expect(section.getByText(`${PREFIX}7f3c9e2a`)).toBeVisible();
  await section.getByRole('button', { name: 'Remove all Sprites of this instance' }).click();
  await expect(page.getByRole('dialog', { name: 'Remove 1 Sprite?' })).toBeVisible();
  expect(removals).toEqual([]);
});

test('A failed Sprites version save keeps the draft for retry without changing the current version', async ({ page }) => {
  const removals = await mockApi(page);
  const error = 'Could not save the Sprites version. Try again.';
  await page.route('**/api/admin/sprites/version', route => {
    expect(route.request().method()).toBe('PUT');
    expect(route.request().postDataJSON()).toEqual({ version: 2 });
    return route.fulfill({ status: 503, json: { error, code: 'SPRITES_SETTINGS_UNAVAILABLE' } });
  }, { times: 1 });
  await page.goto('/settings?tab=maintenance');
  await openSettingsSearchResult(page, 'sprites version', 'Maintenance › Agent runtime');
  const section = page.getByRole('region', { name: 'Agent runtime', exact: true });
  const versions = section.getByRole('group', { name: 'Sprites version' });
  const save = section.getByRole('button', { name: 'Save version' });
  await versionRadio(versions, 2).check();
  await save.click();
  await expect(section.getByRole('alert')).toHaveText(error);
  await expect(inUseRadio(versions, 1)).toHaveCount(1);
  await expect(versionRadio(versions, 2)).toBeChecked();
  await expect(save).toBeEnabled();
  await save.click();
  await expect(section.getByText('Sprites 2 saved for new runs and logins.')).toBeVisible();
  await expect(inUseRadio(versions, 2)).toHaveCount(1);
  await expect(inUseRadio(versions, 1)).toHaveCount(0);
  await expect(section.getByRole('alert')).toHaveCount(0);
  await expect(save).toBeDisabled();
  expect(removals).toEqual([]);
});
