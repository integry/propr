import { expect, test, type Page } from '@playwright/test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { AGENT_DEFAULTS } from '@propr/shared';
import type { AgentConfig } from '../src/api/proprTypes';
import { installSettingsFixture } from './settings-layout.fixture';
import { mockConfiguration } from './coding-agents-configuration.fixtures';
import { dockerRunner, gpuPool, macRunner, statusFixture } from '../src/pages/SettingsPage/runners/runnersFixtures.testUtils';

const capturing = Boolean(process.env.PROPR_CAPTURE_PREVIEWS);
const previews = path.resolve('../.propr/previews');
const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
const status = {
  ...statusFixture,
  asOf: minutesAgo(0),
  runners: [{ ...macRunner, lastSeenAt: minutesAgo(0.2) }, gpuPool, dockerRunner],
};
const join = {
  token: 'prre_example.XXXX',
  expiresAt: new Date(Date.now() + 24 * 3600_000).toISOString(),
  instanceUrl: 'https://propr.example.com',
  command: 'propr runner join https://propr.example.com --token prre_example.XXXX --no-connect && propr runner install',
  sshCommand: "ssh <user@host> 'propr runner join https://propr.example.com --token prre_example.XXXX --no-connect && propr runner install'",
};

const runnerAdmin = {
  id: 'runner-admin', login: 'runner-admin', username: 'runner-admin', displayName: 'Runner Admin',
  email: null, avatarUrl: null, role: 'admin', permissions: ['instance.manage_settings', 'instance.manage_members'],
  authorizationSource: 'local',
};

async function installRunnerSettingsFixture(page: Page) {
  await installSettingsFixture(page);
  await page.route('**/api/auth/user', route => route.fulfill({ json: runnerAdmin }));
}

async function mockRunners(page: Page) {
  const requests: Array<{ method: string; path: string; body: unknown }> = [];
  await page.route('**/api/admin/runners/**', route => {
    const request = route.request();
    const pathname = new URL(request.url()).pathname;
    if (request.method() === 'GET') return route.fulfill({ json: status });
    requests.push({ method: request.method(), path: pathname, body: request.postDataJSON() });
    if (pathname === '/api/admin/runners/remote') return route.fulfill({ status: 201, json: { runner: null, join } });
    return route.fulfill({ status: 409, json: { error: 'Unavailable in runners fixture' } });
  });
  return requests;
}

async function shot(target: { screenshot(options: { path: string; animations: 'disabled' }): Promise<unknown> }, name: string) {
  if (!capturing) return;
  await mkdir(previews, { recursive: true });
  await target.screenshot({ animations: 'disabled', path: path.join(previews, `${name}.png`) });
}

test('Settings > Runners lists every runner, its machines, and joins a remote runner', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1100 });
  await installRunnerSettingsFixture(page);
  const requests = await mockRunners(page);
  await page.goto('/settings?tab=runners');

  const section = page.getByRole('region', { name: 'Runners', exact: true });
  const rows = section.getByTestId('runner-row');
  await expect(rows).toHaveCount(3);
  await expect(rows.first()).toContainText('darwin/arm64');
  await expect(rows.first()).toContainText('emulated');
  await expect(rows.first().getByTestId('runner-counts')).toHaveText('2 running · 1 waiting / limit 2');

  await section.getByRole('button', { name: 'Show details of docker' }).click();
  await expect(section.getByRole('group', { name: 'Actions for docker' }).getByRole('button', { name: 'Set limit' })).toBeDisabled();
  await section.getByRole('button', { name: 'Show details of gpu-pool' }).click();
  await expect(section.getByTestId('runner-machine')).toHaveCount(2);
  await expect(section.getByTestId('runner-machine').first()).toContainText('2h 5m');
  await page.mouse.move(0, 0);
  await shot(section, 'runners-page');

  await section.getByRole('button', { name: 'Add remote runner' }).first().click();
  const add = page.getByRole('dialog', { name: 'Add remote runner' });
  await add.getByLabel('Name').fill('Build box');
  await add.getByLabel('Labels (optional)').fill('linux, gpu');
  await add.getByRole('button', { name: 'Add runner' }).click();
  const joined = page.getByRole('dialog', { name: 'Join the remote runner' });
  await expect(joined.getByRole('textbox', { name: 'Join command' })).toHaveValue(join.command);
  await expect(joined.getByText(/shown only once/)).toBeVisible();
  expect(requests).toEqual([{ method: 'POST', path: '/api/admin/runners/remote', body: { name: 'Build box', labels: ['linux', 'gpu'] } }]);
  await shot(joined, 'runners-join-command');
});

test('a pending runner whose join token was lost gets a new one with the join command', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1100 });
  await installRunnerSettingsFixture(page);
  const pending = {
    ...macRunner, id: 'build-box', name: 'Build box', os: null, arch: null, emulated: null, connection: 'pending' as const, lastSeenAt: null,
    running: 0, waiting: 0, load: null, usedBy: ['claude-prod'], health: 'disconnected' as const, atLimitSince: null,
    enrolment: { runnerId: 'build-box', name: 'Build box', state: 'pending' as const, publicKeyFingerprint: null, enrolmentTokenExpiresAt: minutesAgo(30), enrolledAt: null, labels: ['linux'] },
  };
  const rotated = { ...join, token: 'prre_example.YYYY', command: join.command.replace('XXXX', 'YYYY'), sshCommand: join.sshCommand.replace('XXXX', 'YYYY') };
  const requests: string[] = [];
  await page.route('**/api/admin/runners/**', route => {
    const request = route.request();
    const pathname = new URL(request.url()).pathname;
    if (request.method() === 'GET') return route.fulfill({ json: { ...status, runners: [...status.runners, pending] } });
    requests.push(`${request.method()} ${pathname}`);
    if (pathname === '/api/admin/runners/build-box/enrolment-token') {
      return route.fulfill({ json: { runner: { id: 'build-box', name: 'Build box', kind: 'remote', state: 'pending', labels: ['linux'] }, enrolment: { token: rotated.token, expiresAt: rotated.expiresAt }, join: rotated } });
    }
    return route.fulfill({ status: 409, json: { error: 'Unavailable in runners fixture' } });
  });
  await page.goto('/settings?tab=runners');

  const section = page.getByRole('region', { name: 'Runners', exact: true });
  await section.getByRole('button', { name: 'Show details of build-box' }).click();
  const actions = section.getByRole('group', { name: 'Actions for build-box' });
  await expect(actions.getByRole('button', { name: 'New join token' })).toBeVisible();
  await page.mouse.move(0, 0);
  await shot(section.getByTestId('runner-row').filter({ hasText: 'build-box' }), 'runners-pending-new-join-token');

  await actions.getByRole('button', { name: 'New join token' }).click();
  const joined = page.getByRole('dialog', { name: 'New join token for build-box' });
  await expect(joined.getByRole('textbox', { name: 'Join command' })).toHaveValue(rotated.command);
  await expect(joined.getByRole('note')).toContainText('choose New join token');
  expect(requests).toEqual(['POST /api/admin/runners/build-box/enrolment-token']);
  await shot(joined, 'runners-new-join-token-dialog');
});

test('the agent editor orders the agent\'s runners and saves the list', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1100 });
  const agent: AgentConfig = {
    id: 'claude-config', type: 'claude', alias: 'claude', enabled: true, dockerImage: 'propr/agent:test',
    configPath: AGENT_DEFAULTS.claude.configPath, supportedModels: ['claude-opus-5-5'], defaultModel: 'claude-opus-5-5',
    runtime: ['mac-studio', 'docker'],
  };
  let saved: AgentConfig[] | null = null;
  await mockConfiguration(page, [agent], (route, { pathname }) => {
    if (pathname === '/api/config/agents' && route.request().method() === 'POST') {
      saved = (route.request().postDataJSON() as { agents: AgentConfig[] }).agents;
      return route.fulfill({ json: { success: true, agents: saved } });
    }
    return undefined;
  }, {
    '/api/auth/user': {
      ...runnerAdmin, permissions: [...runnerAdmin.permissions, 'instance.manage_agents'],
    },
    '/api/admin/runners/status': status,
  });

  await page.goto('/ai-agents');
  await page.getByRole('button', { name: 'More actions for claude' }).first().click();
  await page.getByRole('menuitem', { name: 'Edit agent' }).click();
  const dialog = page.getByRole('dialog', { name: 'Edit agent' });
  const picker = dialog.getByTestId('agent-runner-order');
  await expect(picker.getByTestId('agent-runner-order-item')).toHaveCount(2);
  await picker.getByRole('button', { name: 'Move docker up' }).click();
  await picker.getByLabel('Runner to add').selectOption('gpu-pool');
  await picker.getByRole('button', { name: 'Add runner' }).click();
  await expect(picker.getByTestId('agent-runner-order-item')).toHaveCount(3);
  await page.mouse.move(0, 0);
  await shot(picker, 'agent-runner-order');

  await dialog.getByRole('button', { name: 'Save Changes' }).click();
  await expect.poll(() => saved?.[0]?.runtime).toEqual(['docker', 'mac-studio', 'gpu-pool']);

  if (capturing) {
    await writeFile(path.join(previews, 'manifest.json'), JSON.stringify({ previews: [
      { path: '.propr/previews/runners-page.png', title: 'Settings → Runners', description: 'Every runner with its connection, platform, emulation, live running/waiting counts against the effective limit, rate and source, and load. The provider-backed gpu-pool is expanded with its two machines (state, age, cost so far), and docker is the built-in runner, whose limit, rate and enable actions are disabled (sample data).' },
      { path: '.propr/previews/runners-join-command.png', title: 'Add remote runner: join command', description: 'After adding a remote runner, the one-time join command and its SSH form with copy buttons, the expiry and the token-shown-once warning (fake token prre_example.XXXX).' },
      { path: '.propr/previews/agent-runner-order.png', title: 'Agent editor: runner order', description: 'The agent editor\'s ordered runner picker replacing the runtime text field: runners from Settings > Runners with their kind, platform and connection, moved up/down, removed or added (sample data).' },
    ], toolSuggestions: [] }, null, 2));
  }
});
