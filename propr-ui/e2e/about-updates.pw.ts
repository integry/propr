import { expect, test, type Page } from '@playwright/test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

const pinNote = 'To keep this version on future dashboard deploys, redeploy from an up-to-date integry/propr `main`.';
const status = {
  enabled: true, disabledReason: null, currentVersion: '0.9.4',
  latest: { version: '0.10.0', releaseNotesUrl: 'https://github.com/integry/propr/releases/tag/v0.10.0', publishedAt: '2026-12-05T10:00:00.000Z' },
  updateAvailable: true, checkedAt: '2026-12-07T12:00:00.000Z', error: null,
  fly: {
    supported: true, reason: null, app: 'my-propr', machineId: '148e21dc7d1e48', imageRef: 'docker.io/propr/app:0.9.4', dashboardLaunch: true,
    token: { configured: false, sources: [] }, lastUpdate: null, pinNote,
  },
};

async function mockApi(page: Page) {
  const requests: Array<{ method: string; path: string; body: unknown }> = [];
  let tokenSaved = false;
  let healthVersion = '0.9.4';
  await page.routeWebSocket('**/socket.io/**', socket => socket.close());
  await page.route('**/health', route => route.fulfill({ json: { status: 'ok', version: healthVersion } }));
  await page.route('**/api/**', async route => {
    const request = route.request();
    const pathname = new URL(request.url()).pathname;
    const method = request.method();
    if (pathname.startsWith('/api/admin/updates') && method !== 'GET') {
      requests.push({ method, path: pathname, body: request.postDataJSON() });
      if (pathname === '/api/admin/updates/fly/token') {
        tokenSaved = true;
        return route.fulfill({ json: { ...status, fly: { ...status.fly, token: { configured: true, sources: ['volume'] } } } });
      }
      if (pathname === '/api/admin/updates/fly') {
        if (!tokenSaved) return route.fulfill({ status: 428, json: { error: 'A Fly deploy token for app my-propr is needed. Create one with `fly tokens create deploy -a my-propr` and paste it here.', code: 'TOKEN_REQUIRED' } });
        setTimeout(() => { healthVersion = '0.10.0'; }, 4_000);
        return route.fulfill({ status: 202, json: { update: { phase: 'restarting', fromImage: 'docker.io/propr/app:0.9.4', toImage: 'docker.io/propr/app:0.10.0', fromVersion: '0.9.4', toVersion: '0.10.0', startedAt: '2026-12-07T12:05:00.000Z' }, pinNote } });
      }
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
      '/api/admin/updates': status,
    };
    return pathname in responses ? route.fulfill({ json: responses[pathname] }) : route.fulfill({ status: 503, json: { error: 'Unavailable in isolated UI fixture' } });
  });
  return requests;
}

test('About & updates shows the available release and updates the Fly Machine with a token', async ({ page }) => {
  const requests = await mockApi(page);
  await page.setViewportSize({ width: 1280, height: 1100 });
  await page.goto('/settings?tab=about');
  const section = page.getByRole('region', { name: 'About & updates', exact: true });
  await expect(section.getByRole('button', { name: 'Update to v0.10.0' })).toBeVisible();
  await expect(section.getByText('Update available · 0.10.0')).toBeVisible();
  await expect(page.getByLabel('ProPR 0.10.0 is available')).toBeVisible();
  const capture = Boolean(process.env.PROPR_CAPTURE_PREVIEWS);
  const directory = path.resolve('../.propr/previews');
  if (capture) {
    await mkdir(directory, { recursive: true });
    await page.screenshot({ path: path.join(directory, 'about-updates-desktop.png') });
  }

  await section.getByRole('button', { name: 'Update to v0.10.0' }).click();
  await section.getByRole('textbox', { name: 'Fly deploy token' }).fill('FlyV1 sample-token');
  if (capture) await section.screenshot({ path: path.join(directory, 'about-updates-token.png') });
  await section.getByRole('button', { name: 'Save token and update' }).click();
  await expect(section.getByText(/Fly is restarting the Machine/)).toBeVisible();
  if (capture) await section.screenshot({ path: path.join(directory, 'about-updates-restarting.png') });
  await expect(section.getByText(/Updated: \/health reports 0\.10\.0/)).toBeVisible({ timeout: 20_000 });
  expect(requests.map(request => `${request.method} ${request.path}`)).toEqual([
    'POST /api/admin/updates/fly', 'PUT /api/admin/updates/fly/token', 'POST /api/admin/updates/fly',
  ]);
  if (capture) {
    await section.screenshot({ path: path.join(directory, 'about-updates-done.png') });
    await writeFile(path.join(directory, 'manifest.json'), JSON.stringify({ previews: [
      { path: '.propr/previews/about-updates-desktop.png', title: 'Settings → About & updates', description: 'The new About & updates category with the current and latest version, release notes link, Fly update button, fly.toml pin note and the Update badge on Settings in the sidebar (sample data).' },
      { path: '.propr/previews/about-updates-token.png', title: 'Fly deploy token prompt', description: 'The first update asks for an app-scoped Fly deploy token (sample value, masked).' },
      { path: '.propr/previews/about-updates-restarting.png', title: 'Update in progress', description: 'Progress while Fly restarts the Machine and the page waits for /health to report the new version.' },
      { path: '.propr/previews/about-updates-done.png', title: 'Update confirmed', description: 'The update is confirmed once /health reports 0.10.0.' },
    ], toolSuggestions: [] }, null, 2));
  }
});
