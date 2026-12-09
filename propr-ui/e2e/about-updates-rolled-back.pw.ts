import { expect, test, type Page } from '@playwright/test';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

/**
 * #4118 G3: the tab that started an update the guard then rolled back by
 * itself. After a reload it must not keep showing the update (nor offer a
 * rollback to the version already running): the instance's record ends it.
 */

const guard = { machineId: 'e820e2dbd93428', url: 'https://my-propr.fly.dev', key: 'sample-one-time-key', expiresAt: '2099-01-01T00:00:00.000Z' };
const startedAt = new Date(Date.now() - 12 * 60_000).toISOString();
const rolledBackAt = new Date(Date.now() - 60_000).toISOString();
const message = 'Automatically rolled back from 0.9.92 to 0.9.91 because the new version was not healthy within 10 minutes. '
  + 'The database was restored from the copy taken before the update; the one 0.9.92 left (with its migrations) is kept at /data/propr-update/rolled-back-database-e2bf72d55bf2.sqlite.';
const lastUpdate = {
  phase: 'failed', action: 'update', fromImage: 'docker.io/propr/app:0.9.91', toImage: 'docker.io/propr/app:0.9.92', fromVersion: '0.9.91', toVersion: '0.9.92',
  startedAt, finishedAt: rolledBackAt, rolledBackAt, automaticRollback: { reason: 'the new version was not healthy within 10 minutes', at: rolledBackAt },
  keptDatabase: '/data/propr-update/rolled-back-database-e2bf72d55bf2.sqlite', message,
};
const status = {
  enabled: true, disabledReason: null, currentVersion: '0.9.91',
  latest: { version: '0.9.92', releaseNotesUrl: 'https://github.com/integry/propr/releases/tag/v0.9.92', publishedAt: '2026-12-08T10:00:00.000Z' },
  updateAvailable: true, checkedAt: new Date().toISOString(), error: null,
  fly: {
    supported: true, reason: null, app: 'my-propr', machineId: '286ded5c3d1ee8', imageRef: 'docker.io/propr/app:0.9.91', dashboardLaunch: true,
    token: { configured: true, sources: ['fly_secret'] }, lastUpdate, rollbackImage: null, rollbackDatabase: null,
    pinNote: 'To keep this version on future dashboard deploys, redeploy from an up-to-date integry/propr `main`.',
  },
  runningWork: { running: [], unreadable: [], checkedAt: new Date().toISOString() },
};

async function mockApi(page: Page) {
  await page.routeWebSocket('**/socket.io/**', socket => socket.close());
  // The guard exited a minute after the rollback ended.
  await page.route(`${guard.url}/**`, route => route.abort('connectionrefused'));
  await page.route('**/api/**', async route => {
    const pathname = new URL(route.request().url()).pathname;
    const responses: Record<string, unknown> = {
      '/api/admin/updates': status,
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
    };
    return pathname in responses ? route.fulfill({ json: responses[pathname] }) : route.fulfill({ status: 503, json: { error: 'Unavailable in isolated UI fixture' } });
  });
}

test('a reload after the guard rolled the update back ends the wait with the record, in Settings and the banner', async ({ page }) => {
  await mockApi(page);
  // The wait the tab kept from before the switch (target, guard and key), as it was when the rollback happened.
  await page.addInitScript(wait => {
    if (!window.sessionStorage.getItem('propr.preview.seeded')) {
      window.sessionStorage.setItem('propr.preview.seeded', '1');
      window.sessionStorage.setItem('propr.flyUpdate.wait', JSON.stringify(wait));
    }
  }, { target: '0.9.92', deadline: Date.now() + 60_000, startedAt: Date.parse(startedAt) - 5_000, recovery: { guard, fromVersion: '0.9.91' }, app: 'my-propr' });
  await page.setViewportSize({ width: 1280, height: 1100 });
  await page.goto('/settings?tab=about');
  const section = page.getByRole('region', { name: 'About & updates', exact: true });
  // The banner (at the app shell) or Settings, whichever reads the instance first, drops the wait; Settings then
  // shows the record, labelled as rolled back rather than failed.
  await expect(section.getByTestId('last-update')).toContainText('(rolled back automatically', { timeout: 15_000 });
  await expect(section.getByTestId('last-update')).toContainText('Automatically rolled back from 0.9.92 to 0.9.91');
  await expect(section.getByText(/Updating to 0\.9\.92/)).toHaveCount(0);
  await expect(section.getByText(/did not report 0\.9\.92/)).toHaveCount(0);
  await expect(section.getByRole('button', { name: 'Roll back to 0.9.91' })).toHaveCount(0);
  const banner = page.getByTestId('fly-update-recovery');
  await expect(banner).toContainText('Automatically rolled back from 0.9.92 to 0.9.91', { timeout: 15_000 });
  await expect(banner.getByRole('button', { name: /Roll back/ })).toHaveCount(0);
  expect(await page.evaluate(() => window.sessionStorage.getItem('propr.flyUpdate.wait'))).toBeNull();

  if (process.env.PROPR_CAPTURE_PREVIEWS) {
    const directory = path.resolve('../.propr/previews');
    await mkdir(directory, { recursive: true });
    await section.screenshot({ path: path.join(directory, 'about-updates-auto-rolled-back.png') });
    await page.screenshot({ path: path.join(directory, 'fly-update-banner-auto-rolled-back.png') });
    const manifestPath = path.join(directory, 'manifest.json');
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8').catch(() => '{"previews":[],"toolSuggestions":[]}')) as { previews: unknown[]; toolSuggestions: unknown[] };
    manifest.previews.push(
      { path: '.propr/previews/about-updates-auto-rolled-back.png', title: 'Settings after an automatic rollback (G3)', description: 'Reloading Settings in the tab that started the update: the stale "Updating to 0.9.92" wait is dropped, the record\'s automatic-rollback message is shown, and "Last update" is labelled "rolled back automatically" instead of "failed" (sample data).' },
      { path: '.propr/previews/fly-update-banner-auto-rolled-back.png', title: 'Recovery banner after an automatic rollback (G3)', description: 'The app-shell banner shows the record\'s message with Reload/Dismiss instead of "Updating to 0.9.92… [Roll back to 0.9.91]" (sample data).' },
    );
    await writeFile(manifestPath, JSON.stringify(manifest, null, 2));
  }
});
