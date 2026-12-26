import { expect, test } from '@playwright/test';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { capture, installSettingsFixture } from './settings-layout.fixture';

/** Settings → Ultrafix: the stall limit and the validation mode save as instance settings. */

test('ultrafix stall limit defaults to 4 and saves 0 to turn the stall stop off', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 1000 });
  await installSettingsFixture(page);
  await page.goto('/settings?tab=ultrafix');
  const section = page.getByRole('region', { name: 'Ultrafix', exact: true });
  const stallLimit = section.getByLabel('Stall limit');
  await expect(stallLimit).toHaveValue('4');
  await expect(section.getByText(/Reviews in a row without a new best score before Ultrafix stops as stalled/)).toBeVisible();
  if (process.env.PROPR_CAPTURE_PREVIEWS) {
    const directory = path.resolve('../.propr/previews');
    await mkdir(directory, { recursive: true });
    await section.screenshot({ animations: 'disabled', path: path.join(directory, 'ultrafix-stall-limit-setting.png') });
  }
  const saved = page.waitForResponse(response => {
    const request = response.request();
    return new URL(response.url()).pathname === '/api/config/settings'
      && request.method() === 'POST'
      && request.postDataJSON().settings.ultrafix_stall_limit === 0;
  });
  await stallLimit.fill('0');
  await stallLimit.blur();
  expect((await saved).ok()).toBe(true);
  await page.reload();
  await expect(section.getByLabel('Stall limit')).toHaveValue('0');
});

test('ultrafix validation defaults to on_stall and saves another mode', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 1100 });
  await installSettingsFixture(page);
  await page.goto('/settings?tab=ultrafix');
  const section = page.getByRole('region', { name: 'Ultrafix', exact: true });
  const validation = section.getByLabel('Validation before fixes');
  await expect(validation).toHaveValue('on_stall');
  await expect(section.getByText(/findings it cannot reproduce, or that fall outside the issue's or plan's scope, are declined, not fixed/)).toBeVisible();
  const saved = page.waitForResponse(response => {
    const request = response.request();
    return new URL(response.url()).pathname === '/api/config/settings'
      && request.method() === 'POST'
      && request.postDataJSON().settings.ultrafix_validation === 'static';
  });
  await validation.focus();
  await validation.selectOption('static');
  await validation.blur();
  expect((await saved).ok()).toBe(true);
  if (process.env.PROPR_CAPTURE_PREVIEWS) {
    const directory = path.resolve('../.propr/previews');
    await mkdir(directory, { recursive: true });
    await section.screenshot({ animations: 'disabled', path: path.join(directory, 'ultrafix-validation-setting.png') });
  }
  await page.reload();
  await expect(section.getByLabel('Validation before fixes')).toHaveValue('static');
});


for (const width of [320, 1280]) {
  test(`review panel warning aligns and links to the read-only jump target at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await installSettingsFixture(page, { pr_review_use_panel: true, ultrafix_review_panel_size: 1 });
    const writes: unknown[] = [];
    page.on('request', request => { if (new URL(request.url()).pathname === '/api/config/settings' && request.method() === 'POST') writes.push(request.postDataJSON()); });
    await page.goto('/settings?tab=models');
    const checkbox = page.getByLabel('Use multi-agent review panel');
    await expect(checkbox).toBeChecked();
    const warning = page.getByText(/Reviewers per cycle is currently set to 1/);
    await warning.scrollIntoViewIfNeeded();
    const label = page.locator('label[for="pr_review_use_panel"]');
    const caption = page.getByText(/Run plain \/review commands with multiple distinct reviewers/);
    expect((await warning.boundingBox())!.x).toBeCloseTo((await label.boundingBox())!.x, 0);
    expect((await warning.boundingBox())!.x).toBeCloseTo((await caption.boundingBox())!.x, 0);
    expect((await warning.boundingBox())!.x).toBeGreaterThan((await checkbox.boundingBox())!.x);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await capture(page, `review-panel-warning-${width}`, warning);
    const link = warning.getByRole('link', { name: /Ultrafix & escalation.*Reviewers per cycle/ });
    await expect(link).toHaveAttribute('href', /tab=ultrafix#setting-ultrafix_review_panel_size$/);
    if (width === 320) await link.click();
    else { await link.focus(); await page.keyboard.press('Enter'); }
    await expect(page).toHaveURL(/tab=ultrafix#setting-ultrafix_review_panel_size$/);
    const field = page.getByLabel('Reviewers per cycle', { exact: true });
    await expect(field).toBeInViewport();
    await expect(field).toHaveValue('1');
    await expect(page.getByRole('group', { name: 'Setting: Reviewers per cycle' })).toBeFocused();
    await capture(page, `review-panel-jump-${width}`, field);
    expect(writes).toEqual([]);
    // Reload the URL reached by the ordinary link activation, not a separately typed URL.
    await page.reload();
    await expect(page.getByRole('group', { name: 'Setting: Reviewers per cycle' })).toBeFocused();
    await expect(page.getByLabel('Reviewers per cycle', { exact: true })).toBeInViewport();
    expect(writes).toEqual([]);
    await page.goto('/settings?tab=ultrafix#setting-ultrafix_review_panel_size');
    await expect(page.getByRole('group', { name: 'Setting: Reviewers per cycle' })).toBeFocused();
    await expect(page.getByLabel('Reviewers per cycle', { exact: true })).toBeInViewport();
    expect(writes).toEqual([]);
  });
}
