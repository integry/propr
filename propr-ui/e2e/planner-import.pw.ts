import { expect, test } from '@playwright/test';
import { capture, fixture } from './planner-studio.fixture';

const id = 'imported-plan';
const source = '# Account exports\n\n1. Add the export command\n2. Document the command (after #1)';
const plan = [
  { id: 'command', title: 'Add the export command', body: '', implementation: '', dependsOn: [] },
  { id: 'docs', title: 'Document the command', body: 'after #1', implementation: '', dependsOn: ['command'] },
];

for (const layout of [
  { name: 'phone', width: 320, height: 720, paste: false },
  { name: 'desktop', width: 1440, height: 900, paste: true },
]) {
  test(`imports a text attachment and opens Review on ${layout.name}`, async ({ page }) => {
    await page.setViewportSize({ width: layout.width, height: layout.height });
    await fixture(page);
    const writes: string[] = [];
    let contextRequests = 0;
    const draft: Record<string, unknown> = {
      draft_id: id, repository: 'integry/propr', initial_prompt: '', name: 'Imported plan',
      status: 'draft', attachments: [], chat_history: [], plan_json: [],
      created_at: '2026-11-29T12:00:00Z', context_config: { mode: 'import', baseBranch: 'main' },
    };
    await page.route('**/api/github/repos/integry/propr/branches', route => route.fulfill({ json: { defaultBranch: 'main', branches: ['main'] } }));
    await page.route('**/api/planner/preview', route => {
      contextRequests++;
      return route.fulfill({ status: 500, json: { error: 'Unexpected context preview' } });
    });
    await page.route('**/api/planner/drafts', route => {
      if (route.request().method() !== 'POST') return route.fallback();
      const request = route.request().postDataJSON();
      expect(request).toEqual({ repository: 'integry/propr', mode: 'import', prompt: layout.paste ? source : '' });
      draft.initial_prompt = request.prompt;
      writes.push('create');
      return route.fulfill({ status: 201, json: draft });
    });
    await page.route(`**/api/planner/drafts/${id}`, route => {
      if (route.request().method() === 'PUT') Object.assign(draft, route.request().postDataJSON());
      return route.fulfill({ json: draft });
    });
    await page.route(`**/api/planner/drafts/${id}/attachments`, route => {
      expect(route.request().postData()).toContain('filename="epic.md"');
      const attachment = { id: 'file-1', originalName: 'epic.md', mimeType: 'text/plain', tokenEstimate: 30, type: 'text' };
      draft.attachments = [attachment];
      writes.push('attach');
      return route.fulfill({ json: attachment });
    });
    await page.route('**/api/planner/generate', async route => {
      expect(route.request().postDataJSON()).toEqual({ draftId: id, baseBranch: 'main' });
      writes.push('generate');
      Object.assign(draft, { status: 'generating', generation_trace: { runId: 'run-1', steps: [{ name: 'import', status: 'in_progress' }] } });
      await route.fulfill({ status: 202, json: { success: true, runId: 'run-1', status: 'generating' } });
    });

    await page.goto('/studio/new');
    await expect(page.getByPlaceholder(/Describe the feature/)).toBeVisible();
    await page.getByText('Import existing plan', { exact: true }).click();
    await expect(page.getByRole('radio', { name: 'Import existing plan' })).toBeChecked();
    const text = page.getByRole('textbox', { name: 'Plan source text' });
    await expect(text).toBeVisible();
    await expect(page.getByTestId('planner-model-selector')).toHaveText('Claude Opus 5.5 (Default)');
    await expect(page.getByTestId('context-scope-estimate')).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Export Context' })).toHaveCount(0);
    const submit = page.getByRole('button', { name: 'Import plan', exact: true });
    await expect(submit).toBeDisabled();
    if (layout.paste) await text.fill(source);
    await page.getByLabel('Attach plan files').setInputFiles({
      name: 'epic.md', mimeType: 'text/markdown', buffer: Buffer.from(layout.paste ? 'Project notes' : source),
    });
    await expect(submit).toBeEnabled();
    await expect(page.getByText('epic.md')).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(layout.width);
    await capture(page, `plan-import-${layout.name}`);

    await submit.click();
    await expect(page).toHaveURL(new RegExp(`/studio/${id}$`));
    await expect(page.getByText('Importing Plan', { exact: true })).toBeVisible();
    await expect(page.getByText('Gathering Context', { exact: true })).toHaveCount(0);
    expect(writes).toEqual(['create', 'attach', 'generate']);

    Object.assign(draft, {
      status: 'review', plan_json: plan, name: 'Account exports',
      generation_trace: { runId: 'run-1', steps: [{ name: 'import', status: 'completed' }] },
    });
    await expect(page.getByText(plan[0].title, { exact: true }).first()).toBeVisible({ timeout: 15_000 });
    await expect(submit).toHaveCount(0);
    expect(contextRequests).toBe(0);
  });
}
