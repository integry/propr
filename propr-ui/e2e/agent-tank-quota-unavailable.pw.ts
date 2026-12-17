import { expect, test } from '@playwright/test';
import { fixture, user } from './dashboard-sections.fixture';

const noReading = 'The latest usage probe did not return a valid measurement for this account.';
const agents = {
  grok: { name: 'grok', accountProvider: 'grok', accountState: 'error', usage: {}, windows: [], error: noReading },
  opencode: { name: 'opencode', accountProvider: 'opencode', accountState: 'error', usage: {}, windows: [], error: noReading },
  codex: { name: 'codex', accountProvider: 'codex', accountState: 'error', usage: {}, windows: [], error: 'Usage API timed out.' },
};

for (const view of [{ name: 'desktop sidebar', width: 1440 }, { name: 'mobile usage sheet', width: 320 }]) {
  const isMobile = view.width < 768;
  test.describe(view.name, () => {
    test.use({ hasTouch: isMobile });

    test(`missing readings are neutral, non-expandable rows in the ${view.name}`, async ({ page }, testInfo) => {
      await fixture(page, { width: view.width, height: 900 });
      await page.route('**/api/auth/demo-mode', route => route.fulfill({ json: { demoMode: false } }));
      await page.route('**/api/auth/user', route => route.fulfill({ json: { ...user, permissions: ['instance.manage_agents'] } }));
      await page.route('**/api/config/agent-tank/usage', route => route.fulfill({ json: { enabled: true, agents } }));
      await page.addInitScript(() => localStorage.setItem('agent-tank-expanded-agents', '["grok","opencode"]'));
      await page.goto('/analytics');

      const panel = isMobile ? page.getByRole('dialog', { name: 'API & quota usage' }) : page.locator('aside .desktop-sidebar-usage');
      if (isMobile) {
        await page.getByRole('button', { name: 'More', exact: true }).tap();
        await page.getByRole('button', { name: /API & quota usage/ }).tap();
      }

      await expect(panel.getByText('Grok', { exact: true })).toBeVisible();
      await expect(panel.getByText('OpenCode', { exact: true })).toBeVisible();
      const badges = panel.getByText('No quota reading', { exact: true });
      await expect(badges).toHaveCount(2);
      for (const badge of await badges.all()) {
        await expect(badge).toBeVisible();
        await expect(badge).toHaveAttribute('aria-hidden', 'true');
        const box = await badge.boundingBox();
        expect(box && box.x >= 0 && box.x + box.width <= view.width).toBeTruthy();
      }
      const explanations = panel.getByText('The latest quota check did not return a reading.', { exact: true });
      await expect(explanations).toHaveCount(2);
      for (const explanation of await explanations.all()) await expect(explanation).toHaveClass('sr-only');
      await expect(panel.getByRole('button', { name: /Grok|OpenCode/ })).toHaveCount(0);
      if (isMobile) await badges.first().tap();
      await expect(panel.getByTestId('usage-row-error')).toHaveCount(0);
      const timeout = panel.getByRole('button', { name: /Codex.*Timed out/ });
      await panel.getByRole('button', { name: 'Refresh usage' }).focus();
      await page.keyboard.press('Tab');
      await expect(timeout).toBeFocused();
      await page.keyboard.press('Enter');
      await expect(panel.getByTestId('usage-row-error')).toHaveText('Usage API timed out.');
      await panel.screenshot({ path: testInfo.outputPath('quota-sidebar.png') });
    });
  });
}
