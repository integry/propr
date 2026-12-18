import { expect, test, type Locator, type Page } from '@playwright/test';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { dashboardResponses } from './dashboard-sections.fixture';
import type { McpSetup } from '../src/api/mcpSetupApi';

const origin = 'https://workshop.example.com';
const resource = `${origin}/api/mcp`;
const publicSetup: McpSetup = {
  enabled: true, resource, reachability: 'public', managedByConnect: false,
  connectedAppsUrl: `${origin}/mcp/apps`, moreApps: false, apps: [],
};

async function installFixture(page: Page, readSetup: () => McpSetup, admin = false) {
  await page.routeWebSocket('**/socket.io/**', socket => socket.close());
  await page.route('**/api/**', route => {
    const responses: Record<string, unknown> = {
      '/api/auth/demo-mode': { demoMode: false },
      '/api/auth/user': {
        id: '1001', login: 'workshop', username: 'workshop', displayName: 'Workshop', email: null, avatarUrl: null,
        role: admin ? 'admin' : 'member', permissions: admin ? ['instance.manage_settings', 'instance.manage_members', 'instance.manage_agents'] : [], authorizationSource: 'local',
      },
      '/api/instance/mcp/setup': readSetup(),
      ...dashboardResponses([], []),
      '/api/status': { status: 'ok' },
      '/api/instance/catalog': { agents: [], repositories: [] },
      '/api/notifications/unread-count': { unreadCount: 0 },
      '/api/notifications/config': { push: { configured: false, vapidPublicKey: null } },
    };
    const pathname = new URL(route.request().url()).pathname;
    return pathname in responses
      ? route.fulfill({ json: responses[pathname] })
      : route.fulfill({ status: 503, json: { error: 'Unavailable in this fixture' } });
  });
}

async function capture(target: Page | Locator, filename: string) {
  if (!process.env.PROPR_CAPTURE_PREVIEWS) return;
  const directory = path.resolve('../.propr/previews');
  await mkdir(directory, { recursive: true });
  await target.screenshot({ animations: 'disabled', path: path.join(directory, filename) });
}

const clients = [
  ['Claude Code', 'claude-code'],
  ['Codex CLI', 'codex'],
  ['Claude.ai / Desktop', 'claude'],
  ['Cursor', 'cursor'],
  ['VS Code (Copilot)', 'vscode'],
  ['Gemini CLI', 'gemini'],
  ['OpenCode', 'opencode'],
];

for (const [name, id] of clients) {
  test(`${name} shows the instance-specific setup`, async ({ page }) => {
    await installFixture(page, () => publicSetup);
    await page.goto('/connect-agent');
    await page.getByRole('tab', { name, exact: true }).click();
    const panel = page.getByRole('tabpanel', { name });
    await expect(panel).toContainText(resource);
    test.info().snapshotSuffix = '';
    expect(await panel.ariaSnapshot()).toMatchSnapshot(`${id}.yml`);
  });
}

test('desktop keeps the MCP connection last and separate from Coding agents', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await installFixture(page, () => publicSetup, true);
  await page.goto('/connect-agent');

  const nav = page.getByRole('navigation').filter({ has: page.getByRole('link', { name: 'Access', exact: true }) });
  await expect(nav.getByRole('link', { name: /^Coding agents/ })).toHaveAttribute('href', '/ai-agents');
  await expect(nav.getByRole('link').last()).toHaveText('Connect via MCP');
  await expect(nav.getByRole('link').last()).toHaveAttribute('href', '/connect-agent');
  await expect(nav.getByRole('link').last()).toHaveAttribute('aria-current', 'page');
  await expect(page.getByRole('heading', { name: 'Connect via MCP' })).toBeVisible();
  await expect(page).toHaveTitle(/Connect via MCP/);
  const main = page.getByRole('main');
  await expect(main.getByText('Connect ChatGPT, Codex, or another MCP client', { exact: false })).toBeVisible();
  await expect(main.getByRole('link', { name: 'Coding agents', exact: true })).toHaveAttribute('href', '/ai-agents');
  await expect(main.getByText('Review PR #34 and summarize any findings')).toBeVisible();
  await expect(nav.getByRole('heading')).toHaveCount(0);
  await capture(page, 'connect-via-mcp-desktop.png');
});

test('phone menu keeps the member-accessible MCP connection last', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 720 });
  await installFixture(page, () => publicSetup);
  await page.goto('/');

  await page.getByRole('button', { name: 'More', exact: true }).click();
  const menu = page.getByRole('navigation', { name: 'More navigation' });
  await expect(menu.getByRole('link', { name: 'Coding agents', exact: true })).toHaveCount(0);
  const connect = menu.getByRole('link').last();
  await expect(connect).toHaveText('Connect via MCP');
  await connect.scrollIntoViewIfNeeded();
  await capture(page, 'connect-via-mcp-phone-menu.png');
  await connect.click();
  await expect(page).toHaveURL(/\/connect-agent$/);
  await expect(menu).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'Connect via MCP' })).toBeVisible();
  await expect(page.getByRole('main').getByRole('link', { name: 'Coding agents', exact: true })).toHaveCount(0);
  await page.getByRole('tab', { name: 'Other MCP clients' }).click();
  const panel = page.getByRole('tabpanel', { name: 'Other MCP clients' });
  await expect(panel).toContainText(resource);
  await expect(panel.getByRole('button', { name: 'Copy MCP server URL' })).toBeVisible();
  expect(await page.getByRole('main').evaluate(main => main.scrollWidth <= main.clientWidth + 1)).toBe(true);
  await capture(page, 'connect-via-mcp-phone.png');
});

test('public setup shows app activity and supports copying a snippet', async ({ page, context }) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  const setup = { ...publicSetup, apps: [{ id: 'grant-1', name: 'Codex CLI', lastUsedAt: '2026-11-28T15:15:00Z' }] };
  await installFixture(page, () => setup);
  await page.goto('/connect-agent');
  await expect(page.getByRole('status').filter({ hasText: 'Public HTTPS URL configured' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Manage access' })).toHaveAttribute('href', publicSetup.connectedAppsUrl!);
  await expect(page.getByText('Last used')).toBeVisible();
  const defaultTab = page.getByRole('tab', { name: 'Claude Code', exact: true });
  await defaultTab.focus();
  await defaultTab.press('ArrowRight');
  await expect(page.getByRole('tab', { name: 'Codex CLI' })).toBeFocused();
  const copy = page.getByRole('button', { name: 'Copy Terminal' });
  await page.getByRole('tab', { name: 'Codex CLI' }).blur();
  await capture(page, 'mcp-connect-agent.png');
  await copy.click();
  await expect(page.getByText('Copied', { exact: true })).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(`codex mcp add propr --url ${resource}`);
});

test('a long connected app name and its activity fit a phone', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 720 });
  const name = `long-alias-${'w'.repeat(48)}`;
  await installFixture(page, () => ({
    ...publicSetup, apps: [{ id: 'grant-1', name, lastUsedAt: '2026-11-28T15:15:00Z' }],
  }));
  await page.goto('/connect-agent');
  const app = page.getByRole('listitem').filter({ hasText: name });
  await expect(app).toContainText('Last used');
  expect(await page.getByRole('main').evaluate(main => main.scrollWidth <= main.clientWidth + 1)).toBe(true);
  await expect(app.getByText(name)).toBeVisible();
  await expect(page.getByRole('link', { name: 'Manage access' })).toBeVisible();
});

test('disabled setup stays visible for administrators', async ({ page }) => {
  await installFixture(page, () => ({ ...publicSetup, enabled: false, connectedAppsUrl: null }), true);
  await page.goto('/connect-agent');
  await expect(page.getByText('MCP disabled', { exact: false })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Settings → Integrations → MCP server' })).toHaveAttribute('href', '/settings?tab=integrations');
  await expect(page.getByRole('tabpanel')).toContainText(resource);
});

test('local setup explains the public URL requirement to members', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await installFixture(page, () => ({ ...publicSetup, enabled: false, reachability: 'local-only', resource: 'http://127.0.0.1:4000/api/mcp', connectedAppsUrl: null }));
  await page.goto('/connect-agent');
  await page.getByRole('tab', { name: 'Claude.ai / Desktop' }).click();
  await expect(page.getByText('MCP disabled · Local only')).toBeVisible();
  await expect(page.getByText('Ask an administrator', { exact: false })).toBeVisible();
  await expect(page.getByRole('tabpanel')).toContainText('http://127.0.0.1:4000/api/mcp');
  await expect(page.getByRole('tabpanel')).toContainText('publicly reachable HTTPS URL');
  await capture(page, 'mcp-connect-agent-local.png');
});

test('dashboard card disappears after the member connects an app', async ({ page }) => {
  let setup = publicSetup;
  await installFixture(page, () => setup);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/');
  const promo = page.getByRole('region', { name: 'Use ProPR from an MCP client' });
  await expect(promo).toBeVisible();
  await capture(promo, 'mcp-connect-dashboard-card.png');
  await promo.getByRole('link', { name: 'Connect via MCP' }).click();
  await expect(page.getByRole('heading', { name: 'Connect via MCP' })).toBeVisible();
  setup = { ...publicSetup, apps: [{ id: 'grant-1', name: 'Cursor', lastUsedAt: null }] };
  await page.getByRole('navigation').getByRole('link', { name: 'Dashboard', exact: true }).click();
  await expect(promo).toHaveCount(0);
  await expect(page.getByRole('navigation').getByRole('link', { name: 'Connect via MCP' })).toBeVisible();
});

test('dashboard dismissal survives a reload', async ({ page }) => {
  await installFixture(page, () => publicSetup, true);
  await page.goto('/');
  await page.getByRole('button', { name: 'Dismiss MCP connection card' }).click();
  await page.reload();
  await expect(page.getByRole('navigation').getByRole('link', { name: 'Connect via MCP' })).toBeVisible();
  await expect(page.getByRole('region', { name: 'Use ProPR from an MCP client' })).toHaveCount(0);
});

test('hosted tunnel setup uses the ProPR Connect MCP endpoint', async ({ page }) => {
  const connectSetup = { ...publicSetup, resource: 'https://mcp.propr.dev/mcp', managedByConnect: true, connectedAppsUrl: 'https://connect.propr.dev/connected-apps' };
  await installFixture(page, () => connectSetup);
  await page.goto('/connect-agent');
  await expect(page.getByRole('tabpanel')).toContainText(connectSetup.resource);
  await expect(page.getByRole('link', { name: 'Manage access' })).toHaveAttribute('href', connectSetup.connectedAppsUrl);
});

test('Fly device sign-in navigates to the server-rendered MCP consent page', async ({ page }) => {
  let signedIn = false;
  await installFixture(page, () => publicSetup);
  await page.route('**/api/auth/user', route => signedIn ? route.fallback() : route.fulfill({ status: 401, json: { error: 'Authentication required' } }));
  await page.route('**/api/auth/sign-in-method', route => route.fulfill({ json: { mode: 'device' } }));
  await page.route('**/api/auth/device/start', route => route.fulfill({ json: {
    attempt: 'device-attempt', userCode: 'TEST-CODE', verificationUri: 'https://github.com/login/device', expiresAt: '2027-01-01T00:00:00Z', interval: 1,
  } }));
  await page.route('**/api/auth/device/poll', route => {
    signedIn = true;
    return route.fulfill({ json: { status: 'complete' } });
  });
  const consent = '/mcp/consent?request=example-request';
  await page.route(`**${consent}`, route => route.fulfill({ contentType: 'text/html', body: '<h1>Authorize MCP client</h1>' }));
  await page.goto(`/login?logged_out=true&redirect_to=${encodeURIComponent(consent)}`);
  await page.locator('[data-sign-in="device"]').click();
  await expect(page.getByRole('heading', { name: 'Authorize MCP client' })).toBeVisible();
});
