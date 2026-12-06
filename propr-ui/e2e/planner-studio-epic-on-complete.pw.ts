import { expect, test, type Page } from '@playwright/test';
import { capture, fixture } from './planner-studio.fixture';

// A three-issue epic that has not started: the execution options offer the epic completion policy.
const now = Date.now();
const ago = (hours: number) => new Date(now - hours * 3_600_000).toISOString();
const repository = 'integry/propr';
const draftId = 'plan-epic-on-complete';
const planName = 'Epic finalization policy';
const subjects = ['Finalization policy setting', 'Mark the epic PR ready', 'Policy control in Planner Studio'];
const plan = subjects.map((title, index) => ({ id: `policy-${index}`, title, issue_number: 4501 + index, body: `${title}.`, implementation: 'Details.' }));
const issues = subjects.map((_, index) => ({
  id: index + 1, draft_id: draftId, repository, issue_number: 4501 + index, status: 'pending',
  pr_number: null, followup_count: 0, review_scores: [], agent_alias: 'claude', model_name: 'claude-opus-5-5', task_id: null,
  depends_on_issues: [], created_at: ago(3), updated_at: ago(1),
}));

async function epicPlan(page: Page, viewport: { width: number; height: number }, contextConfig: Record<string, unknown>) {
  const settingsRequests: Array<Record<string, unknown>> = [];
  const draft = {
    draft_id: draftId, repository, name: planName, initial_prompt: planName, status: 'pr_created', plan_json: plan,
    context_config: { baseBranch: 'main', ...contextConfig }, created_at: ago(3), updated_at: ago(1), paused: false,
  };
  await fixture(page);
  await page.setViewportSize(viewport);
  await page.route(`**/api/planner/drafts/${draftId}**`, route => {
    const suffix = new URL(route.request().url()).pathname.replace(`/api/planner/drafts/${draftId}`, '');
    if (suffix === '') return route.fulfill({ json: draft });
    if (suffix === '/issues') return route.fulfill({ json: issues });
    if (suffix === '/execution-queue') return route.fulfill({ json: { queue: null } });
    if (suffix === '/execution-settings' && route.request().method() === 'PATCH') {
      const update = route.request().postDataJSON() as Record<string, unknown>;
      settingsRequests.push(update);
      return route.fulfill({ json: { success: true, useEpic: true, autoMerge: false, epicOnComplete: 'none', runUltrafix: false,
        ultrafixGoal: null, ultrafixMaxCycles: null, maxPlanCostUsd: null, ...draft.context_config, ...update } });
    }
    return route.fallback();
  });
  return settingsRequests;
}

for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
  test(`an epic plan offers the completion policy in its execution options at ${viewport.width}px`, async ({ page }) => {
    const settingsRequests = await epicPlan(page, viewport, { useEpic: true, epicOnComplete: 'review' });
    await page.goto(`/studio/${draftId}`);
    await page.getByTestId('execution-config-button').click();
    const policy = page.getByRole('combobox', { name: 'When the epic completes' });
    await expect(policy).toHaveValue('review');
    await expect(page.getByTestId('epic-on-complete-control')).toContainText('marked ready for review');
    await capture(page, `plan-epic-on-complete-${viewport.width}`);
    await policy.selectOption('none');
    await expect.poll(() => settingsRequests).toEqual([{ epicOnComplete: 'none' }]);
    await expect(policy).toHaveValue('none');
  });
}

for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
  test(`the merge policy says ProPR merges the epic PR once Ultrafix reaches its goal at ${viewport.width}px`, async ({ page }) => {
    await epicPlan(page, viewport, { useEpic: true, epicOnComplete: 'merge' });
    await page.goto(`/studio/${draftId}`);
    await page.getByTestId('execution-config-button').click();
    const policy = page.getByRole('combobox', { name: 'When the epic completes' });
    await expect(policy).toHaveValue('merge');
    await expect(policy.locator('option:checked')).toHaveText('Merge when Ultrafix passes');
    await expect(page.getByTestId('epic-on-complete-control')).toContainText('ProPR merges it once its checks pass');
    await capture(page, `plan-epic-on-complete-merge-${viewport.width}`);
  });
}

test('a plan that does not run as an epic has no completion policy control', async ({ page }) => {
  await epicPlan(page, { width: 1440, height: 900 }, { useEpic: false });
  await page.goto(`/studio/${draftId}`);
  await page.getByTestId('execution-config-button').click();
  await expect(page.getByText('PR Options')).toBeVisible();
  await expect(page.getByTestId('epic-on-complete-control')).toHaveCount(0);
});
