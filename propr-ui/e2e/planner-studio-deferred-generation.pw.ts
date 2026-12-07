import { expect, test, type Page } from '@playwright/test';
import { capture, fixture } from './planner-studio.fixture';

// A draft plan (a brief, no items yet) that waits for another plan: it can be generated when that plan lands.
const now = Date.now();
const ago = (hours: number) => new Date(now - hours * 3_600_000).toISOString();
const repository = 'integry/propr';
const draftId = 'plan-generated-when-landed';
const sdkPlan = { planId: 'plan-billing-sdk', name: 'Billing SDK', repository: 'integry/propr-sdk', landedAt: null };

async function deferredDraft(page: Page, viewport: { width: number; height: number }) {
  const saves: Array<Record<string, unknown>> = [];
  const draft: Record<string, unknown> = {
    draft_id: draftId, repository, name: 'Billing dashboard', status: 'draft', attachments: [], chat_history: [], plan_json: [],
    initial_prompt: 'Build the billing dashboard on top of the Billing SDK once it has landed: a usage chart and an invoice list.',
    context_config: { baseBranch: 'main' }, created_at: ago(3), updated_at: ago(1),
    dependsOnPlans: [sdkPlan], waitingStart: null, onPrerequisitesLanded: 'none', executionSettings: null, deferredGeneration: null,
  };
  await fixture(page);
  await page.setViewportSize(viewport);
  await page.route(`**/api/planner/drafts/${draftId}**`, route => {
    const suffix = new URL(route.request().url()).pathname.replace(`/api/planner/drafts/${draftId}`, '');
    if (suffix === '' && route.request().method() === 'PUT') {
      const body = route.request().postDataJSON() as Record<string, unknown>;
      saves.push(body);
      Object.assign(draft, body);
      return route.fulfill({ json: draft });
    }
    if (suffix === '') return route.fulfill({ json: draft });
    if (suffix === '/repository-info') return route.fulfill({ json: { defaultBranch: 'main', branches: ['main'] } });
    return route.fallback();
  });
  await page.route(`**/api/github/repos/${repository}/branches`, route => route.fulfill({ json: { defaultBranch: 'main', branches: ['main'] } }));
  await page.route('**/api/planner/preview', route => route.fulfill({ json: {
    success: true, stats: { totalTokens: 0, costEstimate: 0, contextLength: 0, fileCount: 0 }, smartSelection: [], warnings: [],
  } }));
  return saves;
}

for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
  test(`a draft plan offers to generate and start when its prerequisite lands at ${viewport.width}px`, async ({ page }) => {
    const saves = await deferredDraft(page, viewport);
    await page.goto(`/studio/${draftId}`);
    const choice = page.getByRole('radiogroup', { name: 'When the prerequisites land' });
    await expect(choice).toBeVisible();
    await expect(page.getByTestId('plan-prerequisite')).toContainText('Billing SDK');
    await choice.getByText('Generate and start').click();
    await page.getByLabel('Start with model').selectOption({ label: 'Claude Opus 5.5' });
    await page.getByTestId('plan-deferred-generation').scrollIntoViewIfNeeded();
    await capture(page, `plan-deferred-generation-${viewport.width}`);
    await page.getByRole('button', { name: 'Save' }).click();
    await expect.poll(() => saves.at(-1)).toEqual({ onPrerequisitesLanded: 'generate_and_start',
      executionSettings: { models: [{ agent_alias: 'claude', model_name: 'claude-opus-5-5' }], useEpic: true, autoMerge: false } });
    await expect(page.getByRole('button', { name: 'Update' })).toBeVisible();
  });
}
