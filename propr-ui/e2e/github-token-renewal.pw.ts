import { expect, test } from '@playwright/test';
import { captureTarget, fixture as mockDashboard } from './dashboard-sections.fixture';

const refreshUnavailable = { code: 'GITHUB_TOKEN_REFRESH_UNAVAILABLE' };
const expiredReason = 'device_sign_in_expired';
const expiredMessage = 'Your GitHub sign-in expired. Sign in again with a new code.';
const notice = 'GitHub sign-in can’t be renewed right now';
const user = {
  id: 'example-user',
  login: 'example',
  username: 'example',
  displayName: 'Example User',
  email: null,
  avatarUrl: null,
  role: 'member',
  permissions: [],
  authorizationSource: 'local',
};

for (const reasonIn401 of [true, false]) {
  test(`a dashboard reload explains rejected GitHub renewal when the first 401 is ${reasonIn401 ? 'reason-bearing' : 'bare'}`, async ({ page }) => {
    await mockDashboard(page, { width: 1440, height: 900 }, [], []);
    let expired = false;
    await page.route('**/api/auth/demo-mode', route => route.fulfill({ json: { demoMode: false } }));
    await page.route('**/api/auth/sign-in-method', route => route.fulfill({ json: { mode: 'device' } }));
    await page.route('**/api/auth/user', route => {
      if (!expired) return route.fulfill({ json: user });
      return route.fulfill({
        status: 401,
        json: reasonIn401
          ? { code: 'GITHUB_REAUTH_REQUIRED', reason: expiredReason }
          : { error: 'Unauthorized' },
      });
    });
    await page.route('**/api/auth/reauth-reason', route => route.fulfill({ json: { reason: expiredReason } }));
    await page.routeWebSocket('**/socket.io/**', socket => socket.close());

    const initialUser = page.waitForResponse('**/api/auth/user');
    await page.goto('/');
    await initialUser;
    await expect(page.getByRole('heading', { name: 'Dashboard' })).toBeVisible();
    expired = true;
    const rememberedReason = reasonIn401 ? null : page.waitForResponse('**/api/auth/reauth-reason');
    await page.reload();
    await expect(page).toHaveURL(reasonIn401 ? `/login?error=${expiredReason}` : '/login');
    await rememberedReason;
    const alert = page.getByRole('alert');
    await expect(alert).toHaveText(expiredMessage);
    await expect(page.locator('[data-sign-in="device"]')).toBeVisible();

    if (!reasonIn401) {
      await captureTarget(alert.locator('..'), 'github-sign-in-expired');
    }
  });
}

for (const [device, viewport] of [
  ['desktop', { width: 1440, height: 900 }],
  ['mobile', { width: 390, height: 844 }],
] as const) {
  test(`a GitHub renewal outage offers Retry and Sign out on ${device}`, async ({ page }) => {
    await page.setViewportSize(viewport);
    let outage = true;
    let userChecks = 0;
    await page.route(url => url.pathname.startsWith('/api/'), route => route.fulfill({ json: {} }));
    await page.route('**/api/auth/demo-mode', route => route.fulfill({ json: { demoMode: false } }));
    await page.route('**/api/auth/user', route => {
      userChecks += 1;
      return outage
        ? route.fulfill({ status: 503, json: refreshUnavailable })
        : route.fulfill({ json: user });
    });
    await page.route('**/api/auth/logout', route => route.fulfill({
      status: 302,
      headers: { location: '/login?logged_out=true' },
    }));
    await page.routeWebSocket('**/socket.io/**', socket => socket.close());

    await page.goto('/');
    const heading = page.getByRole('heading', { name: notice });
    await expect(heading).toBeVisible();
    const retry = page.getByRole('button', { name: 'Retry', exact: true });
    const signOut = page.getByRole('button', { name: 'Sign out', exact: true });
    await expect(signOut).toBeVisible();

    const priorChecks = userChecks;
    await retry.click();
    await expect.poll(() => userChecks).toBeGreaterThan(priorChecks);
    await expect(retry).toBeEnabled();
    await expect(heading).toBeVisible();

    outage = false;
    await retry.click();
    await expect(heading).toBeHidden();
    await expect(page).toHaveURL('/');

    outage = true;
    await page.reload();
    await expect(heading).toBeVisible();
    const logout = page.waitForRequest('**/api/auth/logout');
    await signOut.click();
    await logout;
    await expect(page).toHaveURL('/login?logged_out=true');
    await expect(page.getByRole('button', { name: 'Sign in with GitHub' })).toBeVisible();
  });
}

test('a socket authentication error opens the GitHub renewal notice', async ({ page }) => {
  await page.route('**/api/auth/demo-mode', route => route.fulfill({ json: { demoMode: false } }));
  await page.route('**/api/auth/user', route => route.fulfill({ json: user }));
  await page.routeWebSocket('**/socket.io/**', socket => {
    socket.onMessage(message => {
      if (String(message).startsWith('40')) {
        socket.send(`44${JSON.stringify({ message: 'GitHub authentication could not be refreshed', data: refreshUnavailable })}`);
      }
    });
    socket.send('0{"sid":"test-connection","upgrades":[],"pingInterval":25000,"pingTimeout":20000,"maxPayload":1000000}');
  });

  await page.goto('/');
  await expect(page.getByRole('heading', { name: notice })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Sign out' })).toBeVisible();
});
