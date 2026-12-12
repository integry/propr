import { expect, test, type Page } from '@playwright/test';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';

/**
 * Access offers the matching trigger whitelist change after a user is
 * added or removed. With PROPR_CAPTURE_PREVIEWS set the offers are captured.
 */

const member = (githubUserId: string, githubUsername: string, role: 'admin' | 'member') => ({
  githubUserId, githubUsername, role, source: 'local', createdByUserId: '1042',
  createdAt: '2026-10-01T00:00:00.000Z', updatedAt: '2026-10-01T00:00:00.000Z',
});

async function installFixture(page: Page, initialMembers: ReturnType<typeof member>[], whitelist: string[]): Promise<void> {
  let members = [...initialMembers];
  await page.routeWebSocket('**/socket.io/**', socket => socket.close());
  await page.route('**/api/**', async route => {
    const request = route.request();
    const { pathname } = new URL(request.url());
    if (pathname === '/api/admin/members' && request.method() === 'POST') {
      const added = member('3001', (request.postDataJSON() as { username: string }).username, 'member');
      members = [...members, added];
      return route.fulfill({ status: 201, json: { member: added } });
    }
    if (pathname.startsWith('/api/admin/members/') && request.method() === 'DELETE') {
      members = members.filter(entry => entry.githubUserId !== pathname.split('/').pop());
      return route.fulfill({ status: 204, body: '' });
    }
    const responses: Record<string, unknown> = {
      '/api/auth/demo-mode': { demoMode: false },
      '/api/auth/user': {
        id: '1042', login: 'preview', username: 'preview', displayName: 'Preview Operator',
        email: null, avatarUrl: null, role: 'admin',
        permissions: ['instance.manage_settings', 'instance.manage_members', 'instance.manage_agents'],
        authorizationSource: 'local',
      },
      '/api/admin/members': { members, bootstrapAdmins: [] },
      '/api/admin/role-audit': { entries: [] },
      '/api/config/settings': { github_user_whitelist: whitelist },
      '/api/notifications/unread-count': { unreadCount: 0 },
      '/api/notifications/config': { push: { configured: false, vapidPublicKey: null } },
    };
    if (pathname in responses) return route.fulfill({ json: responses[pathname] });
    return route.fulfill({ status: 503, json: { error: 'Unavailable in the access fixture' } });
  });
}

async function capture(page: Page, name: string): Promise<void> {
  if (!process.env.PROPR_CAPTURE_PREVIEWS) return;
  const directory = path.resolve('../.propr/previews');
  await mkdir(directory, { recursive: true });
  await page.screenshot({ animations: 'disabled', path: path.join(directory, `${name}.png`) });
}

test('offers a trigger whitelist addition after adding a user', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await installFixture(page, [member('1042', 'preview', 'admin')], ['preview']);
  await page.goto('/admin/members');

  await expect(page.getByRole('heading', { name: 'Assigned instance roles' })).toBeVisible();
  await page.getByPlaceholder('GitHub username').fill('octocat');
  await page.getByRole('button', { name: 'Add user' }).click();
  await expect(page.getByRole('status')).toContainText('@octocat is not on the trigger whitelist');
  await expect(page.getByRole('button', { name: 'Add to trigger whitelist' })).toBeVisible();
  await capture(page, 'access-add-whitelist-offer');
});

test('offers a trigger whitelist removal after removing a user', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await installFixture(page, [member('1042', 'preview', 'admin'), member('3001', 'octocat', 'member')], ['preview', 'octocat']);
  await page.goto('/admin/members');

  await expect(page.getByText('· on trigger whitelist').first()).toBeVisible();
  page.once('dialog', dialog => void dialog.accept());
  await page.getByRole('button', { name: 'Remove octocat' }).click();
  await expect(page.getByRole('status')).toContainText('@octocat is still on the trigger whitelist');
  await capture(page, 'access-remove-whitelist-offer');
});

test('explains retained trigger access for the final whitelist user', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await installFixture(page, [member('1042', 'preview', 'admin'), member('3001', 'octocat', 'member')], ['octocat']);
  await page.goto('/admin/members');

  await expect(page.getByText(/Roles assigned directly to users/)).toBeVisible();
  page.once('dialog', dialog => void dialog.accept());
  await page.getByRole('button', { name: 'Remove octocat' }).click();
  await expect(page.getByRole('status')).toContainText('@octocat still has trigger access');
  await expect(page.getByRole('status')).toContainText('would allow every GitHub user');
  await expect(page.getByRole('button', { name: 'Remove from trigger whitelist' })).toHaveCount(0);
  await capture(page, 'access-final-whitelist-user');
});

test('keeps long login names, history and role controls in the phone viewport', async ({ page }) => {
  const login = 'w'.repeat(39);
  await page.setViewportSize({ width: 320, height: 820 });
  await installFixture(page, [member('3001', login, 'member')], [login]);
  await page.route('**/api/admin/role-audit?*', route => route.fulfill({ json: { entries: [{
    id: 'event-1', action: 'member_added', actorGithubUsername: 'preview', targetGithubUsername: login,
    newRole: 'member', createdAt: '2026-10-01T00:00:00.000Z',
  }] } }));
  await page.goto('/admin/members');
  await expect(page.getByRole('region', { name: 'Recent role changes' }).getByText('@' + login)).toBeVisible();
  const role = page.getByRole('combobox', { name: 'Role for ' + login });
  await expect(role).toHaveValue('member');
  for (const section of await page.getByRole('region', { name: /Assigned instance roles|Recent role changes/ }).all()) {
    expect(await section.evaluate(el => el.scrollWidth <= el.clientWidth && el.getBoundingClientRect().right <= innerWidth)).toBe(true);
  }
  await role.evaluate(el => el.scrollIntoView({ block: 'center' }));
  await page.getByRole('button', { name: 'Remove ' + login }).click({ trial: true });
  await capture(page, 'access-phone');
  await page.setViewportSize({ width: 1600, height: 900 });
  const username = page.getByRole('textbox', { name: 'GitHub username' });
  expect((await username.boundingBox())!.width).toBeLessThanOrEqual(600);
  await capture(page, 'access-wide');
});
