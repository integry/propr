import { expect, test } from '@playwright/test';
import { installSettingsFixture } from './settings-layout.fixture';

for (const width of [320, 1440]) {
  test(`finds the PR label and opens the actual setting at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    const writes: { path: string; body: unknown }[] = [];
    page.on('request', request => {
      const path = new URL(request.url()).pathname;
      if (path.startsWith('/api/config/') && request.method() !== 'GET') writes.push({ path, body: request.postDataJSON() });
    });
    await installSettingsFixture(page);
    await page.goto('/settings');
    const search = page.getByRole('searchbox', { name: 'Search settings' });
    // The fixture can manage settings but not the runtime. A hidden Fly token dialog is not a match.
    await search.fill('deploy token');
    await expect(page.getByRole('region', { name: 'Search results' })).not.toContainText('About & updates');
    await search.fill('label');
    const results = page.getByRole('region', { name: 'Search results' });
    await expect(results.getByRole('button', { name: /Workflow & PR rules › PR label$/ })).toBeVisible();
    await expect(results.getByRole('button', { name: /Primary processing labels/ })).toBeVisible();
    await expect(page.getByText('Default implementation agent', { exact: true })).toBeHidden();
    await expect(results).not.toContainText('AI models & reasoning');
    await expect(page.locator('body')).toHaveJSProperty('scrollWidth', width);
    await search.fill('Pull request label');
    const match = results.getByRole('button', { name: /Workflow & PR rules › PR label$/ });
    await expect(results.getByRole('button').first()).toHaveAccessibleName(/Workflow & PR rules › PR label$/);
    await match.focus();
    await page.keyboard.press('Enter');
    const field = page.locator('#pr_label');
    await expect(page.getByRole('region', { name: 'PR label', exact: true })).toBeFocused();
    await expect(field).toHaveValue('propr');
    await expect(page).toHaveURL(/tab=workflow/);
    await expect(field).toBeInViewport();
    // Reading the hit then leaving used to POST the label from the input's onBlur.
    await page.getByRole('heading', { name: 'PR label', exact: true }).click();
    if (width === 320) await page.getByRole('button', { name: 'Back to Settings' }).click();
    await search.fill('Worker concurrency');
    await results.getByRole('button', { name: /Worker concurrency$/ }).click();
    const group = page.getByRole('group', { name: 'Setting: Worker concurrency' });
    await expect(group).toBeFocused();
    await page.getByRole('heading', { name: 'Processing', exact: true }).click();
    expect(writes).toEqual([]);

    // A user who chooses to edit still reaches the real control with Tab and saves normally.
    await group.focus();
    await page.keyboard.press('Tab');
    const concurrency = page.getByRole('spinbutton', { name: 'Worker concurrency' });
    await expect(concurrency).toBeFocused();
    await concurrency.fill('3');
    const saved = page.waitForResponse(response => response.url().endsWith('/api/config/settings') && response.request().method() === 'POST');
    await page.keyboard.press('Tab');
    await saved;
    expect(writes).toEqual([{ path: '/api/config/settings', body: expect.objectContaining({ settings: expect.objectContaining({ worker_concurrency: 3 }) }) }]);

  });
}
