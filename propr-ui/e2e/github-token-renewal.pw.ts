import { expect, test } from '@playwright/test';

const refreshUnavailable = { code: 'GITHUB_TOKEN_REFRESH_UNAVAILABLE' };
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
