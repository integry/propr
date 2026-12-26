import { expect, test } from '@playwright/test';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { installSettingsFixture } from './settings-layout.fixture';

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


// A retired model from an earlier catalog must remain configured until the
// operator chooses to remove/replace it; unrelated controls never resubmit it.
test('changing the implementation agent patches only that field despite a retired escalation model', async ({ page }) => {
  const staleModel = 'claude:claude-fable-5-2';
  await installSettingsFixture(page, {
    ultrafix_escalation_enabled: true,
    ultrafix_escalation_models: [staleModel, 'codex:gpt-6-astra'],
  });
  await page.goto('/settings?tab=models');
  const agent = page.getByLabel('Default implementation agent');
  await expect(agent).toHaveValue('claude');
  const save = page.waitForRequest(request => request.url().endsWith('/api/config/settings') && request.method() === 'POST');
  await agent.selectOption('codex');
  expect((await save).postDataJSON().settings).toEqual({ default_agent_alias: 'codex' });
  await expect(page.getByRole('status').filter({ hasText: 'All changes saved' })).toBeVisible();
  await page.goto('/settings?tab=ultrafix');
  const model = page.getByLabel('Escalation model 1', { exact: true });
  await expect(model).toHaveValue(staleModel);
  await expect(model.locator('option:checked')).toContainText('unavailable');
  const repair = page.waitForRequest(request => request.url().endsWith('/api/config/settings') && request.method() === 'POST');
  await page.getByRole('button', { name: 'Remove escalation model 1' }).click();
  expect((await repair).postDataJSON().settings).toEqual({ ultrafix_escalation_models: ['codex:gpt-6-astra'] });
  await expect(page.getByRole('status').filter({ hasText: 'All changes saved' })).toBeVisible();
  await page.reload();
  await expect(model).toHaveValue('codex:gpt-6-astra');
});
