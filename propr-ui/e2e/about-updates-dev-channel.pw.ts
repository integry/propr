import { expect, test, type Page } from '@playwright/test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

/** Settings → About & updates: the Development channel (#4119), with sample data only. */

const OLD = '5c3e9a1f0b7d24e6a8c1f3b5d7e9a0c2e4f6b8d1';
const NEW = '9f2d7b4e1a6c3f8b0d5e2a7c4f1b8e3d6a9c0f25';
const pinNote = 'To keep this version on future dashboard deploys, redeploy from an up-to-date integry/propr `main`.';
const warning = "Development builds are unreleased nightly builds of main: the PR's CI passed, but they have not had release testing, and may contain unfinished features or bugs. "
  + 'Once a development build has migrated the database, you cannot go back to an older release: you can only move to a newer development build, or to the next release that includes it.';

const stableInstance = {
  enabled: true, disabledReason: null, currentVersion: '0.9.4',
  build: { channel: 'stable', packageVersion: '0.9.4', sha: null, builtAt: null, label: '0.9.4' },
  dev: {
    enabled: true,
    latest: { version: `dev-${NEW}`, sha: NEW, builtAt: '2026-12-09T05:42:00.000Z' },
    move: { target: `dev-${NEW}`, allowed: true, problem: null, aheadBy: 37, compareUrl: `https://github.com/integry/propr/compare/v0.9.4...${NEW}` },
    stableMove: null, warning, checkedAt: '2026-12-09T06:00:00.000Z', error: null,
  },
  latest: { version: '0.10.0', releaseNotesUrl: 'https://github.com/integry/propr/releases/tag/v0.10.0', publishedAt: '2026-12-05T10:00:00.000Z' },
  updateAvailable: true, checkedAt: '2026-12-09T06:00:00.000Z', error: null,
  fly: {
    supported: true, reason: null, app: 'my-propr', machineId: '148e21dc7d1e48', imageRef: 'docker.io/propr/app:0.9.4', dashboardLaunch: true,
    token: { configured: true, sources: ['fly_secret'] }, lastUpdate: null, rollbackImage: null, rollbackDatabase: null, pinNote,
  },
  runningWork: { running: [], unreadable: [], checkedAt: '2026-12-09T06:00:00.000Z' },
};

const devInstance = {
  ...stableInstance,
  currentVersion: `dev-${OLD}`,
  build: { channel: 'dev', packageVersion: '0.9.4', sha: OLD, builtAt: '2026-12-08T05:40:00.000Z', label: 'dev @ 5c3e9a1 (2026-12-08)' },
  updateAvailable: false,
  dev: {
    ...stableInstance.dev,
    move: { ...stableInstance.dev.move, aheadBy: 9, compareUrl: `https://github.com/integry/propr/compare/${OLD}...${NEW}` },
    stableMove: {
      target: '0.10.0', allowed: false, aheadBy: 0, compareUrl: `https://github.com/integry/propr/compare/${OLD}...v0.10.0`,
      problem: {
        code: 'dev_not_in_release',
        message: 'Release 0.10.0 does not include the running development build (dev @ 5c3e9a1): the database may hold migrations 0.10.0 lacks, so it may not start. Stay on the development channel, or wait for the next release, which will include this build.',
      },
    },
  },
  fly: { ...stableInstance.fly, imageRef: `docker.io/propr/app:dev-${OLD}` },
};

async function mockApi(page: Page, status: unknown) {
  const prepares: unknown[] = [];
  await page.routeWebSocket('**/socket.io/**', socket => socket.close());
  await page.route('**/health', route => route.fulfill({ status: 404, body: '' }));
  await page.route('**/api/**', async route => {
    const request = route.request();
    const pathname = new URL(request.url()).pathname;
    if (pathname === '/api/admin/updates') return route.fulfill({ json: status });
    if (pathname === '/api/admin/updates/fly/prepare' && request.method() === 'POST') {
      prepares.push(request.postDataJSON());
      return route.fulfill({ status: 409, json: { error: 'Sample instance: the update is not started.', code: 'UPDATE_NOT_PREPARED' } });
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
  return { prepares };
}

const capture = Boolean(process.env.PROPR_CAPTURE_PREVIEWS);
const directory = path.resolve('../.propr/previews');

test('the Development channel offers the latest nightly build and asks for confirmation before installing it', async ({ page }) => {
  const { prepares } = await mockApi(page, stableInstance);
  await page.setViewportSize({ width: 1280, height: 1300 });
  await page.goto('/settings?tab=about');
  const section = page.getByRole('region', { name: 'About & updates', exact: true });
  await expect(section.getByRole('radio', { name: /Stable/ })).toBeChecked();
  await section.getByRole('radio', { name: /Development/ }).check();
  await expect(section.getByTestId('dev-latest')).toHaveText('dev @ 9f2d7b4 (2026-12-09)');
  await expect(section.getByTestId('dev-ahead')).toContainText('37 commits ahead of the running build');
  await expect(section.getByRole('button', { name: 'Update to v0.10.0' })).toHaveCount(0);
  if (capture) {
    await mkdir(directory, { recursive: true });
    await section.screenshot({ path: path.join(directory, 'about-updates-dev-channel.png') });
  }
  await section.getByTestId('dev-update').click();
  await expect(section.getByRole('button', { name: 'I understand: update to dev @ 9f2d7b4' })).toBeVisible();
  // The warning is shown once, above the confirmation.
  await expect(section.getByText(warning.trim().slice(0, 60))).toHaveCount(1);
  expect(prepares).toEqual([]);
  if (capture) await section.screenshot({ path: path.join(directory, 'about-updates-dev-confirm.png') });
  await section.getByRole('button', { name: 'I understand: update to dev @ 9f2d7b4' }).click();
  await expect.poll(() => prepares).toEqual([{ version: `dev-${NEW}`, channel: 'dev', confirmDevelopment: true }]);
});

test('before the first read of the latest nightly build finishes, says it is checking rather than that none exists', async ({ page }) => {
  await mockApi(page, { ...stableInstance, dev: { ...stableInstance.dev, latest: null, move: null, checkedAt: null, error: null } });
  await page.setViewportSize({ width: 1280, height: 1100 });
  await page.goto('/settings?tab=about');
  const section = page.getByRole('region', { name: 'About & updates', exact: true });
  await section.getByRole('radio', { name: /Development/ }).check();
  await expect(section.getByTestId('dev-latest-missing')).toHaveText('Checking for the latest nightly build…');
  await expect(section.getByTestId('dev-update')).toHaveCount(0);
  if (capture) {
    await mkdir(directory, { recursive: true });
    await section.screenshot({ path: path.join(directory, 'about-updates-dev-checking.png') });
  }
});

test('a dev instance shows its build and explains why an older release is not offered', async ({ page }) => {
  await mockApi(page, devInstance);
  await page.setViewportSize({ width: 1280, height: 1100 });
  await page.goto('/settings?tab=about');
  const section = page.getByRole('region', { name: 'About & updates', exact: true });
  await expect(section.getByTestId('current-version')).toHaveText('dev @ 5c3e9a1 (2026-12-08)');
  await expect(section.getByRole('radio', { name: /Development/ })).toBeChecked();
  await section.getByRole('radio', { name: /Stable/ }).check();
  await expect(section.getByTestId('channel-move-refused')).toContainText('wait for the next release');
  if (capture) {
    await section.screenshot({ path: path.join(directory, 'about-updates-dev-to-stable-refused.png') });
    await writeFile(path.join(directory, 'manifest.json'), JSON.stringify({ previews: [
      { path: '.propr/previews/about-updates-dev-channel.png', title: 'Development channel', description: 'Settings → About & updates with the Development channel chosen: the latest nightly build (dev @ short sha and date), how many commits it is ahead of the running build, the compare link, the unreleased-build warning and the update button (sample data).' },
      { path: '.propr/previews/about-updates-dev-confirm.png', title: 'Confirm a development build', description: 'Updating to a dev build first asks the administrator to confirm; the unreleased-build warning is shown once, above, and the confirmation adds one short line. Nothing is prepared before.' },
      { path: '.propr/previews/about-updates-dev-checking.png', title: 'Checking for the latest nightly build', description: 'Right after a boot, before the first read of the latest nightly build finishes, the Development channel says it is checking instead of that no nightly build has been published.' },
      { path: '.propr/previews/about-updates-dev-to-stable-refused.png', title: 'Dev instance, Stable channel', description: 'A dev instance shows its version as dev @ sha (date); the Stable channel explains that release 0.10.0 does not include the running dev build and offers to wait for the next release.' },
    ], toolSuggestions: [] }, null, 2));
  }
});

test('a newer nightly build whose comparison failed is shown without the comparison read for the build before it', async ({ page }) => {
  const NEWER = 'c7a1e5d9b3f20846ae1c5b9d3f7a2e6c0b4d8f13';
  await mockApi(page, {
    ...stableInstance,
    dev: {
      ...stableInstance.dev,
      // The comparison the instance holds was read for the previous build, NEW.
      latest: { version: `dev-${NEWER}`, sha: NEWER, builtAt: '2026-12-10T05:41:00.000Z' },
      error: `GitHub compare v0.9.4...${NEWER} returned HTTP 503`,
    },
  });
  await page.setViewportSize({ width: 1280, height: 1100 });
  await page.goto('/settings?tab=about');
  const section = page.getByRole('region', { name: 'About & updates', exact: true });
  await section.getByRole('radio', { name: /Development/ }).check();
  await expect(section.getByTestId('dev-latest')).toHaveText('dev @ c7a1e5d (2026-12-10)');
  await expect(section.getByTestId('dev-ahead')).toHaveCount(0);
  await expect(section.getByTestId('dev-update')).toHaveCount(0);
  await expect(section.getByText(/could not be read from GitHub: GitHub compare .* returned HTTP 503/)).toBeVisible();
  if (capture) {
    await mkdir(directory, { recursive: true });
    await section.screenshot({ path: path.join(directory, 'about-updates-dev-comparison-failed.png') });
  }
});
