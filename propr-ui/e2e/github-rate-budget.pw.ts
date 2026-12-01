import { expect, test } from '@playwright/test';
import { captureTarget, fixture, now, user } from './dashboard-sections.fixture';

test('System Status shows installation budgets and warns administrators about sharing', async ({ page }) => {
  await fixture(page, { width: 1440, height: 900 });
  await page.route('**/api/auth/user', route => route.fulfill({
    json: { ...user, login: 'operator', displayName: 'Operator', role: 'admin', permissions: ['instance.manage_settings'] },
  }));
  await page.route('**/api/status', route => route.fulfill({ json: {
    daemon: 'running', workerCount: 2, redis: 'connected', githubAuth: 'connected',
    githubEventIntake: 'routing_websocket', githubEventIntakeStatus: 'connected',
    indexing: 'idle',
    githubRateBudgets: [
      { resource: 'core', remaining: 420, limit: 5000, resetAt: now + 30 * 60_000 },
      { resource: 'graphql', remaining: 3920, limit: 5000, resetAt: now + 30 * 60_000 },
    ],
    connectAccount: {
      installationId: 12345, accountLogin: 'example', plan: 'community', hasPlusAccess: false,
      activeInstances: 2, activeSeats: 2, allowedSeats: 3, seatsRemaining: 1,
      billingCycleResetAt: '2026-10-01T00:00:00Z', sentAt: new Date(now).toISOString(),
    },
  } }));
  await page.goto('/');
  const button = page.getByRole('button', { name: 'System Status', exact: true });
  await button.hover();
  const status = button.locator('..').locator('.desktop-toolbar-popover');
  await expect(status.getByText('420 / 5,000 left')).toBeVisible();
  await expect(status.getByText('3,920 / 5,000 left')).toBeVisible();
  await expect(status.getByText('2 instances share this installation’s GitHub API budget.')).toBeVisible();
  await captureTarget(status, 'github-api-budget');
});
