import { expect, test } from '@playwright/test';
import { expectNoSideScroll, expectTappable, stubLlmLogs, touchContext } from './touch-hit-areas.fixture';

test('LLM log filters remain visible and usable on a 360px phone', async ({ browser }) => {
  const { context, page } = await touchContext(browser);
  try {
    await page.setViewportSize({ width: 360, height: 780 });
    await stubLlmLogs(page);
    await page.goto('/llm-logs');
    const filters = page.getByRole('group', { name: 'LLM log filters' });
    await expect(filters.getByRole('combobox')).toHaveCount(4);
    await expectTappable(filters.getByRole('combobox'), 'LLM log filters', 4);
    await expectNoSideScroll(page);
    await filters.getByRole('combobox', { name: 'Execution type' }).selectOption('pr_review');
    await expect(page).toHaveURL(/type=pr_review/);
    await expect(filters.getByRole('combobox', { name: 'Execution type' })).toHaveValue('pr_review');
  } finally {
    await context.close();
  }
});
