import { expect, test, type Page } from '@playwright/test';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';

const RUNNING = '3f9c2e1d7a6b5c4d3e2f1a0b9c8d7e6f5a4b3c2d';
const NIGHTLY = '8e2d4c6b0a1f3e5d7c9b2a4f6e8d0c1b3a5f7e9d';
const DIGEST = 'sha256:6b1f0c9d8e7a6b5c4d3e2f1a0b9c8d7e6f5a4b3c2d1e0f9a8b7c6d5e4f3a2b1c';

const stable = {
  running: { channel: 'stable', version: '0.9.4', label: 'v0.9.4' },
  fly: { app: 'my-propr', machineId: '3d8d9e1a2b3c4d', tokenConfigured: true },
  plan: { runningLabel: 'v0.9.4', channel: 'stable', targetLabel: 'v0.9.4',
    decision: { allowed: false, code: 'already-running', message: 'v0.9.4 is already running.', requiresConfirmation: false } },
};
const dev = {
  ...stable,
  plan: {
    runningLabel: 'v0.9.4', channel: 'dev', targetLabel: `dev @ ${NIGHTLY.slice(0, 7)}`,
    decision: { allowed: true, code: 'ok', message: 'Move', requiresConfirmation: true },
    appImage: `docker.io/propr/app:dev-${NIGHTLY}@${DIGEST}`,
    agentImage: `docker.io/propr/agent:dev-${NIGHTLY}@${DIGEST}`,
    builtAt: '2026-12-07T03:41:00Z', aheadBy: 23,
    compareUrl: `https://github.com/integry/propr/compare/v0.9.4...${NIGHTLY}`,
  },
};
const devRunningRefused = {
  ...stable,
  running: { channel: 'dev', version: '0.9.4', sha: RUNNING, label: `dev @ ${RUNNING.slice(0, 7)} (2026-12-06)` },
  plan: {
    runningLabel: `dev @ ${RUNNING.slice(0, 7)} (2026-12-06)`, channel: 'stable', targetLabel: 'v0.9.4',
    decision: {
      allowed: false, code: 'release-lacks-dev-commit', requiresConfirmation: false, suggestWaitForRelease: true,
      message: `v0.9.4 does not contain the running dev @ ${RUNNING.slice(0, 7)} (2026-12-06). The database may hold migrations the release lacks, so switching back could fail at boot. Stay on the Development channel and wait for the next release, which will contain this build.`,
    },
    compareUrl: `https://github.com/integry/propr/compare/${RUNNING}...v0.9.4`,
  },
};

async function mockApi(page: Page, channelStatus: (channel: string | null) => unknown) {
  await page.routeWebSocket('**/socket.io/**', socket => socket.close());
  await page.route('**/api/**', async route => {
    const url = new URL(route.request().url());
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
      '/api/admin/updates/channel': channelStatus(url.searchParams.get('channel')),
    };
    return url.pathname in responses ? route.fulfill({ json: responses[url.pathname] }) : route.fulfill({ status: 503, json: { error: 'Unavailable in isolated UI fixture' } });
  });
}

const capturePath = async () => {
  const capture = process.env.PROPR_CAPTURE_PREVIEWS ? path.resolve('../.propr/previews') : null;
  if (capture) await mkdir(capture, { recursive: true });
  return capture;
};

test('Settings → Updates offers the latest nightly build on the Development channel behind a confirmation', async ({ page }) => {
  await mockApi(page, channel => channel === 'dev' ? dev : stable);
  const capture = await capturePath();
  await page.setViewportSize({ width: 1280, height: 1000 });
  await page.goto('/settings?tab=maintenance');
  await page.getByPlaceholder('Search settings...').fill('update channel');
  const section = page.getByRole('region', { name: 'Updates', exact: true });
  await expect(section.getByTestId('update-channel-running')).toHaveText('v0.9.4');
  await section.getByRole('radio', { name: /Development/ }).check();
  await expect(section.getByTestId('update-channel-ahead')).toHaveText('23 commits ahead of v0.9.4');
  await expect(section.getByRole('note')).toContainText('unreleased');
  if (capture) await section.screenshot({ path: path.join(capture, 'updates-development-channel.png') });

  await section.getByRole('button', { name: `Update to dev @ ${NIGHTLY.slice(0, 7)}` }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByRole('button', { name: 'Update and restart' })).toBeDisabled();
  await dialog.getByRole('checkbox').check();
  await expect(dialog.getByRole('button', { name: 'Update and restart' })).toBeEnabled();
  if (capture) await page.screenshot({ path: path.join(capture, 'updates-development-confirm.png') });
});

test('Settings → Updates explains why a dev build cannot move back to an older release', async ({ page }) => {
  await mockApi(page, channel => channel === 'stable' ? devRunningRefused : {
    ...dev, running: devRunningRefused.running,
    plan: { ...dev.plan, runningLabel: devRunningRefused.running.label, aheadBy: 4, compareUrl: `https://github.com/integry/propr/compare/${RUNNING}...${NIGHTLY}` },
  });
  const capture = await capturePath();
  await page.setViewportSize({ width: 1280, height: 1000 });
  await page.goto('/settings?tab=maintenance');
  await page.getByPlaceholder('Search settings...').fill('update channel');
  const section = page.getByRole('region', { name: 'Updates', exact: true });
  await expect(section.getByRole('radio', { name: /Development/ })).toBeChecked();
  await section.getByRole('radio', { name: /Stable/ }).check();
  await expect(section.getByTestId('update-channel-refusal')).toContainText('migrations the release lacks');
  await expect(section.getByRole('button', { name: /Update to/ })).toHaveCount(0);
  if (capture) await section.screenshot({ path: path.join(capture, 'updates-dev-to-older-stable-refused.png') });
});
