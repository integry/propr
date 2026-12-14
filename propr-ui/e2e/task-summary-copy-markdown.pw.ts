import { expect, test, type Page } from '@playwright/test';
import { ago, capture, detailsEvents, fixture, historicalEvents, historicalRun, selectedRun } from './task-list-desktop.fixture';

// The closing message of the earlier review run: the Markdown its Review Findings summary renders from.
const FINDINGS = [
  '## Review findings',
  '',
  '1. **F1** — the label check in `src/jobs/withdrawalHandlers.ts` also matches unrelated labels.',
  '2. **F2** — see [the handler](https://github.com/integry/propr/blob/main/src/jobs/withdrawalHandlers.ts#L14).',
  '',
  '- Tests: `npm test` passes',
  'Score: 6/10',
].join('\n');

async function summaryFixture(page: Page) {
  await fixture(page);
  await page.route(`**/api/task/${historicalRun}/live-details`, route => route.fulfill({ json: {
    events: [...historicalEvents, { id: 'review-summary', type: 'thought', timestamp: ago(36.5), content: FINDINGS }],
    todos: [], currentTask: null,
  } }));
  // The newest run is still streaming: its latest message is not a summary yet.
  await page.route(`**/api/task/${selectedRun}/live-details`, route => route.fulfill({ json: {
    events: [...detailsEvents, { id: 'thought-2', type: 'thought', timestamp: ago(0.4), content: 'Lint passes; summarising the fix.' }],
    todos: [], currentTask: null,
  } }));
  // Record what reaches the clipboard, and fail on demand, without depending on OS clipboard access.
  await page.addInitScript(() => {
    const state = window as unknown as { __copied: string[]; __failCopy: boolean };
    state.__copied = [];
    state.__failCopy = false;
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
      writeText: async (text: string) => {
        if (state.__failCopy) throw new DOMException('Write permission denied.', 'NotAllowedError');
        state.__copied.push(text);
      },
    } });
  });
}

const copied = (page: Page) => page.evaluate(() => (window as unknown as { __copied: string[] }).__copied);

for (const { name, width, height } of [{ name: 'desktop', width: 1440, height: 900 }, { name: 'mobile', width: 390, height: 844 }]) {
  test(`the selected run's Review Findings summary copies as Markdown on ${name}`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    await summaryFixture(page);

    // A run that is still streaming offers no copy.
    await page.goto(`/tasks/${selectedRun}`);
    const log = page.locator('#thinking-log-section');
    await expect(log).toContainText('Lint passes; summarising the fix.');
    await expect(page.getByRole('button', { name: 'Copy Markdown' })).toHaveCount(0);

    // The earlier, finished review run: only its summary carries the control.
    await page.goto(`/tasks/${historicalRun}`);
    await expect(page.getByText('REVIEW FINDINGS').first()).toBeVisible();
    const button = log.getByRole('button', { name: 'Copy Markdown' });
    await expect(button).toHaveCount(1);
    const summaryEntry = log.locator('.py-3').filter({ hasText: 'SUMMARY' });
    await expect(summaryEntry).toContainText('Review findings');
    await expect(summaryEntry.getByRole('button', { name: 'Copy Markdown' })).toBeVisible();

    // The control sits below the text, never over it, and is a comfortable touch target on a phone.
    const [buttonBox, textBox] = await Promise.all([button.boundingBox(), summaryEntry.locator('ol').boundingBox()]);
    expect(buttonBox!.y).toBeGreaterThanOrEqual(textBox!.y + textBox!.height);
    expect(buttonBox!.x + buttonBox!.width).toBeLessThanOrEqual(width);

    // Keyboard: focus and press Enter.
    await button.focus();
    await page.keyboard.press('Enter');
    await expect(log.getByRole('status')).toHaveText('Summary copied as Markdown');
    await expect(log.getByRole('button', { name: 'Copied' })).toBeVisible();
    expect(await copied(page)).toEqual([FINDINGS]);
    await capture(page, `task-summary-copy-markdown-${name}`);

    // A failed write says so.
    await page.evaluate(() => { (window as unknown as { __failCopy: boolean }).__failCopy = true; });
    await log.getByRole('button', { name: 'Copy Markdown' }).click();
    await expect(log.getByRole('status')).toHaveText(/Could not copy the summary/);
    await expect(log.getByRole('button', { name: 'Copy failed' })).toBeVisible();
    await capture(page, `task-summary-copy-markdown-failed-${name}`);
  });
}
