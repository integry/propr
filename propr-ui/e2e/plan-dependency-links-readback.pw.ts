import { expect, test, type Page } from '@playwright/test';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { capture, fixture } from './planner-studio.fixture';
import { installSettingsFixture } from './settings-layout.fixture';

/**
 * Graph epics read their GitHub "blocked by" links back: Settings turns it on or off, and the
 * Planner explains an issue held by an open issue outside the plan.
 */

test('the dependency link read-back setting is on by default and saves off', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 1100 });
  await installSettingsFixture(page);
  await page.goto('/settings?tab=workflow');
  const processing = page.getByRole('region', { name: 'Processing', exact: true });
  const toggle = processing.getByLabel('Read dependency links back from GitHub');
  await expect(toggle).toBeChecked();
  if (process.env.PROPR_CAPTURE_PREVIEWS) {
    await mkdir(path.resolve('../.propr/previews'), { recursive: true });
    await processing.screenshot({ animations: 'disabled', path: path.resolve('../.propr/previews/settings-dependency-links-readback.png') });
  }
  const saved = page.waitForResponse(response => new URL(response.url()).pathname === '/api/config/settings'
    && response.request().method() === 'POST' && response.request().postDataJSON().settings.plan_dependency_links_readback === false);
  await toggle.click();
  await toggle.blur();
  expect((await saved).ok()).toBe(true);
});

const draftId = 'plan-links';
const repository = 'integry/propr';
const now = new Date().toISOString();
const numbers = [4101, 4102, 4103];
const subjects = ['Schema for plugin manifests', 'Manifest validation in the CLI', 'Publish the plugin registry'];
const reason = 'Waiting on integry/registry#88 outside this plan (a GitHub "blocked by" link); it starts once that issue is closed.';

async function planWithExternalBlocker(page: Page) {
  await fixture(page);
  const plan = subjects.map((title, index) => ({ id: `item-${index}`, title, issue_number: numbers[index], body: 'Body.', implementation: 'Details.' }));
  const issues = numbers.map((number, index) => ({ id: index + 1, draft_id: draftId, repository, issue_number: number,
    status: index === 0 ? 'processing' : 'pending', pr_number: null, followup_count: 0, review_scores: [], agent_alias: 'claude',
    model_name: 'claude-opus-5-5', task_id: null, depends_on_issues: index === 1 ? [4101] : [], created_at: now, updated_at: now }));
  const queue = { executionId: 'exec-links', issues: numbers, cursor: 0, head: null, status: 'active', blockedReason: null,
    executionMode: 'graph', maxParallel: null, advanceOn: 'merged', issueStates: [
      { issue: 4101, state: 'dispatched', schedule: 'in_flight', blockedKind: null, blockedReason: null, dependsOn: [], waitingOn: [] },
      { issue: 4102, state: 'pending', schedule: 'waiting', blockedKind: null, blockedReason: null, dependsOn: [4101], waitingOn: [4101] },
      { issue: 4103, state: 'pending', schedule: 'waiting', blockedKind: null, blockedReason: reason, dependsOn: [], waitingOn: [],
        waitingOnExternal: [{ repository: 'integry/registry', number: 88 }] },
    ] };
  const draft = { draft_id: draftId, repository, name: 'Plugin registry', initial_prompt: 'Plugin registry', status: 'pr_created', plan_json: plan,
    context_config: { baseBranch: 'main', useEpic: true, epicExecution: 'graph' }, created_at: now, updated_at: now };
  await page.route(`**/api/planner/drafts/${draftId}**`, route => {
    const suffix = new URL(route.request().url()).pathname.replace(`/api/planner/drafts/${draftId}`, '');
    if (suffix === '') return route.fulfill({ json: draft });
    if (suffix === '/issues') return route.fulfill({ json: issues });
    if (suffix === '/execution-queue') return route.fulfill({ json: { queue } });
    return route.fallback();
  });
}

test('the Planner explains an issue held by an open issue outside the plan', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await planWithExternalBlocker(page);
  await page.goto(`/studio/${draftId}`);
  const notice = page.getByTestId('plan-queue-waiting-external');
  await expect(notice).toHaveText(new RegExp(reason.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  await notice.scrollIntoViewIfNeeded();
  await capture(page, 'planner-external-blocker');
});
