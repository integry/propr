import { expect, test, type Page } from '@playwright/test';
import { capture, fixture } from './planner-studio.fixture';

// A three-issue epic mid-run: one merged, one in review after a retry, one running.
const now = Date.now();
const ago = (hours: number) => new Date(now - hours * 3_600_000).toISOString();
const repository = 'integry/propr';
const draftId = 'plan-spend';
const planName = 'Plan spend in Planner Studio';
const subjects = ['Spend reader in core', 'Expose spend in the API, MCP and CLI', 'Spend in the Execution view'];
const plan = subjects.map((title, index) => ({ id: `spend-${index}`, title, issue_number: 4101 + index, body: `${title}.`, implementation: 'Details.' }));
const statuses = ['merged', 'under_review', 'processing'];
const issues = subjects.map((_, index) => ({
  id: index + 1, draft_id: draftId, repository, issue_number: 4101 + index, status: statuses[index],
  pr_number: index < 2 ? 4201 + index : null, followup_count: index === 1 ? 2 : 0, review_scores: index === 1 ? [7, 9] : [],
  agent_alias: 'claude', model_name: 'claude-opus-5-5', task_id: `task-${4101 + index}`,
  depends_on_issues: [], created_at: ago(30), updated_at: ago(1),
}));
const spend = {
  draftId, totalUsd: 14.85, lowerBound: true, pendingTaskCount: 1, taskCount: 7,
  breakdown: { planningUsd: 0.62, implementationUsd: 9.4, pullRequestsUsd: 4.35, computeUsd: 0.48 },
  issues: [
    { issueNumber: 4101, repository, prNumber: 4201, totalUsd: 4.03, implementationUsd: 2.9, pullRequestUsd: 0.95, computeUsd: 0.18, taskCount: 2 },
    { issueNumber: 4102, repository, prNumber: 4202, totalUsd: 7.45, implementationUsd: 4.5, pullRequestUsd: 2.65, computeUsd: 0.3, taskCount: 4 },
    { issueNumber: 4103, repository, prNumber: null, totalUsd: 2, implementationUsd: 2, pullRequestUsd: 0, computeUsd: 0, taskCount: 1 },
  ],
  epicPullRequest: { prNumber: 4200, totalUsd: 0.75, computeUsd: 0, taskCount: 1 },
};
const draft = {
  draft_id: draftId, repository, name: planName, initial_prompt: planName, status: 'pr_created', plan_json: plan,
  context_config: { baseBranch: 'main', useEpic: true, autoMerge: true }, created_at: ago(30), updated_at: ago(1), spend,
};
const listDraft = { ...draft, plan_json: undefined, spend: undefined, issue_summary: { total: 3, pending: 0, processing: 1, in_review: 1, merged: 1, closed: 0 } };

async function spendPlan(page: Page, viewport: { width: number; height: number }) {
  await fixture(page);
  await page.setViewportSize(viewport);
  await page.route(`**/api/planner/drafts/${draftId}**`, route => {
    const suffix = new URL(route.request().url()).pathname.replace(`/api/planner/drafts/${draftId}`, '');
    if (suffix === '') return route.fulfill({ json: draft });
    if (suffix === '/issues') return route.fulfill({ json: issues });
    if (suffix === '/execution-queue') return route.fulfill({ json: { queue: null } });
    return route.fallback();
  });
  await page.route('**/api/planner/drafts?**', route => route.fulfill({ json: { drafts: [listDraft], total: 1, page: 1, limit: 20, hasMore: false } }));
}

for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
  test(`the Execution view shows the plan total and each issue's spend at ${viewport.width}px`, async ({ page }) => {
    await spendPlan(page, viewport);
    await page.goto(`/studio/${draftId}`);
    const rows = page.getByTestId('plan-execution-matrix').getByTestId('plan-execution-row');
    await expect(rows).toHaveCount(2);

    const line = page.getByTestId('plan-spend-line');
    await expect(line).toContainText('Spent so far: at least $14.85');
    await expect(line).toHaveAttribute('title', /Planning \$0\.62 · Implementation \$9\.40 · Pull requests \$4\.35 · Compute \$0\.48 \(list price\)/);
    await expect(line).toHaveAttribute('title', /not the provider's invoice/);
    const row = (number: number) => rows.filter({ has: page.getByRole('link', { name: `#${number}`, exact: true }) });
    await expect(row(4102).getByTestId('plan-issue-spend')).toHaveText('$7.45');
    await expect(row(4103).getByTestId('plan-issue-spend')).toHaveText('$2.00');
    await capture(page, `plan-spend-execution-${viewport.width}`);
  });
}

test('keeps reading a lower-bound spend every minute after a failed read', async ({ page }) => {
  await page.clock.install();
  await spendPlan(page, { width: 1440, height: 900 });
  let reads = 0;
  let response: 'initial' | 'fail' | 'updated' = 'initial';
  const updated = { ...draft, spend: { ...spend, totalUsd: 15.5 } };
  await page.route(`**/api/planner/drafts/${draftId}`, route => {
    reads++;
    if (response === 'fail') return route.fulfill({ status: 500, json: { error: 'unavailable' } });
    return route.fulfill({ json: response === 'updated' ? updated : draft });
  });
  await page.goto(`/studio/${draftId}`);
  const line = page.getByTestId('plan-spend-line');
  await expect(line).toContainText('Spent so far: at least $14.85');

  // The scheduled refresh fails: the last total stays.
  response = 'fail';
  const beforeFailure = reads;
  await page.clock.runFor(60_000);
  await expect.poll(() => reads).toBeGreaterThan(beforeFailure);
  await expect(line).toContainText('Spent so far: at least $14.85');

  // A minute later it is read again.
  response = 'updated';
  const afterFailure = reads;
  await page.clock.runFor(60_000);
  await expect.poll(() => reads).toBeGreaterThan(afterFailure);
  await expect(line).toContainText('Spent so far: at least $15.50');
});

test('keeps the last total and polling when a plan read returns no spend', async ({ page }) => {
  await page.clock.install();
  await spendPlan(page, { width: 1440, height: 900 });
  let reads = 0;
  let response: 'initial' | 'no-spend' | 'updated' = 'initial';
  // The server isolates a failed spend read: the plan read succeeds with `spend: null`.
  const withoutSpend = { ...draft, spend: null };
  const updated = { ...draft, spend: { ...spend, totalUsd: 15.5 } };
  await page.route(`**/api/planner/drafts/${draftId}`, route => {
    reads++;
    if (response === 'no-spend') return route.fulfill({ json: withoutSpend });
    return route.fulfill({ json: response === 'updated' ? updated : draft });
  });
  await page.goto(`/studio/${draftId}`);
  const line = page.getByTestId('plan-spend-line');
  await expect(line).toContainText('Spent so far: at least $14.85');

  response = 'no-spend';
  const beforeUnavailable = reads;
  await page.clock.runFor(60_000);
  await expect.poll(() => reads).toBeGreaterThan(beforeUnavailable);
  await expect(line).toContainText('Spent so far: at least $14.85');

  response = 'updated';
  const afterUnavailable = reads;
  await page.clock.runFor(60_000);
  await expect.poll(() => reads).toBeGreaterThan(afterUnavailable);
  await expect(line).toContainText('Spent so far: at least $15.50');
});

test('reads a settled total again so new work on an existing pull request shows up', async ({ page }) => {
  await page.clock.install();
  await spendPlan(page, { width: 1440, height: 900 });
  let reads = 0;
  const settled = { ...draft, spend: { ...spend, lowerBound: false, pendingTaskCount: 0 } };
  // A review starts on PR #4202: issue statuses and PR numbers stay the same.
  const reviewed = { ...draft, spend: { ...spend, totalUsd: 16.1 } };
  let current = settled;
  await page.route(`**/api/planner/drafts/${draftId}`, route => {
    reads++;
    return route.fulfill({ json: current });
  });
  await page.goto(`/studio/${draftId}`);
  const line = page.getByTestId('plan-spend-line');
  await expect(line).toContainText('Spent so far: $14.85');

  current = reviewed;
  const beforeRefresh = reads;
  await page.clock.runFor(5 * 60_000);
  await expect.poll(() => reads).toBeGreaterThan(beforeRefresh);
  await expect(line).toContainText('Spent so far: at least $16.10');
});
