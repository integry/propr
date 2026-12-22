import { expect, test, type Page } from '@playwright/test';
import { ago, capture, detailsEvents, fixRun, fixture, historicalEvents, historicalRun, selectedRun } from './task-list-desktop.fixture';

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
    const summaryEntry = page.getByTestId('task-summary');
    const button = summaryEntry.getByRole('button', { name: 'Copy Markdown' });
    await expect(button).toHaveCount(1);
    await expect(log.getByTestId('copy-summary-markdown')).toHaveCount(0);
    await expect(summaryEntry).toContainText('Review findings');
    await expect(summaryEntry.getByRole('button', { name: 'Copy Markdown' })).toBeVisible();

    // The control sits below the text, never over it, and is a comfortable touch target on a phone.
    const [buttonBox, textBox] = await Promise.all([button.boundingBox(), summaryEntry.locator('ol').boundingBox()]);
    expect(buttonBox!.y).toBeGreaterThanOrEqual(textBox!.y + textBox!.height);
    expect(buttonBox!.x + buttonBox!.width).toBeLessThanOrEqual(width);

    // Keyboard: focus and press Enter.
    await button.focus();
    await page.keyboard.press('Enter');
    await expect(summaryEntry.getByRole('status')).toHaveText('Summary copied as Markdown');
    await expect(summaryEntry.getByRole('button', { name: 'Copied' })).toBeVisible();
    expect(await copied(page)).toEqual([FINDINGS]);
    await capture(page, `task-summary-copy-markdown-${name}`);

    // A failed write says so.
    await page.evaluate(() => { (window as unknown as { __failCopy: boolean }).__failCopy = true; });
    await summaryEntry.getByRole('button', { name: 'Copy Markdown' }).click();
    await expect(summaryEntry.getByRole('status')).toHaveText(/Could not copy the summary/);
    await expect(summaryEntry.getByRole('button', { name: 'Copy failed' })).toBeVisible();
    await capture(page, `task-summary-copy-markdown-failed-${name}`);
  });
}

// A regular execution's closing message: its "Summary of Changes" is lifted into the overview above the trace.
const CHANGES = [
  '- Restricted withdrawal labels to [intent labels](https://github.com/integry/propr/blob/main/src/jobs/withdrawalLabels.ts)',
  '- Added `isIntentLabel` and its tests',
  '',
  '### Verification',
  '1. `npm test -w propr-ui` passes  ',
  'on both runners',
].join('\n');
const CLOSING = `Pushed the fix to the branch.\n\n## Summary of Changes\n\n${CHANGES}\n`;

async function overviewFixture(page: Page) {
  await summaryFixture(page);
  await page.route(`**/api/task/${fixRun}/live-details`, route => route.fulfill({ json: {
    events: [
      { id: 'fix-thought-1', type: 'thought', timestamp: ago(47.5), content: 'Implement the label guard in the withdrawal handler.' },
      { id: 'fix-summary', type: 'thought', timestamp: ago(46.2), content: CLOSING },
    ],
    todos: [], currentTask: null,
  } }));
  // The running run has already written a summary heading, which is not final until it finishes.
  await page.route(`**/api/task/${selectedRun}/live-details`, route => route.fulfill({ json: {
    events: [...detailsEvents, { id: 'thought-2', type: 'thought', timestamp: ago(0.4), content: '## Summary of Changes\n\n- Draft, still linting' }],
    todos: [], currentTask: null,
  } }));
}

for (const { name, width, height } of [{ name: 'desktop', width: 1440, height: 900 }, { name: 'mobile', width: 390, height: 844 }]) {
  test(`a finished run's Summary of Changes copies as Markdown from the overview on ${name}`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    await overviewFixture(page);

    // The running run's interim summary is shown but cannot be copied.
    await page.goto(`/tasks/${selectedRun}`);
    const overview = page.getByTestId('task-summary');
    await expect(overview).toContainText('Draft, still linting');
    await expect(page.getByRole('button', { name: 'Copy Markdown' })).toHaveCount(0);

    // The finished run: one action, under the overview's summary, for the text the trace's closing message carries.
    await page.goto(`/tasks/${fixRun}`);
    await expect(overview).toContainText('Restricted withdrawal labels');
    await expect(page.locator('#thinking-log-section')).toContainText('Implement the label guard');
    const button = page.getByRole('button', { name: 'Copy Markdown' });
    await expect(button).toHaveCount(1);
    await expect(page.locator('#thinking-log-section').getByRole('button', { name: 'Copy Markdown' })).toHaveCount(0);
    const [buttonBox, textBox] = await Promise.all([button.boundingBox(), overview.locator('ol').boundingBox()]);
    expect(buttonBox!.y).toBeGreaterThanOrEqual(textBox!.y + textBox!.height);
    expect(buttonBox!.x + buttonBox!.width).toBeLessThanOrEqual(width);

    await button.focus();
    await page.keyboard.press('Enter');
    const control = page.getByTestId('copy-summary-markdown').locator('..');
    await expect(control.getByRole('status')).toHaveText('Summary copied as Markdown');
    await expect(control.getByRole('button', { name: 'Copied' })).toBeVisible();
    expect(await copied(page)).toEqual([CHANGES]);
    await capture(page, `task-overview-copy-markdown-${name}`);
  });
}
