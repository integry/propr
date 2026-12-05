import { expect, test, type Page } from '@playwright/test';
import { capture, fixture } from './planner-studio.fixture';

// A three-issue epic paused by its spend ceiling: one merged, one in review, one not started.
const now = Date.now();
const ago = (hours: number) => new Date(now - hours * 3_600_000).toISOString();
const repository = 'integry/propr';
const draftId = 'plan-spend-ceiling';
const planName = 'Plan spend ceiling';
const subjects = ['Spend ceiling guard in core', 'Ceiling in the API and MCP', 'Ceiling in the Execution view'];
const plan = subjects.map((title, index) => ({ id: `ceiling-${index}`, title, issue_number: 4301 + index, body: `${title}.`, implementation: 'Details.' }));
const statuses = ['merged', 'under_review', 'pending'];
const issues = subjects.map((_, index) => ({
  id: index + 1, draft_id: draftId, repository, issue_number: 4301 + index, status: statuses[index],
  pr_number: index < 2 ? 4401 + index : null, followup_count: 0, review_scores: [],
  agent_alias: 'claude', model_name: 'claude-opus-5-5', task_id: index < 2 ? `task-${4301 + index}` : null,
  depends_on_issues: [], created_at: ago(30), updated_at: ago(1),
}));
const spend = {
  draftId, totalUsd: 20.4, lowerBound: false, pendingTaskCount: 0, taskCount: 4,
  breakdown: { planningUsd: 0.4, implementationUsd: 14, pullRequestsUsd: 6 },
  issues: [
    { issueNumber: 4301, repository, prNumber: 4401, totalUsd: 9.5, implementationUsd: 7, pullRequestUsd: 2.5, taskCount: 2 },
    { issueNumber: 4302, repository, prNumber: 4402, totalUsd: 10.5, implementationUsd: 7, pullRequestUsd: 3.5, taskCount: 2 },
  ],
  epicPullRequest: { prNumber: 4400, totalUsd: 0, taskCount: 0 },
};
const draft = {
  draft_id: draftId, repository, name: planName, initial_prompt: planName, status: 'pr_created', plan_json: plan,
  context_config: { baseBranch: 'main', useEpic: true, autoMerge: true, maxPlanCostUsd: 20 }, created_at: ago(30), updated_at: ago(1), spend,
  spendCeiling: { ceilingUsd: 20, source: 'plan', spentUsd: 20.4, remainingUsd: 0, reached: true },
  paused: true, paused_at: ago(0.5), pause_reason: 'spend_ceiling', pause_details: { spentUsd: 20.4, ceilingUsd: 20, source: 'plan' },
};
const listDraft = { ...draft, plan_json: undefined, spend: undefined, issue_summary: { total: 3, pending: 1, processing: 0, in_review: 1, merged: 1, closed: 0 } };

async function ceilingPlan(page: Page, viewport: { width: number; height: number }) {
  await fixture(page);
  await page.setViewportSize(viewport);
  await page.route(`**/api/planner/drafts/${draftId}**`, route => {
    const suffix = new URL(route.request().url()).pathname.replace(`/api/planner/drafts/${draftId}`, '');
    if (suffix === '') return route.fulfill({ json: draft });
    if (suffix === '/issues') return route.fulfill({ json: issues });
    if (suffix === '/execution-queue') return route.fulfill({ json: { queue: null } });
    if (suffix === '/resume') return route.fulfill({ status: 409, json: { error: 'This plan has spent $20.40, which reached its spend ceiling of $20.00. Raise or clear the ceiling (maxPlanCostUsd in the plan execution settings) to continue.', code: 'PLAN_SPEND_CEILING_REACHED', pauseReason: 'spend_ceiling', pauseDetails: draft.pause_details } });
    return route.fallback();
  });
  await page.route('**/api/planner/drafts?**', route => route.fulfill({ json: { drafts: [listDraft], total: 1, page: 1, limit: 20, hasMore: false } }));
}

for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
  test(`the Execution view shows a spend-ceiling pause with both amounts at ${viewport.width}px`, async ({ page }) => {
    await ceilingPlan(page, viewport);
    await page.goto(`/studio/${draftId}`);
    const notice = page.getByTestId('plan-spend-ceiling-paused');
    await expect(notice).toContainText('Plan paused: spend ceiling reached.');
    await expect(notice).toContainText('$20.40');
    await expect(notice).toContainText('$20.00');
    await expect(page.getByTestId('plan-spend-line')).toContainText('Spent so far: $20.40 of $20.00 ceiling');
    await expect(page.getByTestId('plan-spend-ceiling-status')).toHaveText('Reached: $20.40 spent of $20.00');
    await expect(page.getByLabel('Spend ceiling (USD)')).toHaveValue('20');
    if (viewport.width >= 768) await expect(page.getByTestId('plan-paused-badge')).toHaveText('Paused: spend ceiling');
    await capture(page, `plan-spend-ceiling-paused-${viewport.width}`);
  });
}

test('resuming while spend is at the ceiling shows the refusal with both amounts', async ({ page }) => {
  await ceilingPlan(page, { width: 1440, height: 900 });
  await page.goto(`/studio/${draftId}`);
  await page.getByRole('button', { name: 'Resume' }).click();
  await expect(page.getByText('This plan has spent $20.40, which reached its spend ceiling of $20.00.', { exact: false })).toBeVisible();
  await expect(page.getByTestId('plan-paused-badge')).toHaveText('Paused: spend ceiling');
  await capture(page, 'plan-spend-ceiling-resume-refused-1440');
});
