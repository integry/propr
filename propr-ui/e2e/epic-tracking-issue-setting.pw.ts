import { expect, test } from '@playwright/test';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { installSettingsFixture } from './settings-layout.fixture';

/** The epic tracking issue setting: off by default under Processing, and saved on when toggled. */
test('the epic tracking issue setting is off by default and saves on', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 1100 });
  await installSettingsFixture(page);
  await page.goto('/settings?tab=workflow');
  const processing = page.getByRole('region', { name: 'Processing', exact: true });
  const toggle = processing.getByLabel('Create an epic tracking issue');
  await expect(toggle).not.toBeChecked();
  const saved = page.waitForResponse(response => new URL(response.url()).pathname === '/api/config/settings'
    && response.request().method() === 'POST' && response.request().postDataJSON().settings.epic_tracking_issue_enabled === true);
  await toggle.click();
  await toggle.blur();
  expect((await saved).ok()).toBe(true);
  await expect(toggle).toBeChecked();
  if (process.env.PROPR_CAPTURE_PREVIEWS) {
    await mkdir(path.resolve('../.propr/previews'), { recursive: true });
    await toggle.scrollIntoViewIfNeeded();
    await processing.screenshot({ animations: 'disabled', path: path.resolve('../.propr/previews/settings-epic-tracking-issue.png') });
  }
});
