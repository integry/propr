import { expect, test } from '@playwright/test';
import { fixture, fixRun } from './task-list-desktop.fixture';

test('open Task Details updates the single Dot stage before completion and clears it afterward', async ({ page }) => {
  await fixture(page);
  await page.clock.install();
  let label: string | undefined = 'Work picked up';
  await page.route('**/api/task/' + fixRun + '/history', route => route.fulfill({ json: {
    history: [{ state: label ? 'claude_execution' : 'completed', timestamp: '2026-12-19T12:00:00Z' }],
    taskInfo: { title: 'Dot fixture', type: 'issue', number: 42, repoOwner: 'integry', repoName: 'propr',
      modelName: 'dot-gpt-6.3-astra', dotImplementationStatus: label },
  } }));
  await page.goto('/tasks/' + fixRun);
  await expect(page.getByText('Dot: Work picked up', { exact: true })).toBeVisible();
  label = 'Checking the implementation';
  await page.clock.fastForward(31_000);
  await page.clock.runFor(1_000);
  await expect(page.getByText('Dot: Checking the implementation', { exact: true })).toBeVisible();
  await expect(page.getByText('Dot: Work picked up', { exact: true })).toHaveCount(0);
  label = undefined;
  await page.clock.fastForward(31_000);
  await page.clock.runFor(1_000);
  await expect(page.getByText('Dot: Checking the implementation', { exact: true })).toHaveCount(0);
});
