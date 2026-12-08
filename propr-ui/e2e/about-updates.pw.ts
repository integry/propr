import { expect, test, type Page, type Route } from '@playwright/test';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

const pinNote = 'To keep this version on future dashboard deploys, redeploy from an up-to-date integry/propr `main`.';
const status = {
  enabled: true, disabledReason: null, currentVersion: '0.9.4',
  latest: { version: '0.10.0', releaseNotesUrl: 'https://github.com/integry/propr/releases/tag/v0.10.0', publishedAt: '2026-12-05T10:00:00.000Z' },
  updateAvailable: true, checkedAt: '2026-12-07T12:00:00.000Z', error: null,
  fly: {
    supported: true, reason: null, app: 'my-propr', machineId: '148e21dc7d1e48', imageRef: 'docker.io/propr/app:0.9.4', dashboardLaunch: true,
    token: { configured: false, sources: [] }, lastUpdate: null, rollbackImage: null as string | null,
    rollbackDatabase: null as null | { kind: string; snapshotTakenAt?: string; migrations: string[] }, pinNote,
  },
};
const guard = { machineId: '3d8d9e1c4f6e87', url: 'https://my-propr.fly.dev', key: 'sample-one-time-key', expiresAt: '2099-01-01T00:00:00.000Z' };

/** The two update requests: prepare (refused until a token is saved), then start. */
function answerUpdate(route: Route, state: { tokenSaved: boolean; startAnswer?: 'lost'; switched(): void }) {
  const request = route.request();
  if (new URL(request.url()).pathname === '/api/admin/updates/fly/prepare') {
    if (!state.tokenSaved) return route.fulfill({ status: 428, json: { error: 'A Fly deploy token for app my-propr is needed. Create one with `fly tokens create deploy -a my-propr` and paste it here.', code: 'TOKEN_REQUIRED' } });
    return route.fulfill({ json: { operationId: 'op-1', plan: { fromImage: 'docker.io/propr/app:0.9.4', toImage: 'docker.io/propr/app:0.10.0', fromVersion: '0.9.4', toVersion: '0.10.0' }, guard, expiresAt: '2099-01-01T00:00:00.000Z', pinNote } });
  }
  if ((request.postDataJSON() as { operationId?: string } | null)?.operationId !== 'op-1') return route.fulfill({ status: 409, json: { error: 'This update is no longer prepared.', code: 'UPDATE_NOT_PREPARED' } });
  state.switched();
  // Fly stops the instance as it accepts the switch: the answer may never reach the page.
  if (state.startAnswer === 'lost') return route.abort('connectionreset');
  return route.fulfill({ status: 202, json: { update: { phase: 'restarting', fromImage: 'docker.io/propr/app:0.9.4', toImage: 'docker.io/propr/app:0.10.0', fromVersion: '0.9.4', toVersion: '0.10.0', startedAt: '2026-12-07T12:05:00.000Z' }, guard, pinNote } });
}

async function mockApi(page: Page, initial: typeof status = status, options: { startAnswer?: 'lost' } = {}) {
  const requests: Array<{ method: string; path: string; body: unknown }> = [];
  let tokenSaved = false;
  let runningVersion = initial.currentVersion;
  let healthRequests = 0;
  await page.routeWebSocket('**/socket.io/**', socket => socket.close());
  // A Connect tunnel routes only /api/* and /socket.io/*: /health is unreachable through it.
  await page.route('**/health', route => { healthRequests += 1; return route.fulfill({ status: 404, body: '' }); });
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
      if (pathname === '/api/admin/updates/fly/prepare' || pathname === '/api/admin/updates/fly') {
        return answerUpdate(route, { tokenSaved, startAnswer: options.startAnswer, switched: () => { setTimeout(() => { runningVersion = '0.10.0'; }, 4_000); } });
      }
      if (pathname === '/api/admin/updates/fly/rollback/prepare') {
        const body = request.postDataJSON() as { restoreDatabase?: boolean } | null;
        if (initial.fly.rollbackDatabase?.kind === 'restore' && !body?.restoreDatabase) {
          return route.fulfill({ status: 409, json: { error: '0.10.0 applied 1 database migration that 0.9.4 does not have (latest: 20261207020000_add_review_threads.js), so 0.9.4 starts only on the database as it was before the update. Rolling back restores the copy taken 2026-12-07T12:05:00.000Z; changes made since then are discarded (the current database is kept on the volume). Confirm to roll back and restore it.', code: 'DATABASE_RESTORE_REQUIRED' } });
        }
        return route.fulfill({ json: { operationId: 'rb-1', plan: { fromImage: 'docker.io/propr/app:0.10.0', toImage: 'docker.io/propr/app:0.9.4', fromVersion: '0.10.0', toVersion: '0.9.4' }, guard: null, expiresAt: '2099-01-01T00:00:00.000Z', pinNote } });
      }
      if (pathname === '/api/admin/updates/fly/rollback') {
        const body = request.postDataJSON() as { operationId?: string; confirmRunningWork?: boolean } | null;
        if (body?.operationId !== 'rb-1') return route.fulfill({ status: 409, json: { error: 'This rollback is no longer prepared.', code: 'UPDATE_NOT_PREPARED' } });
        if (!body?.confirmRunningWork) return route.fulfill({ status: 409, json: { error: 'The restart would interrupt running work (1 agent run in progress). Wait for it to finish, or confirm to roll back anyway.', code: 'RUNNING_WORK', blockers: [{ signal: 'agent_runs', detail: '1 agent run in progress' }], action: 'rollback' } });
        if (!tokenSaved) return route.fulfill({ status: 403, json: { error: 'The Fly token does not cover app my-propr (HTTP 403); create one with `fly tokens create deploy -a my-propr`', code: 'TOKEN_INSUFFICIENT' } });
        setTimeout(() => { runningVersion = '0.9.4'; }, 4_000);
        return route.fulfill({ status: 202, json: { update: { phase: 'rolling_back', action: 'rollback', fromImage: 'docker.io/propr/app:0.10.0', toImage: 'docker.io/propr/app:0.9.4', fromVersion: '0.10.0', toVersion: '0.9.4', startedAt: '2026-12-07T12:15:00.000Z' }, pinNote } });
      }
    }
    if (pathname === '/api/admin/updates') {
      return route.fulfill({ json: { ...initial, currentVersion: runningVersion, fly: { ...initial.fly, token: { configured: tokenSaved, sources: tokenSaved ? ['volume'] : [] } } } });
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
    };
    return pathname in responses ? route.fulfill({ json: responses[pathname] }) : route.fulfill({ status: 503, json: { error: 'Unavailable in isolated UI fixture' } });
  });
  return { requests, healthRequests: () => healthRequests };
}

test('About & updates shows the available release and updates the Fly Machine with a token', async ({ page }) => {
  const { requests, healthRequests } = await mockApi(page);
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
  await expect(section.getByText(/Updated: the instance reports 0\.10\.0/)).toBeVisible({ timeout: 20_000 });
  // The guard and its key arrive with the prepare, before the switch is asked for.
  expect(requests.map(request => `${request.method} ${request.path}`)).toEqual([
    'POST /api/admin/updates/fly/prepare', 'PUT /api/admin/updates/fly/token', 'POST /api/admin/updates/fly/prepare', 'POST /api/admin/updates/fly',
  ]);
  expect(requests[3].body).toEqual({ operationId: 'op-1', confirmRunningWork: false });
  expect(healthRequests()).toBe(0);
  if (capture) {
    await section.screenshot({ path: path.join(directory, 'about-updates-done.png') });
    await writeFile(path.join(directory, 'manifest.json'), JSON.stringify({ previews: [
      { path: '.propr/previews/about-updates-desktop.png', title: 'Settings → About & updates', description: 'The new About & updates category with the current and latest version, release notes link, Fly update button, fly.toml pin note and the Update badge on Settings in the sidebar (sample data).' },
      { path: '.propr/previews/about-updates-token.png', title: 'Fly deploy token prompt', description: 'The first update asks for an app-scoped Fly deploy token (sample value, masked).' },
      { path: '.propr/previews/about-updates-restarting.png', title: 'Update in progress', description: 'Progress while Fly restarts the Machine and the page waits for the instance (through /api, which a Connect tunnel routes) to report the new version.' },
      { path: '.propr/previews/about-updates-done.png', title: 'Update confirmed', description: 'The update is confirmed once the instance reports 0.10.0 through /api/admin/updates.' },
    ], toolSuggestions: [] }, null, 2));
  }
});

test('A rollback confirms running work and a token, then resumes the rollback', async ({ page }) => {
  const updated = {
    ...status, currentVersion: '0.10.0', updateAvailable: false,
    fly: {
      ...status.fly, imageRef: 'docker.io/propr/app:0.10.0', rollbackImage: 'docker.io/propr/app:0.9.4',
      lastUpdate: { phase: 'completed', action: 'update', fromImage: 'docker.io/propr/app:0.9.4', toImage: 'docker.io/propr/app:0.10.0', fromVersion: '0.9.4', toVersion: '0.10.0', startedAt: '2026-12-07T12:05:00.000Z', finishedAt: '2026-12-07T12:06:00.000Z', message: 'Updated to 0.10.0.' },
    },
  } as unknown as typeof status;
  const { requests, healthRequests } = await mockApi(page, updated);
  await page.setViewportSize({ width: 1280, height: 1100 });
  await page.goto('/settings?tab=about');
  const section = page.getByRole('region', { name: 'About & updates', exact: true });
  await section.getByRole('button', { name: 'Roll back to 0.9.4' }).click();
  await expect(section.getByText('1 agent run in progress', { exact: true })).toBeVisible();
  const capture = Boolean(process.env.PROPR_CAPTURE_PREVIEWS);
  const directory = path.resolve('../.propr/previews');
  if (capture) {
    await mkdir(directory, { recursive: true });
    await section.screenshot({ path: path.join(directory, 'about-updates-rollback-confirm.png') });
  }
  await section.getByRole('button', { name: 'Roll back anyway' }).click();
  await section.getByRole('textbox', { name: 'Fly deploy token' }).fill('FlyV1 sample-token');
  if (capture) await section.screenshot({ path: path.join(directory, 'about-updates-rollback-token.png') });
  await section.getByRole('button', { name: 'Save token and roll back' }).click();
  await expect(section.getByText(/Rolled back: the Machine runs 0\.9\.4 and answers/)).toBeVisible({ timeout: 20_000 });
  expect(requests.map(request => `${request.method} ${request.path} ${JSON.stringify(request.body)}`)).toEqual([
    // The rollback is prepared once (its watching guard kept before the switch); each prompt resumes it.
    'POST /api/admin/updates/fly/rollback/prepare {}',
    'POST /api/admin/updates/fly/rollback {"operationId":"rb-1","confirmRunningWork":false}',
    'POST /api/admin/updates/fly/rollback {"operationId":"rb-1","confirmRunningWork":true}',
    'PUT /api/admin/updates/fly/token {"token":"FlyV1 sample-token"}',
    'POST /api/admin/updates/fly/rollback {"operationId":"rb-1","confirmRunningWork":true}',
  ]);
  expect(healthRequests()).toBe(0);
  if (capture) {
    await section.screenshot({ path: path.join(directory, 'about-updates-rollback-done.png') });
    const manifestPath = path.join(directory, 'manifest.json');
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8').catch(() => '{"previews":[],"toolSuggestions":[]}')) as { previews: unknown[]; toolSuggestions: unknown[] };
    manifest.previews.push(
      { path: '.propr/previews/about-updates-rollback-confirm.png', title: 'Rollback: running work', description: 'A rollback restarts the Machine, so it now asks to confirm running work, with a Roll back anyway button (sample data).' },
      { path: '.propr/previews/about-updates-rollback-token.png', title: 'Rollback: token prompt', description: 'A token refusal during a rollback keeps the rollback: the prompt offers Save token and roll back (sample value, masked).' },
      { path: '.propr/previews/about-updates-rollback-done.png', title: 'Rollback confirmed', description: 'With no guard Machine in the answer, the rollback is confirmed once the instance reports 0.9.4 through /api/admin/updates.' },
    );
    await writeFile(manifestPath, JSON.stringify(manifest, null, 2));
  }
});

test('An update whose start is never answered still waits for the new version', async ({ page }) => {
  const { requests } = await mockApi(page, status, { startAnswer: 'lost' });
  await page.setViewportSize({ width: 1280, height: 1100 });
  await page.goto('/settings?tab=about');
  const section = page.getByRole('region', { name: 'About & updates', exact: true });
  await section.getByRole('button', { name: 'Update to v0.10.0' }).click();
  await section.getByRole('textbox', { name: 'Fly deploy token' }).fill('FlyV1 sample-token');
  await section.getByRole('button', { name: 'Save token and update' }).click();
  await expect(section.getByText(/Updating to 0\.10\.0: Fly is restarting the Machine/)).toBeVisible();
  await expect(section.getByText(/Updated: the instance reports 0\.10\.0/)).toBeVisible({ timeout: 20_000 });
  expect(requests.map(request => `${request.method} ${request.path}`).at(-1)).toBe('POST /api/admin/updates/fly');
});

test('A rollback onto a database the update migrated restores the copy from before, once confirmed', async ({ page }) => {
  const migrated = {
    ...status, currentVersion: '0.10.0', updateAvailable: false,
    fly: {
      ...status.fly, imageRef: 'docker.io/propr/app:0.10.0', rollbackImage: 'docker.io/propr/app:0.9.4',
      rollbackDatabase: { kind: 'restore', snapshotTakenAt: '2026-12-07T12:05:00.000Z', migrations: ['20261207020000_add_review_threads.js'] },
      lastUpdate: { phase: 'completed', action: 'update', fromImage: 'docker.io/propr/app:0.9.4', toImage: 'docker.io/propr/app:0.10.0', fromVersion: '0.9.4', toVersion: '0.10.0', startedAt: '2026-12-07T12:05:00.000Z', finishedAt: '2026-12-07T12:06:00.000Z', message: 'Updated to 0.10.0.' },
    },
  } as unknown as typeof status;
  const { requests } = await mockApi(page, migrated);
  await page.setViewportSize({ width: 1280, height: 1100 });
  await page.goto('/settings?tab=about');
  const section = page.getByRole('region', { name: 'About & updates', exact: true });
  await expect(section.getByTestId('rollback-database')).toContainText('rolling back restores the copy taken');
  const capture = Boolean(process.env.PROPR_CAPTURE_PREVIEWS);
  const directory = path.resolve('../.propr/previews');
  if (capture) {
    await mkdir(directory, { recursive: true });
    await section.screenshot({ path: path.join(directory, 'about-updates-rollback-database-note.png') });
  }
  await section.getByRole('button', { name: 'Roll back to 0.9.4' }).click();
  await expect(section.getByRole('button', { name: 'Roll back and restore the database' })).toBeVisible();
  if (capture) await section.screenshot({ path: path.join(directory, 'about-updates-rollback-database-confirm.png') });
  await section.getByRole('button', { name: 'Roll back and restore the database' }).click();
  await expect(section.getByRole('button', { name: 'Roll back anyway' })).toBeVisible();
  await section.getByRole('button', { name: 'Roll back anyway' }).click();
  await section.getByRole('textbox', { name: 'Fly deploy token' }).fill('FlyV1 sample-token');
  await section.getByRole('button', { name: 'Save token and roll back' }).click();
  await expect(section.getByText(/Rolled back: the Machine runs 0\.9\.4 and answers/)).toBeVisible({ timeout: 20_000 });
  expect(requests.map(request => JSON.stringify(request.body))).toEqual([
    '{}',
    '{"restoreDatabase":true}',
    '{"operationId":"rb-1","confirmRunningWork":false,"restoreDatabase":true}',
    '{"operationId":"rb-1","confirmRunningWork":true,"restoreDatabase":true}',
    '{"token":"FlyV1 sample-token"}',
    '{"operationId":"rb-1","confirmRunningWork":true,"restoreDatabase":true}',
  ]);
});
