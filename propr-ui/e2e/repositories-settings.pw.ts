/* eslint-disable max-lines -- one spec covers every repository settings control against the same API stub */
import { expect, test, type Page } from '@playwright/test';
import { mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import type { CurrentUser, MonitoredRepo } from '../src/api/proprApi';
import { repositoryConfigFixture, repositoryRevision, type RepositoryConfigFixture } from './repositoryRevision.fixture';

const repositoryIconFixture = fileURLToPath(new URL('../public/logo.png', import.meta.url));

async function capturePreview(page: Page, name: string, clip?: { x: number; y: number; width: number; height: number }) {
  if (!process.env.PROPR_CAPTURE_PREVIEWS) return;
  await mkdir('../.propr/previews', { recursive: true });
  await page.screenshot({ animations: 'disabled', path: `../.propr/previews/${name}.png`, clip });
}

async function stubRepositoryApis(page: Page, canManage = true, initialRepos?: MonitoredRepo[], shared?: RepositoryConfigFixture, exposeRevision = true) {
  const configuration = shared ?? repositoryConfigFixture(initialRepos ?? [
    { id: 'propr', name: 'integry/propr', enabled: true, autoFollowupOnFailedCi: false, visualPreview: { enabled: true, types: ['image'] } },
    { id: 'sdk', name: 'integry/integration-sdk', enabled: true, baseBranch: 'main', visualPreview: { enabled: false, types: ['image'] } },
    { id: 'docs', name: 'integry/documentation', enabled: false, visualPreview: { enabled: true, types: ['image'] } },
  ]);
  let chatLoads = 0;
  const indexingWrites: { path: string; body: unknown }[] = [];
  const improvementRequests: Record<string, unknown>[] = [];
  await page.routeWebSocket('**/socket.io/**', socket => socket.close());
  await page.route('https://raw.githubusercontent.com/**', route => route.fulfill({
    path: repositoryIconFixture,
    contentType: 'image/png',
  }));
  await page.route('**/api/**', async route => {
    const path = new URL(route.request().url()).pathname;
    let json: unknown;
    switch (path) {
      case '/api/auth/demo-mode': json = { demoMode: false }; break;
      case '/api/auth/user':
        json = {
          id: 'preview-user',
          login: 'preview',
          username: 'preview',
          displayName: 'Preview User',
          email: null,
          avatarUrl: null,
          role: canManage ? 'admin' : 'member',
          permissions: canManage ? ['instance.manage_settings'] : [],
          authorizationSource: 'local',
        } satisfies CurrentUser;
        break;
      case '/api/config/repos': return configuration.respond(route, exposeRevision);
      case '/api/config/repos/trigger-indexing':
      case '/api/config/repos/stop-indexing':
        indexingWrites.push({ path, body: route.request().postDataJSON() });
        json = { success: true };
        break;
      case '/api/instance/catalog': json = { repositories: configuration.repos, agents: [] }; break;
      case '/api/github/repos': json = { repos: [] }; break;
      case '/api/github/repos/integry/propr/workflows':
        json = { workflows: [
          { id: 1, name: 'Build and lint', file: 'pr-build-check.yml', path: '.github/workflows/pr-build-check.yml', triggers: ['pull_request'], pullRequest: true },
          { id: 2, name: 'Full test suite', file: 'pr-test-on-label.yml', path: '.github/workflows/pr-test-on-label.yml', triggers: ['pull_request'], pullRequest: true },
        ] };
        break;
      case '/api/config/settings': json = { auto_resolve_merge_conflicts: true }; break;
      case '/api/user/repo-preferences': json = { preferences: { 'integry/propr': { starred: true } } }; break;
      case '/api/repositories/indexing-status':
        json = { repositories: configuration.repos.map((repo, index) => ({
          full_name: repo.name, branch: repo.baseBranch || 'HEAD', indexing_status: 'completed',
          last_indexed_at: new Date(Date.now() - (index + 1) * 3600000).toISOString(), last_indexed_hash: '8a6fe50123456789', last_indexed_commit_message: 'Update repository',
          icon_path: index < 2 ? 'public/logo.png' : null,
        })) };
        break;
      case '/api/repos/chat/messages': chatLoads++; json = { messages: [] }; break;
      case '/api/repos/improvements':
        improvementRequests.push(route.request().postDataJSON());
        json = { success: true, suggestions: [{ title: 'Adopt shared retry helper', description: 'Mirror the reference repository retry wrapper for outbound calls.' }] };
        break;
      case '/api/notifications/unread-count': json = { unreadCount: 0 }; break;
      default:
        await route.fulfill({ status: 503, json: { error: 'Optional API unavailable in repository UI test' } });
        return;
    }
    await route.fulfill({ json });
  });
  return { writes: configuration.writes, indexingWrites, improvementRequests, chatLoads: () => chatLoads };
}

test('a stale browser tab reloads a repository added in another context before retrying an edit', async ({ browser, baseURL }) => {
  const initial = [{ id: 'one', name: 'acme/one', enabled: true, autoFollowupOnFailedCi: false }];
  const configuration = repositoryConfigFixture(initial);
  const first = await browser.newPage({ baseURL, viewport: { width: 1440, height: 900 } });
  const second = await browser.newPage({ baseURL, viewport: { width: 1440, height: 900 } });
  try {
    await stubRepositoryApis(first, true, undefined, configuration);
    await stubRepositoryApis(second, true, undefined, configuration);
    await Promise.all([first.goto('/repositories'), second.goto('/repositories')]);
    await expect(first.getByRole('button', { name: 'Select acme/one', exact: true })).toBeVisible();
    await expect(second.getByRole('button', { name: 'Select acme/one', exact: true })).toBeVisible();

    await first.getByRole('button', { name: 'Select acme/one', exact: true }).click();
    await second.getByRole('button', { name: '+ Add Repository' }).click();
    const modal = second.getByRole('dialog', { name: 'Add Repository' });
    await modal.getByLabel('Repository *').fill('acme/two');
    await modal.getByRole('button', { name: 'Add Repository', exact: true }).click();
    await expect.poll(() => configuration.repos.map(repo => repo.name)).toEqual(['acme/one', 'acme/two']);
    await expect(second.getByText('Saved', { exact: true }).first()).toBeVisible();

    const settings = first.getByRole('region', { name: 'Settings for acme/one', exact: true });
    const automatic = settings.getByRole('checkbox', { name: /Automatic CI follow-up/i });
    await settings.getByText('Auto CI follow-up', { exact: true }).click();
    await expect(first.getByText('Repository configuration changed. Review the current list and repeat your change.', { exact: true }).first()).toBeVisible();
    await expect(first.getByRole('button', { name: 'Select acme/two', exact: true })).toBeVisible();
    await expect(automatic).not.toBeChecked();
    expect(configuration.attempts.at(-1)?.expectedRevision).toBe(repositoryRevision(initial));
    expect(configuration.writes).toHaveLength(1);

    await settings.getByText('Auto CI follow-up', { exact: true }).click();
    await expect.poll(() => configuration.writes.length).toBe(2);
    expect(configuration.repos.map(repo => repo.name)).toEqual(['acme/one', 'acme/two']);
    expect(configuration.repos[0].autoFollowupOnFailedCi).toBe(true);
    expect(configuration.attempts.at(-1)?.expectedRevision).toBe(repositoryRevision(configuration.writes[0]));
    await expect(first.getByText('Saved', { exact: true }).first()).toBeVisible();
  } finally { await Promise.all([first.close(), second.close()]); }
});

test('missing repository revision never permits a whole-list mutation', async ({ page }) => {
  const configuration = repositoryConfigFixture([{ id: 'one', name: 'acme/one', enabled: true }]);
  await stubRepositoryApis(page, true, undefined, configuration, false);
  await page.goto('/repositories');
  await page.getByRole('button', { name: 'Select acme/one', exact: true }).click();
  const automatic = page.getByRole('region', { name: 'Settings for acme/one' })
    .getByRole('checkbox', { name: /Automatic CI follow-up/i });
  await page.getByRole('region', { name: 'Settings for acme/one' }).getByText('Auto CI follow-up', { exact: true }).click();
  await expect(automatic).not.toBeChecked();
  await expect(page.getByText('Reload the current repository configuration before saving again.', { exact: true }).first()).toBeVisible();
  expect(configuration.attempts).toHaveLength(0);
});

test('edits the Connect Plus inline policy for all repository branches', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const api = await stubRepositoryApis(page, true, ['main', 'release'].map(branch => ({
    id: branch, name: 'acme/storefront', baseBranch: branch, enabled: true,
    visualPreview: { enabled: true, types: ['image'] },
  })));
  await page.goto('/repositories');
  await page.getByRole('button', { name: 'Select acme/storefront', exact: true }).first().click();
  const repository = page.getByRole('region', { name: 'Settings for acme/storefront' });
  const policy = repository.getByRole('combobox', { name: 'Connect Plus inline images for acme/storefront' });
  await expect(policy).toHaveValue('auto');
  await policy.selectOption('originals-only');
  await expect.poll(() => api.writes.at(-1)?.map(repo => repo.visualPreview?.connectInlinePreview))
    .toEqual(['originals-only', 'originals-only']);
  await expect(repository.getByText('Anyone with a public image link can view the preview.', { exact: false })).toBeVisible();

  const control = policy.locator('../../..');
  await control.scrollIntoViewIfNeeded();
  const box = await control.boundingBox();
  if (box) await capturePreview(page, 'connect-inline-repository-policy', box);
});

test('shows and updates the follow-up CI cancellation option and its workflow selection', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const api = await stubRepositoryApis(page, true, [
    {
      id: 'propr-main', name: 'integry/propr', baseBranch: 'main', enabled: true,
      cancelCiDuringFollowup: true, cancelCiDuringFollowupWorkflows: ['pr-build-check.yml'],
      visualPreview: { enabled: false, types: ['image'] }
    },
    { id: 'propr-release', name: 'integry/propr', baseBranch: 'release', enabled: true, visualPreview: { enabled: false, types: ['image'] } },
  ]);
  await page.goto('/repositories');
  await page.getByRole('button', { name: 'Select integry/propr', exact: true }).nth(1).click();
  const settings = page.getByRole('region', { name: 'Settings for integry/propr', exact: true });
  const cancelCi = settings.getByRole('checkbox', { name: 'Cancel CI during follow-up implementation for integry/propr', exact: true });
  const workflows = settings.getByRole('textbox', { name: 'Validation workflows to cancel for integry/propr', exact: true });
  await expect(cancelCi).toBeChecked();
  await expect(workflows).toHaveValue('pr-build-check.yml');
  await expect(settings.getByText(/Cancels exactly this workflow: pr-build-check\.yml\./)).toBeVisible();

  // The selection is stored for every branch entry of the repository.
  await workflows.fill('pr-build-check.yml, .github/workflows/pr-test-on-label.yml');
  await workflows.blur();
  await expect.poll(() => api.writes.at(-1)?.map(repo => repo.cancelCiDuringFollowupWorkflows))
    .toEqual([['pr-build-check.yml', '.github/workflows/pr-test-on-label.yml'], ['pr-build-check.yml', '.github/workflows/pr-test-on-label.yml']]);

  // Clearing the selection leaves CI running.
  await workflows.fill('');
  await workflows.blur();
  const emptySelection = settings.getByText(/follow-up runs leave CI running/);
  await expect(emptySelection).toBeVisible();
  if (process.env.PROPR_CAPTURE_PREVIEWS) {
    await mkdir('../.propr/previews', { recursive: true });
    await emptySelection.locator('..').screenshot({
      animations: 'disabled', path: '../.propr/previews/repository-cancel-ci-empty-selection.png',
    });
  }

  await settings.getByText('Cancel CI while follow-up implementation is in progress', { exact: true }).click();
  await expect(cancelCi).not.toBeChecked();
  await expect(workflows).toBeHidden();
  await expect.poll(() => api.writes.at(-1)?.map(repo => repo.cancelCiDuringFollowup)).toEqual([false, false]);
});

test('sets the repository-wide merge-conflict auto-resolve override against the instance default', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const api = await stubRepositoryApis(page, true, [
    { id: 'propr-main', name: 'integry/propr', baseBranch: 'main', enabled: true, visualPreview: { enabled: false, types: ['image'] } },
    { id: 'propr-release', name: 'integry/propr', baseBranch: 'release', enabled: true, visualPreview: { enabled: false, types: ['image'] } },
  ]);
  await page.goto('/repositories');
  await page.getByRole('button', { name: 'Select integry/propr', exact: true }).first().click();
  const settings = page.getByRole('region', { name: 'Settings for integry/propr', exact: true });
  const autoResolve = settings.getByRole('combobox', { name: 'Auto-resolve merge conflicts for integry/propr', exact: true });
  await expect(autoResolve).toHaveValue('inherit');
  await expect(autoResolve.getByRole('option', { name: 'Use instance default (currently On)' })).toHaveCount(1);
  await settings.evaluate(element => element.scrollTo({ top: element.scrollHeight }));
  await capturePreview(page, 'repository-auto-resolve-inherit');

  await autoResolve.selectOption('never');
  await expect.poll(() => api.writes.at(-1)?.map(repo => repo.autoResolveMergeConflicts)).toEqual([false, false]);
  await capturePreview(page, 'repository-auto-resolve-never');

  await autoResolve.selectOption('inherit');
  await expect.poll(() => api.writes.at(-1)?.map(repo => repo.autoResolveMergeConflicts)).toEqual([null, null]);
});

test('assigns finished pull requests with a shared, validated default assignee', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const api = await stubRepositoryApis(page, true, [
    { id: 'propr-main', name: 'integry/propr', baseBranch: 'main', enabled: true, visualPreview: { enabled: false, types: ['image'] } },
    { id: 'propr-release', name: 'integry/propr', baseBranch: 'release', enabled: true, visualPreview: { enabled: false, types: ['image'] } },
    { id: 'sdk', name: 'integry/integration-sdk', enabled: true, visualPreview: { enabled: false, types: ['image'] } },
  ]);
  await page.goto('/repositories');
  await page.getByRole('button', { name: 'Select integry/propr', exact: true }).nth(1).click();
  const settings = page.getByRole('region', { name: 'Settings for integry/propr', exact: true });
  const assign = settings.getByRole('checkbox', { name: 'Assign pull requests for integry/propr', exact: true });
  const login = settings.getByRole('textbox', { name: 'Default assignee for integry/propr', exact: true });
  const review = settings.getByRole('checkbox', { name: 'Request a review from the assignee for integry/propr', exact: true });
  const autoAssignWrites = () => api.writes.at(-1)?.map(repo => [repo.id, repo.autoAssignPullRequests, repo.autoAssignDefaultAssignee, repo.autoAssignRequestReview]);

  // Off for a repository that never configured it, with no inert configuration on show.
  await expect(assign).not.toBeChecked();
  await expect(login).toHaveCount(0);
  await expect(review).toHaveCount(0);

  await settings.getByText('Assign the pull request when ProPR finishes', { exact: true }).click();
  await expect(assign).toBeChecked();
  await expect.poll(autoAssignWrites).toEqual([
    ['propr-main', true, null, false], ['propr-release', true, null, false], ['sdk', false, null, false],
  ]);
  await expect(login).toHaveValue('');
  await expect(settings.getByText('Empty, so the author of the issue is assigned. Bot authors are skipped.', { exact: true })).toBeVisible();
  // Let the toggle's confirmation expire so a later one could only come from a new save.
  await expect(page.getByText('Saved', { exact: true }).filter({ visible: true })).toBeHidden({ timeout: 6000 });

  // An invalid login is reported inline and never written.
  const writesBeforeInvalid = api.writes.length;
  await login.fill('not a login');
  await login.blur();
  await expect(login).toHaveAttribute('aria-invalid', 'true');
  await expect(settings.getByRole('alert').filter({ hasText: 'Enter a GitHub login' })).toBeVisible();
  await expect(page.getByText('Saved', { exact: true }).filter({ visible: true })).toBeHidden();
  expect(api.writes).toHaveLength(writesBeforeInvalid);
  await capturePreview(page, 'repository-auto-assign-invalid-login');

  // Typing alone saves nothing; blur commits once, for every branch entry.
  await login.fill('');
  await login.pressSequentially('@octocat');
  expect(api.writes).toHaveLength(writesBeforeInvalid);
  await login.blur();
  await expect.poll(autoAssignWrites).toEqual([
    ['propr-main', true, 'octocat', false], ['propr-release', true, 'octocat', false], ['sdk', false, null, false],
  ]);
  expect(api.writes).toHaveLength(writesBeforeInvalid + 1);
  await expect(settings.getByText('Pull requests are assigned to', { exact: false })).toContainText('@octocat');

  await settings.getByText('Also request a review from the assignee', { exact: true }).click();
  await expect(review).toBeChecked();
  await expect(assign).toBeChecked();
  await expect.poll(autoAssignWrites).toEqual([
    ['propr-main', true, 'octocat', true], ['propr-release', true, 'octocat', true], ['sdk', false, null, false],
  ]);
  await settings.evaluate(element => element.scrollTo({ top: 0 }));
  await login.scrollIntoViewIfNeeded();
  await capturePreview(page, 'repository-auto-assign-enabled');

  // The other branch entry shows the same shared state.
  await page.getByRole('button', { name: 'Select integry/propr', exact: true }).first().click();
  await expect(login).toHaveValue('octocat');
  await expect(review).toBeChecked();

  // Clearing the login and pressing Enter returns assignment to the issue author.
  await login.fill('');
  await login.press('Enter');
  await expect.poll(autoAssignWrites).toEqual([
    ['propr-main', true, null, true], ['propr-release', true, null, true], ['sdk', false, null, false],
  ]);
  await expect(settings.getByText('Empty, so the author of the issue is assigned. Bot authors are skipped.', { exact: true })).toBeVisible();
  await login.fill('hubot');
  await login.blur();
  await expect.poll(() => api.writes.at(-1)?.map(repo => repo.autoAssignDefaultAssignee)).toEqual(['hubot', 'hubot', null]);

  // Turning assignment off hides the details but keeps their stored values.
  await settings.getByText('Assign the pull request when ProPR finishes', { exact: true }).click();
  await expect(assign).not.toBeChecked();
  await expect(login).toHaveCount(0);
  await expect(review).toHaveCount(0);
  await expect.poll(autoAssignWrites).toEqual([
    ['propr-main', false, 'hubot', true], ['propr-release', false, 'hubot', true], ['sdk', false, null, false],
  ]);
});

test('turns the PR title status off and on for every branch of the repository', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const api = await stubRepositoryApis(page, true, [
    { id: 'propr-main', name: 'integry/propr', baseBranch: 'main', enabled: true, visualPreview: { enabled: false, types: ['image'] } },
    { id: 'propr-release', name: 'integry/propr', baseBranch: 'release', enabled: true, visualPreview: { enabled: false, types: ['image'] } },
    { id: 'sdk', name: 'integry/integration-sdk', enabled: true, visualPreview: { enabled: false, types: ['image'] } },
  ]);
  await page.goto('/repositories');
  await page.getByRole('button', { name: 'Select integry/propr', exact: true }).nth(1).click();
  const settings = page.getByRole('region', { name: 'Settings for integry/propr', exact: true });
  const titleStatus = settings.getByRole('checkbox', { name: 'Show status in pull request titles for integry/propr', exact: true });
  const label = 'Show status in pull request titles';
  const titleStatusWrites = () => api.writes.at(-1)?.map(repo => [repo.id, repo.prTitleStatus]);

  await expect(titleStatus).toBeChecked();
  // Clicking scrolls outer containers too; show the Automation section in the settings panel only.
  await settings.evaluate(panel => {
    for (const element of [document.scrollingElement, ...document.querySelectorAll('*')]) if (element && element !== panel) element.scrollTop = 0;
    const control = panel.querySelector('input[aria-label^="Show status in pull request titles"]')?.closest('label');
    if (control) panel.scrollTop = (control as HTMLElement).getBoundingClientRect().top - panel.getBoundingClientRect().top + panel.scrollTop - 420;
  });
  await capturePreview(page, 'repository-pr-title-status-on');

  await settings.getByText(label, { exact: true }).click();
  await expect(titleStatus).not.toBeChecked();
  await expect.poll(titleStatusWrites).toEqual([['propr-main', false], ['propr-release', false], ['sdk', true]]);

  await settings.getByText(label, { exact: true }).click();
  await expect(titleStatus).toBeChecked();
  await expect.poll(titleStatusWrites).toEqual([['propr-main', true], ['propr-release', true], ['sdk', true]]);
});

test('shows the whole repository-wide selection the worker may cancel', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  // Two valid branch entries, each with a selection of its own: the worker cancels
  // both workflows, so the settings must name both rather than only the first.
  await stubRepositoryApis(page, true, [
    {
      id: 'propr-main', name: 'integry/propr', baseBranch: 'main', enabled: true,
      cancelCiDuringFollowup: true, cancelCiDuringFollowupWorkflows: ['pr-build-check.yml'],
      visualPreview: { enabled: false, types: ['image'] }
    },
    {
      id: 'propr-release', name: 'integry/propr', baseBranch: 'release', enabled: true,
      cancelCiDuringFollowup: true, cancelCiDuringFollowupWorkflows: ['pr-test-on-label.yml', 'PR-BUILD-CHECK.YML'],
      visualPreview: { enabled: false, types: ['image'] }
    },
  ]);
  await page.goto('/repositories');
  await page.getByRole('button', { name: 'Select integry/propr', exact: true }).nth(1).click();
  const settings = page.getByRole('region', { name: 'Settings for integry/propr', exact: true });
  const workflows = settings.getByRole('textbox', { name: 'Validation workflows to cancel for integry/propr', exact: true });
  await expect(workflows).toHaveValue('pr-build-check.yml, pr-test-on-label.yml');
  await expect(settings.getByText(/Cancels exactly these 2 workflows: pr-build-check\.yml, pr-test-on-label\.yml\./)).toBeVisible();
  await capturePreview(page, 'repository-cancel-ci-union-selection');
});

test('shows and updates shared settings while preserving the selected branch', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const sharedPreview = { enabled: true, types: ['video'], instructions: 'Capture the repository settings.' } satisfies NonNullable<MonitoredRepo['visualPreview']>;
  const api = await stubRepositoryApis(page, true, [
    { id: 'propr-main', name: 'integry/propr', baseBranch: 'main', enabled: true, autoFollowupOnFailedCi: true, visualPreview: sharedPreview },
    { id: 'propr-release', name: 'integry/propr', baseBranch: 'release', enabled: false, autoFollowupOnFailedCi: false, visualPreview: { enabled: false, types: ['image'], instructions: 'Stale branch instructions.' } },
  ]);
  await page.goto('/repositories');
  await page.getByRole('button', { name: 'Select integry/propr', exact: true }).nth(1).click();
  const settings = page.getByRole('region', { name: 'Settings for integry/propr', exact: true });
  const autoCi = settings.getByRole('checkbox', { name: 'Automatic CI follow-up for integry/propr', exact: true });
  const previews = settings.getByRole('checkbox', { name: 'Visual previews for integry/propr', exact: true });
  await expect(autoCi).toBeChecked();
  await expect(previews).toBeChecked();
  await expect(settings.getByRole('textbox', { name: 'Visual preview instructions for integry/propr', exact: true })).toHaveValue(sharedPreview.instructions);
  await expect(settings.getByRole('button', { name: 'Videos', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(settings.getByRole('button', { name: 'Images', exact: true })).toHaveAttribute('aria-pressed', 'false');
  await expect(settings.getByText('release', { exact: true })).toBeVisible();
  await expect(settings.getByRole('checkbox', { name: 'Monitor integry/propr', exact: true })).not.toBeChecked();
  await capturePreview(page, 'repositories-shared-branch-settings');

  await settings.getByText('Auto CI follow-up', { exact: true }).click();
  await expect(autoCi).not.toBeChecked();
  await expect.poll(() => api.writes.at(-1)?.map(repo => repo.autoFollowupOnFailedCi)).toEqual([false, false]);
  await settings.getByText('Visual previews', { exact: true }).click();
  await expect(previews).not.toBeChecked();
  await expect.poll(() => api.writes.at(-1)?.map(repo => repo.visualPreview)).toEqual([
    { ...sharedPreview, enabled: false }, { ...sharedPreview, enabled: false },
  ]);
  await settings.getByText('Monitor repository', { exact: true }).click();
  await expect.poll(() => api.writes.at(-1)?.map(repo => ({ id: repo.id, baseBranch: repo.baseBranch, enabled: repo.enabled }))).toEqual([
    { id: 'propr-main', baseBranch: 'main', enabled: true },
    { id: 'propr-release', baseBranch: 'release', enabled: true },
  ]);
  await settings.getByRole('button', { name: 'Reindex repository', exact: true }).click();
  await expect.poll(() => api.indexingWrites[0]).toEqual({
    path: '/api/config/repos/trigger-indexing',
    body: { repository: 'integry/propr', baseBranch: 'release', fullReindex: true },
  });
});

test('silences notifications for every branch entry of the selected repository', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const api = await stubRepositoryApis(page, true, [
    { id: 'propr-main', name: 'integry/propr', baseBranch: 'main', enabled: true, visualPreview: { enabled: false, types: ['image'] } },
    { id: 'propr-release', name: 'integry/propr', baseBranch: 'release', enabled: true, visualPreview: { enabled: false, types: ['image'] } },
    { id: 'sdk', name: 'integry/integration-sdk', enabled: true, visualPreview: { enabled: false, types: ['image'] } },
  ]);
  await page.goto('/repositories');
  await page.getByRole('button', { name: 'Select integry/propr', exact: true }).first().click();
  const settings = page.getByRole('region', { name: 'Settings for integry/propr', exact: true });
  const notifications = settings.getByRole('checkbox', { name: 'Notifications for integry/propr', exact: true });
  await expect(notifications).toBeChecked();
  await expect(settings.getByText('Generate Inbox and push notifications for this repository.', { exact: false })).toBeVisible();

  await settings.locator('label', { has: page.getByRole('checkbox', { name: 'Notifications for integry/propr', exact: true }) }).click();
  await expect(notifications).not.toBeChecked();
  await expect.poll(() => api.writes.at(-1)?.map(repo => [repo.id, repo.notificationsEnabled])).toEqual([
    ['propr-main', false], ['propr-release', false], ['sdk', true],
  ]);
  await expect(page.getByText('Saved', { exact: true }).filter({ visible: true })).toBeVisible();
  await capturePreview(page, 'repository-notifications-disabled');

  // The selection is the URL, so the reload reopens the same entry.
  await page.reload();
  await expect(page.getByRole('button', { name: 'Select integry/propr', exact: true }).first()).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByRole('checkbox', { name: 'Notifications for integry/propr', exact: true })).not.toBeChecked();
});

test('keeps navigation compact and saves settings for the selected repository', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const api = await stubRepositoryApis(page);
  await page.goto('/repositories');
  await expect(page.getByRole('region', { name: /Settings for/ })).toHaveCount(0);
  const propr = page.getByRole('button', { name: 'Select integry/propr', exact: true });
  const sdk = page.getByRole('button', { name: 'Select integry/integration-sdk', exact: true });
  await expect(propr.locator('../..').getByTestId('repository-icon-image')).toBeVisible();
  await expect(propr.locator('../..').getByTestId('repository-icon-image')).toHaveAttribute(
    'src',
    /\/integry\/propr\/8a6fe50123456789\/public\/logo\.png$/,
  );
  await capturePreview(page, 'repository-icons-desktop');
  const originalHeight = (await propr.locator('../..').boundingBox())!.height;
  expect(originalHeight).toBe((await sdk.locator('../..').boundingBox())!.height);
  await expect(propr.locator('../..').getByText('8a6fe50', { exact: true })).toBeVisible();
  await expect(propr.locator('../..').locator('time')).toHaveText('1h ago');
  await propr.click();
  const settings = page.getByRole('region', { name: 'Settings for integry/propr', exact: true });
  await expect(settings).toBeVisible();
  await expect(settings.getByRole('heading', { name: 'Repository settings', exact: true })).toHaveCount(0);
  await expect(propr.locator('../..').getByRole('checkbox')).toHaveCount(0);
  await expect(propr.locator('../..').getByRole('button')).toHaveCount(1);
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await expect(settings).toBeVisible();
  await expect(page.getByRole('button', { name: 'Chat', exact: true })).toBeVisible();
  await expect.poll(api.chatLoads).toBeGreaterThan(0);
  const initialChatLoads = api.chatLoads();
  await settings.getByText('Auto CI follow-up', { exact: true }).click();
  await settings.getByRole('textbox', { name: 'Visual preview instructions for integry/propr', exact: true }).fill('Capture separate desktop and mobile views.');
  await settings.getByRole('button', { name: 'Videos', exact: true }).click();
  await expect.poll(() => api.writes.at(-1)?.[0].visualPreview).toEqual({
    enabled: true, types: ['image', 'video'], instructions: 'Capture separate desktop and mobile views.',
  });
  expect(api.writes.at(-1)?.[0].autoFollowupOnFailedCi).toBe(true);
  expect(api.writes.at(-1)?.[1].visualPreview?.enabled).toBe(false);
  expect(api.chatLoads()).toBe(initialChatLoads);
  expect((await propr.locator('../..').boundingBox())!.height).toBe(originalHeight);

  await sdk.click();
  const sdkSettings = page.getByRole('region', { name: 'Settings for integry/integration-sdk', exact: true });
  await expect(sdkSettings.getByRole('textbox', { name: 'Visual preview instructions for integry/integration-sdk', exact: true })).toHaveCount(0);
  await sdkSettings.getByText('Visual previews', { exact: true }).click();
  await expect(sdkSettings.getByRole('textbox', { name: 'Visual preview instructions for integry/integration-sdk', exact: true })).toHaveValue('');
  await propr.click();
  await expect(settings.getByRole('textbox', { name: 'Visual preview instructions for integry/propr', exact: true })).toHaveValue('Capture separate desktop and mobile views.');
  await page.getByRole('button', { name: 'Chat', exact: true }).click();
  await expect(settings).toHaveCount(0);
  await expect(page.getByRole('checkbox', { name: /Automatic CI follow-up/ })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Reindex repository', exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await expect(settings.getByRole('textbox', { name: 'Visual preview instructions for integry/propr', exact: true })).toHaveValue('Capture separate desktop and mobile views.');
  await page.mouse.move(1400, 850);
  await capturePreview(page, 'repositories-desktop');

  // A narrow split view needs the same compact tabs as a phone even though the viewport is desktop.
  await page.setViewportSize({ width: 1024, height: 768 });
  const tabs = page.getByRole('button', { name: 'Settings', exact: true }).locator('../..');
  expect(await tabs.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
  await expect(page.getByRole('button', { name: 'Settings', exact: true })).toBeInViewport({ ratio: 1 });
});

test('repository controls and branch metadata fit together on a narrow phone', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 800 });
  const branch = 'release/' + 'very-long-branch-name'.repeat(6);
  await stubRepositoryApis(page, true, [
    { id: 'release', name: 'integry/propr', baseBranch: branch, enabled: true },
    { id: 'sdk', name: 'integry/sdk', enabled: false },
  ]);
  await page.route('**/api/user/repo-preferences', route => route.fulfill({
    json: { preferences: { 'integry/sdk': { hidden: true } } },
  }));
  await page.goto('/repositories');
  const showHidden = page.getByRole('checkbox', { name: 'Show hidden (1)' });
  await expect(showHidden).toBeInViewport({ ratio: 1 });
  await expect(page.getByRole('button', { name: '+ Add Repository' })).toBeInViewport({ ratio: 1 });
  await expect(page.getByTitle(branch)).toBeInViewport({ ratio: 1 });
  await expect(page.getByRole('button', { name: 'Select integry/sdk' })).toHaveCount(0);
  await showHidden.check();
  await expect(page.getByRole('button', { name: 'Select integry/sdk' })).toBeVisible();
  await expect(page.getByText('Disabled', { exact: true })).toBeVisible();
  await expect(page.getByRole('link', { name: 'View integry/sdk on GitHub' })).toBeInViewport({ ratio: 1 });
  expect(await page.getByRole('main').evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
});

for (const width of [320, 390]) {
  test(`keeps repository settings usable at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 });
    const api = await stubRepositoryApis(page);
    await page.goto('/repositories');
    await expect(page.getByRole('button', { name: 'Select integry/propr', exact: true }).locator('..').getByTestId('repository-icon-image')).toBeVisible();
    if (width === 390) await capturePreview(page, 'repository-icons-mobile');
    await page.getByRole('button', { name: 'Select integry/propr', exact: true }).click();
    const settings = page.getByRole('region', { name: 'Settings for integry/propr', exact: true });
    await expect(settings.getByRole('textbox', { name: 'Visual preview instructions for integry/propr', exact: true })).toBeVisible();
    for (const name of ['Chat', 'Improve', 'Browse', 'To-Dos', 'Media', 'Settings']) {
      const tab = page.getByRole('button', { name, exact: true });
      await expect(tab).toBeInViewport({ ratio: 1 });
      const bounds = (await tab.boundingBox())!;
      expect(bounds.x).toBeGreaterThanOrEqual(0);
      expect(bounds.x + bounds.width).toBeLessThanOrEqual(width);
      expect(bounds.height).toBeGreaterThanOrEqual(40);
      // The full label must fit inside the tab's padding, not merely its border box.
      expect(await tab.evaluate(button => {
        const style = getComputedStyle(button);
        const contentWidth = button.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
        return button.querySelector('span')!.getBoundingClientRect().width <= contentWidth;
      })).toBe(true);
    }
    const tabStrip = page.getByRole('button', { name: 'Settings', exact: true }).locator('../..');
    expect(await tabStrip.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
    await capturePreview(page, `repository-tabs-${width}`, { x: 0, y: 0, width, height: 260 });
    await settings.getByRole('textbox', { name: 'Visual preview instructions for integry/propr', exact: true }).fill('Capture the mobile navigation.');
    await settings.getByText('Auto CI follow-up', { exact: true }).click();
    await expect.poll(() => api.writes.at(-1)?.[0].autoFollowupOnFailedCi).toBe(true);
    await expect(page.getByText('Saved', { exact: true }).filter({ visible: true })).toBeVisible();
    await settings.getByText('Assign the pull request when ProPR finishes', { exact: true }).click();
    const assignee = settings.getByRole('textbox', { name: 'Default assignee for integry/propr', exact: true });
    await assignee.fill('octocat');
    await assignee.blur();
    await expect.poll(() => api.writes.at(-1)?.[0].autoAssignDefaultAssignee).toBe('octocat');
    for (const control of [assignee, settings.getByRole('checkbox', { name: 'Request a review from the assignee for integry/propr', exact: true }).locator('..')]) {
      const bounds = (await control.boundingBox())!;
      expect(bounds.x + bounds.width).toBeLessThanOrEqual(width);
    }
    expect(await settings.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
    if (width === 320) {
      await settings.getByText('Assign the pull request when ProPR finishes', { exact: true }).evaluate(element => element.scrollIntoView({ block: 'start' }));
      await capturePreview(page, 'repository-auto-assign-320');
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
    const box = (await settings.getByRole('textbox', { name: 'Visual preview instructions for integry/propr', exact: true }).boundingBox())!;
    expect(box.x + box.width).toBeLessThanOrEqual(width);
    if (width === 390) await capturePreview(page, 'repositories-mobile');
    await settings.getByRole('button', { name: 'Reindex repository', exact: true }).scrollIntoViewIfNeeded();
    await expect(settings.getByRole('button', { name: 'Reindex repository', exact: true })).toBeInViewport();
    await settings.getByRole('button', { name: 'Remove repository from ProPR', exact: true }).scrollIntoViewIfNeeded();
    await expect(settings.getByRole('button', { name: 'Remove repository from ProPR', exact: true })).toBeInViewport();
    if (width === 390) await capturePreview(page, 'repositories-mobile-indexing');
    await page.getByRole('button', { name: 'Back to repositories' }).click();
    await expect(page.getByRole('button', { name: 'Select integry/propr', exact: true })).toBeVisible();
  });
}

test('enables visual previews while adding a repository', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const api = await stubRepositoryApis(page);
  await page.goto('/repositories');
  await page.getByRole('button', { name: '+ Add Repository' }).first().click();
  const dialog = page.getByRole('dialog', { name: 'Add Repository' });
  await dialog.getByLabel('Repository *').fill('integry/new-app');
  await expect(dialog.getByRole('checkbox', { name: /Notifications/ })).toHaveCount(0);
  await dialog.getByRole('checkbox', { name: /Automatic CI follow-up/ }).check();
  await dialog.getByRole('checkbox', { name: /Visual previews/ }).check();
  await dialog.getByRole('button', { name: 'Videos' }).click();
  await dialog.getByLabel('Preview instructions (optional)').fill('Capture desktop and mobile views.');
  if (process.env.PROPR_CAPTURE_PREVIEWS) {
    await mkdir('../.propr/previews', { recursive: true });
    await dialog.screenshot({ animations: 'disabled', path: '../.propr/previews/add-repository-visual-previews.png' });
  }

  await dialog.getByRole('button', { name: 'Add Repository', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect.poll(() => api.writes.at(-1)?.at(-1)).toMatchObject({
    name: 'integry/new-app',
    autoFollowupOnFailedCi: true,
    notificationsEnabled: true,
    visualPreview: { enabled: true, types: ['image', 'video'], instructions: 'Capture desktop and mobile views.' },
  });
});

test('keeps repository and indexing changes unavailable to read-only users', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const api = await stubRepositoryApis(page, false);
  await page.goto('/repositories');
  await page.getByRole('button', { name: 'Select integry/propr', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Chat', exact: true })).toBeVisible();
  await expect(page.getByRole('region', { name: /Settings for/ })).toBeVisible();
  await expect(page.getByRole('checkbox', { name: 'Monitor integry/propr', exact: true })).toBeDisabled();
  await expect(page.getByRole('checkbox', { name: 'Star repository', exact: true })).toBeDisabled();
  await expect(page.getByRole('checkbox', { name: 'Hide repository', exact: true })).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Reindex repository', exact: true })).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Remove repository from ProPR', exact: true })).toBeDisabled();
  await expect(page.getByRole('checkbox', { name: /Automatic CI follow-up|Visual previews|Assign pull requests|Request a review/ })).toHaveCount(0);
  await expect(page.getByRole('textbox', { name: /Default assignee/ })).toHaveCount(0);
  const notifications = page.getByRole('checkbox', { name: 'Notifications for integry/propr', exact: true });
  await expect(notifications).toBeDisabled();
  // Playwright treats a disabled control's label as disabled; force the click to prove it is inert.
  await page.locator('label', { has: notifications }).click({ force: true });
  await expect(notifications).toBeChecked();
  expect(api.writes).toHaveLength(0);
});


test('reindexes and stops indexing the selected repository branch from Settings', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const api = await stubRepositoryApis(page);
  await page.goto('/repositories');
  await page.getByRole('button', { name: 'Select integry/integration-sdk', exact: true }).click();
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  const settings = page.getByRole('region', { name: 'Settings for integry/integration-sdk', exact: true });
  await expect(settings.getByText('main', { exact: true })).toBeVisible();
  await settings.getByRole('button', { name: 'Reindex repository', exact: true }).click();
  await expect.poll(() => api.indexingWrites[0]).toEqual({
    path: '/api/config/repos/trigger-indexing',
    body: { repository: 'integry/integration-sdk', baseBranch: 'main', fullReindex: true },
  });
  await expect(settings.getByRole('button', { name: 'Reindex repository', exact: true })).toBeDisabled();
  page.once('dialog', dialog => dialog.accept());
  await settings.getByRole('button', { name: 'Stop indexing', exact: true }).click();
  await expect.poll(() => api.indexingWrites[1]).toEqual({
    path: '/api/config/repos/stop-indexing',
    body: { repository: 'integry/integration-sdk', branch: 'main' },
  });
  await page.getByRole('button', { name: 'Select integry/propr', exact: true }).click();
  const proprSettings = page.getByRole('region', { name: 'Settings for integry/propr', exact: true });
  await expect(proprSettings.getByRole('button', { name: 'Reindex repository', exact: true })).toBeEnabled();
  await expect(proprSettings.getByRole('button', { name: 'Stop indexing', exact: true })).toHaveCount(0);
});

test('saves monitoring and confirms removal from Settings', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const api = await stubRepositoryApis(page);
  await page.goto('/repositories');
  await page.getByRole('button', { name: 'Select integry/propr', exact: true }).click();
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  const settings = page.getByRole('region', { name: 'Settings for integry/propr', exact: true });
  await settings.getByText('Monitor repository', { exact: true }).click();
  await expect(settings.getByRole('checkbox', { name: 'Monitor integry/propr', exact: true })).not.toBeChecked();
  await expect.poll(() => api.writes.at(-1)?.[0].enabled).toBe(false);
  expect(api.writes.at(-1)?.[1].enabled).toBe(true);
  await expect(settings.getByRole('button', { name: 'Remove repository from ProPR', exact: true })).toHaveAccessibleDescription('This only stops tracking the repository in ProPR. It will not affect the repository on GitHub.');
  await settings.getByRole('button', { name: 'Remove repository from ProPR', exact: true }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(settings).toBeVisible();
  await settings.getByRole('button', { name: 'Remove repository from ProPR', exact: true }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Remove', exact: true }).click();
  await expect.poll(() => api.writes.at(-1)?.map(repo => repo.name)).toEqual(['integry/integration-sdk', 'integry/documentation']);
  await expect(page.getByRole('button', { name: 'Select integry/propr', exact: true })).toHaveCount(0);
  await expect(page.getByRole('region', { name: /Settings for/ })).toHaveCount(0);
});

test('offers other indexed repositories as Improve references and sends the chosen one', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const api = await stubRepositoryApis(page);
  await page.goto('/repositories');
  await page.getByRole('button', { name: 'Select integry/propr', exact: true }).click();
  await page.getByRole('button', { name: 'Improve', exact: true }).click();
  await expect(page.getByText('Reference Repository (Optional)', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Select repository', exact: true }).click();
  await expect(page.getByRole('button', { name: 'integry/integration-sdk', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'integry/documentation', exact: true })).toBeVisible();
  // The current repository is never offered as its own reference.
  await expect(page.getByRole('button', { name: 'integry/propr', exact: true })).toHaveCount(0);
  await capturePreview(page, 'improve-reference-repository-options');

  await page.getByRole('button', { name: 'integry/integration-sdk', exact: true }).click();
  await page.getByRole('button', { name: /Security/ }).click();
  await capturePreview(page, 'improve-reference-repository-selected');
  await page.getByRole('button', { name: /Generate Suggestions/ }).click();
  await expect(page.getByText('Adopt shared retry helper', { exact: true })).toBeVisible();
  expect(api.improvementRequests).toEqual([expect.objectContaining({
    repository: 'integry/propr', categories: ['security'], referenceRepoId: 'integry/integration-sdk',
  })]);
});
