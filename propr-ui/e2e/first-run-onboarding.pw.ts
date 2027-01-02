import { expect, test, type Page } from '@playwright/test';
import type { AgentConfig } from '../src/api/proprTypes';
import { repositoryConfigFixture } from './repositoryRevision.fixture';

const savedAgent: AgentConfig = { id: 'agent-a', alias: 'my-agent', type: 'codex', enabled: true, dockerImage: 'fixture', configPath: '', supportedModels: ['test-model'], defaultModel: 'test-model' };
interface Fixture {
  agents?: readonly AgentConfig[]; repo?: boolean; tasks?: number; member?: boolean; demo?: boolean;
  denyCatalog?: boolean; badTaskResponse?: boolean; health?: 'auth_required' | 'runtime_unavailable' | 'unknown'; unverifiedRepos?: boolean; partialCatalog?: boolean; legacyAgent?: boolean; unknownRuntime?: boolean;
}
function catalogAgents(agents: readonly AgentConfig[], options: Fixture) {
  if (options.partialCatalog) return [{ id: 'a', alias: 'partial', enabled: true }];
  return agents.filter(a => a.enabled).map(({ id, type, alias, enabled, supportedModels, defaultModel }) =>
    ({ id, type: options.legacyAgent ? undefined : type, alias, enabled, supportedModels, defaultModel }));
}
function fixtureRuntime(agents: readonly AgentConfig[], unknown?: boolean) {
  return {
    defaultRuntime: 'docker', activeRuntimes: ['docker'],
    runtimes: [{ runtime: 'docker', agentTypes: ['claude', 'codex', 'antigravity', 'opencode', 'vibe', 'pi', 'grok'], cliVersion: 'selectable' }],
    agents: unknown ? [] : agents.map(({ id, alias }) => ({ id, alias, runtime: 'docker', typeSupported: true })),
  };
}
async function instance(page: Page, options: Fixture = {}) {
  let agents = options.agents ?? [];
  const repositories = repositoryConfigFixture(options.repo ? [{ id: 'repo-1', name: 'sample/app', enabled: true }] : []);
  const mutations: string[] = [];
  const readPaths: string[] = [];
  // Everything below the UI is local test data. In particular health/login, repo writes and task dispatch
  // never reach a provider, GitHub, a runner or a real instance.
  await page.routeWebSocket('**/socket.io/**', () => {});
  await page.route('**/api/**', async route => {
    const { pathname } = new URL(route.request().url()), method = route.request().method();
    if (method !== 'GET') mutations.push(pathname);
    else readPaths.push(pathname);
    const json = (value: unknown) => route.fulfill({ json: value });
    if (pathname === '/api/auth/demo-mode') return json({ demoMode: !!options.demo });
    if (pathname === '/api/auth/user') return json({
      id: 'fixture', login: 'fixture', username: 'fixture', displayName: 'Fixture', email: null, avatarUrl: null,
      role: options.member ? 'member' : 'admin', authorizationSource: options.demo ? 'demo' : 'local',
      permissions: options.member ? [] : ['instance.manage_settings', 'instance.manage_agents'],
    });
    if (pathname === '/api/instance/catalog') return options.denyCatalog ? route.fulfill({ status: 403, json: {} }) : json({
      agents: catalogAgents(agents, options),
      repositories: repositories.repos,
    });
    if (pathname === '/api/tasks') return json(options.badTaskResponse ? {} : { tasks: [], total: options.tasks ?? 0 });
    if (pathname === '/api/agent-runtime-capabilities') return json(fixtureRuntime(agents, options.unknownRuntime));
    if (pathname === '/api/config/agents') {
      if (method === 'POST') agents = route.request().postDataJSON().agents;
      return json({ success: true, agents });
    }
    const match = /^\/api\/agents\/([^/]+)\/health$/.exec(pathname);
    if (match) return json({ agentId: match[1], ...(options.health ? { status: 'error', errorCode: options.health } : { status: 'ready' }) });
    if (pathname === '/api/config/repos') return repositories.respond(route);
    const responses: Record<string, unknown> = {
      '/api/github/repos': { repos: ['sample/app'], suggestionScope: options.unverifiedRepos ? 'unverified' : 'installation' },
      '/api/github/repos/sample/app/branches': { branches: ['main'], defaultBranch: 'main' },
      '/api/repositories/indexing-status': { repositories: [] },
      '/api/user/repo-preferences': { preferences: {} },
      '/api/notifications/unread-count': { unreadCount: 0 },
    };
    if (pathname in responses) return json(responses[pathname]);
    return route.fulfill({ status: 503, json: { error: 'Unavailable in first-run fixture' } });
  });
  return { mutations, readPaths, repositories };
}

for (const width of [390, 1440]) test('home guides a new admin through real configuration at ' + width + 'px', async ({ page }) => {
  await page.setViewportSize({ width, height: 850 });
  const { mutations, readPaths, repositories } = await instance(page);
  await page.goto('/');
  const setup = page.getByRole('region', { name: 'Workspace setup' });
  await expect(setup.getByRole('heading', { name: 'Set up a coding agent' })).toBeVisible();
  expect(mutations).toEqual([]);
  expect(readPaths).not.toContain('/api/config/agents');
  await page.screenshot({ fullPage: true, path: test.info().outputPath('welcome-' + width + '.png') });
  expect(await setup.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  await setup.getByRole('button', { name: /Codex OpenAI/ }).click();
  const dialog = page.getByRole('dialog', { name: 'Add new agent' });
  await expect(dialog.getByRole('button', { name: /^codex$/i })).toHaveAttribute('aria-pressed', 'true');
  await expect(dialog.getByRole('textbox', { name: 'ID / Alias' })).toBeHidden();
  await dialog.getByRole('button', { name: 'Advanced options' }).click();
  await expect(dialog.getByRole('textbox', { name: 'ID / Alias' })).toHaveValue('codex');
  await dialog.getByRole('button', { name: 'Hide advanced options' }).click();
  await page.screenshot({fullPage: true, path: test.info().outputPath('provider-' + width + '.png')});
  await dialog.getByRole('button', { name: 'Use existing config' }).click();
  await dialog.locator('button[type="submit"]').click();
  await expect(setup.getByText('Agent settings saved.')).toBeVisible();
  await setup.getByRole('button', { name: 'Return to setup' }).click();
  expect(mutations).toEqual(['/api/config/agents']);
  await setup.getByRole('button', { name: 'Check agent', exact: true }).click();
  await expect(setup.getByText(/Agent check passed/)).toBeVisible();
  await setup.getByRole('button', { name: 'Continue', exact: true }).click();
  await setup.getByRole('button', { name: 'Choose a repository' }).click();
  const picker = page.getByRole('dialog', { name: 'Add Repository' });
  await page.screenshot({ fullPage: true, path: test.info().outputPath('repository-' + width + '.png') });
  await picker.getByPlaceholder('owner/repo').fill('other/private');
  await expect(picker.getByRole('button', { name: 'Add Repository', exact: true })).toBeDisabled();
  await picker.getByPlaceholder('owner/repo').fill('sample/app');
  expect(repositories.writes).toHaveLength(0);
  await picker.getByRole('button', { name: 'Add Repository', exact: true }).click();
  await setup.getByRole('button', { name: 'Continue with saved repository' }).click();
  await expect(setup.getByRole('link', { name: 'Browse existing GitHub issues' })).toHaveAttribute('href', 'https://github.com/sample/app/issues');
  await page.screenshot({ fullPage: true, path: test.info().outputPath('first-task-' + width + '.png') });
  await setup.getByRole('link', { name: 'Create first task' }).click();
  await expect(page).toHaveURL(/\/tasks\/new$/);
  const task = page.getByRole('dialog', { name: 'New task' });
  await expect(task).toBeVisible();
  await expect(task.getByLabel('Agent', { exact: true })).toHaveValue('codex');
  expect(repositories.writes).toHaveLength(1);
  expect(mutations).toHaveLength(3); // save agent, explicitly check it, save repo. No task or issue write.
});

test('restart resumes persisted configuration, not a local success or a pending task', async ({ page }) => {
  const { mutations } = await instance(page, { agents: [savedAgent] });
  await page.goto('/');
  const setup = page.getByRole('region', { name: 'Workspace setup' });
  await expect(setup.getByRole('heading', { name: 'Connect a repository' })).toBeVisible();
  await setup.getByRole('button', { name: 'Explore dashboard' }).click();
  await page.reload();
  await page.getByRole('button', { name: 'Resume workspace setup' }).click();
  await expect(setup.getByRole('heading', { name: 'Connect a repository' })).toBeVisible();
  expect(mutations).toEqual([]);
});

for (const [failure, message] of [
  ['auth_required', 'working login'], ['runtime_unavailable', 'runtime is unavailable'], ['unknown', 'Could not verify'],
] as const) test('explicit check reports ' + failure + ' without enabling launch', async ({ page }) => {
  await instance(page, { agents: [savedAgent], health: failure });
  await page.goto('/');
  const setup = page.getByRole('region', { name: 'Workspace setup' });
  await setup.getByRole('button', { name: 'Back to agent' }).click();
  await setup.getByRole('button', { name: 'Check agent', exact: true }).click();
  await expect(setup.getByText(new RegExp(message))).toBeVisible();
  await expect(setup.getByRole('link', { name: 'Create first task' })).toHaveCount(0);
});

for (const [name, options, path] of [
  ['member', { member: true }, '/'], ['demo', { demo: true }, '/'], ['catalog forbidden', { denyCatalog: true }, '/'],
  ['unclassifiable history', { badTaskResponse: true }, '/'], ['partial catalog entry', { partialCatalog: true }, '/'], ['previous work', { tasks: 4 }, '/'],
  ['configured', { agents: [savedAgent], repo: true }, '/'], ['scoped dashboard', {}, '/?repository=sample%2Fapp'],
] as const) test(name + ' retains the dashboard', async ({ page }) => {
  const { mutations } = await instance(page, options);
  await page.goto(path);
  await expect(page.getByTestId('happening-now-section')).toBeVisible();
  await expect(page.getByRole('region', { name: 'Workspace setup' })).toHaveCount(0);
  expect(mutations.filter(p => p.endsWith('/health') || p.includes('/config/'))).toEqual([]);
});

test('unverified installation does not enable adding an unconfirmed repository', async ({ page }) => {
  await instance(page, { agents: [savedAgent], unverifiedRepos: true });
  await page.goto('/');
  await expect(page.getByRole('button', { name: 'Choose a repository' })).toBeDisabled();
  await expect(page.getByRole('link', { name: 'repository settings' })).toHaveAttribute('href', '/repositories');
});

test('a direct repository-settings link stays at its destination even on an empty instance', async ({ page }) => {
  const { mutations } = await instance(page);
  await page.goto('/repositories');
  await expect(page.getByRole('button', { name: '+ Add Repository', exact: true })).toBeVisible();
  await expect(page).toHaveURL(/\/repositories$/);
  await expect(page.getByRole('region', { name: 'Workspace setup' })).toHaveCount(0);
  expect(mutations).toEqual([]);
});

test('selecting a provider is not a write; cancel preserves a clean setup', async ({ page }) => {
  const { mutations } = await instance(page);
  await page.goto('/');
  const setup = page.getByRole('region', { name: 'Workspace setup' });
  await setup.getByRole('button', { name: /Claude Code Anthropic/ }).click();
  const dialog = page.getByRole('dialog', { name: 'Add new agent' });
  await expect(dialog.getByRole('button', { name: /^claude$/i })).toHaveAttribute('aria-pressed', 'true');
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  await setup.getByRole('button', { name: 'Return to setup' }).click();
  await expect(setup.getByRole('button', { name: /Codex OpenAI/ })).toBeVisible();
  expect(mutations).toEqual([]);
});

test('legacy catalog identity without provider type cannot be health checked', async ({ page }) => {
  const { mutations } = await instance(page, { agents: [savedAgent], legacyAgent: true });
  await page.goto('/');
  const setup = page.getByRole('region', { name: 'Workspace setup' });
  await expect(setup.getByRole('heading', { name: 'Set up a coding agent' })).toBeVisible();
  await expect(setup.getByRole('button', { name: 'Check agent', exact: true })).toHaveCount(0);
  expect(mutations).toEqual([]);
});

test('missing matching runner capability cannot trigger a health probe', async ({ page }) => {
  const { mutations } = await instance(page, { agents: [savedAgent], unknownRuntime: true });
  await page.goto('/');
  const setup = page.getByRole('region', { name: 'Workspace setup' });
  await setup.getByRole('button', { name: 'Back to agent' }).click();
  await setup.getByRole('button', { name: 'Check agent', exact: true }).click();
  await expect(setup.getByText(/supported agent runtime could not be established/)).toBeVisible();
  expect(mutations).toEqual([]);
});

test('leaving during the passive runner read cannot start a later health probe', async ({ page }) => {
  const { mutations } = await instance(page, { agents: [savedAgent] });
  let release!: () => void;
  let entered!: () => void;
  const waiting = new Promise<void>(resolve => { release = resolve; });
  const began = new Promise<void>(resolve => { entered = resolve; });
  await page.route('**/api/agent-runtime-capabilities', async route => {
    entered();
    await waiting;
    await route.fallback();
  });
  await page.goto('/');
  const setup = page.getByRole('region', { name: 'Workspace setup' });
  await setup.getByRole('button', { name: 'Back to agent' }).click();
  await setup.getByRole('button', { name: 'Check agent', exact: true }).click();
  await began;
  await setup.getByRole('button', { name: 'Explore dashboard' }).click();
  release();
  await expect(page.getByTestId('happening-now-section')).toBeVisible();
  expect(mutations.filter(path => path.endsWith('/health'))).toEqual([]);
});

test('preselected Dot remains disabled until switching to a new local agent', async ({ page }) => {
  const { mutations } = await instance(page);
  await page.goto('/');
  const setup = page.getByRole('region', { name: 'Workspace setup' });
  await setup.getByRole('button', { name: 'Dot', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Add new agent' });
  const enabled = dialog.getByRole('checkbox', { name: 'Enabled' });
  await expect(enabled).not.toBeChecked();
  await dialog.getByRole('button', { name: /^codex$/i }).click();
  await expect(enabled).toBeChecked();
  // The actual checkbox is keyboard-accessible but intentionally covered by its visual switch.
  await enabled.press('Space');
  await expect(enabled).not.toBeChecked();
  await dialog.getByRole('button', { name: /^dot$/i }).click();
  await expect(enabled).not.toBeChecked();
  await dialog.getByRole('button', { name: /^codex$/i }).click();
  await expect(enabled).not.toBeChecked();
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  expect(mutations).toEqual([]);
});
