import { expect, test, type Page } from '@playwright/test';
import { capture, fixture } from './planner-studio.fixture';

// A published plan that waits for two prerequisite plans, one of them in another repository.
const now = Date.now();
const ago = (hours: number) => new Date(now - hours * 3_600_000).toISOString();
const repository = 'integry/propr';
const draftId = 'plan-waits-for-prerequisites';
const planName = 'Billing dashboard';
const subjects = ['Usage aggregation endpoint', 'Billing dashboard page'];
const plan = subjects.map((title, index) => ({ id: `billing-${index}`, title, issue_number: 4601 + index, body: `${title}.`, implementation: 'Details.' }));
const issues = subjects.map((_, index) => ({
  id: index + 1, draft_id: draftId, repository, issue_number: 4601 + index, status: 'pending',
  pr_number: null, followup_count: 0, review_scores: [], agent_alias: 'claude', model_name: 'claude-opus-5-5', task_id: null,
  depends_on_issues: [], created_at: ago(3), updated_at: ago(1),
}));
const schemaPlan = { planId: 'plan-usage-schema', name: 'Usage schema', repository, landedAt: ago(2) };
const sdkPlan = { planId: 'plan-billing-sdk', name: 'Billing SDK', repository: 'integry/propr-sdk', landedAt: null };

async function waitingPlan(page: Page, viewport: { width: number; height: number }) {
  const cancelRequests: string[] = [];
  let waitingStart: Record<string, unknown> | null = {
    waiting: true, source: 'mcp', requestedAt: ago(1), requestedBy: 'octocat', waitingFor: [sdkPlan], issues: [4601, 4602],
  };
  await fixture(page);
  await page.setViewportSize(viewport);
  await page.route(`**/api/planner/drafts/${draftId}**`, route => {
    const suffix = new URL(route.request().url()).pathname.replace(`/api/planner/drafts/${draftId}`, '');
    if (suffix === '') return route.fulfill({ json: {
      draft_id: draftId, repository, name: planName, initial_prompt: planName, status: 'executed', plan_json: plan,
      context_config: { baseBranch: 'main', useEpic: true }, created_at: ago(3), updated_at: ago(1), paused: false,
      dependsOnPlans: [schemaPlan, sdkPlan], waitingStart,
    } });
    if (suffix === '/issues') return route.fulfill({ json: issues });
    if (suffix === '/execution-queue') return route.fulfill({ json: { queue: null } });
    if (suffix === '/pending-start' && route.request().method() === 'DELETE') {
      cancelRequests.push(suffix);
      waitingStart = null;
      return route.fulfill({ json: { cancelled: true, waitingStart: null } });
    }
    return route.fallback();
  });
  return cancelRequests;
}

for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
  test(`a waiting plan shows its prerequisites and what it waits for at ${viewport.width}px`, async ({ page }) => {
    const cancelRequests = await waitingPlan(page, viewport);
    await page.goto(`/studio/${draftId}`);
    const prerequisites = page.getByTestId('plan-prerequisite');
    await expect(prerequisites).toHaveCount(2);
    await expect(prerequisites.nth(0)).toContainText('Usage schema');
    await expect(prerequisites.nth(0)).toContainText('Landed');
    await expect(prerequisites.nth(1)).toContainText('integry/propr-sdk');
    await expect(prerequisites.nth(1)).toContainText('Not landed');
    const notice = page.getByTestId('plan-waiting-start');
    await expect(notice).toContainText('Waiting for: Billing SDK (integry/propr-sdk)');
    await capture(page, `plan-prerequisites-waiting-${viewport.width}`);
    await notice.getByRole('button', { name: 'Cancel start' }).click();
    await expect.poll(() => cancelRequests).toEqual(['/pending-start']);
    await expect(page.getByTestId('plan-waiting-start')).toHaveCount(0);
  });
}
