import { expect, test } from '@playwright/test';
import type { AgentHealthResult } from '../src/api/agentHealthApi';
import type { AgentConfig } from '../src/api/proprTypes';
import { capture, mockConfiguration } from './coding-agents-configuration.fixtures';

const endpoint = 'https://worker-fixture-with-a-long-instance-name.example.invalid/api/mcp/dot';
const primary = 'dot-gpt-6.3-astra';
const dot: AgentConfig = {
  id: 'dot-oauth-fixture', type: 'dot', alias: 'dot', enabled: true, configPath: '', dockerImage: '',
  supportedModels: [primary], defaultModel: primary,
};

for (const width of [1440, 690, 390, 320]) {
  test.describe(`Dot worker status at ${width}px`, () => {
    test.use({ hasTouch: width < 768 });
    test('separates setup, work checks and queue; copy and refresh stay keyboard accessible', async ({ page }) => {
      const narrow = width < 768;
      await page.setViewportSize({ width, height: 900 });
      await page.addInitScript(() => {
        Object.defineProperty(navigator, 'clipboard', { value: {
          writeText: async (value: string) => { document.documentElement.dataset.fixtureClipboard = value; },
        } });
      });
      const healthRequests: string[] = [];
      const lastOAuthPollAt = new Date(Date.now() - 12 * 60_000).toISOString();
      let releaseRefresh: () => void = () => undefined;
      const awaitedRefresh = new Promise<void>(resolve => { releaseRefresh = resolve; });
      await mockConfiguration(page, [dot], (route, { pathname, searchParams }) => {
        if (pathname !== `/api/agents/${dot.id}/health`) return;
        const fresh = searchParams.get('fresh') === 'true';
        healthRequests.push(fresh ? 'fresh' : 'ordinary');
        const fulfill = () => route.fulfill({ json: {
          agentId: dot.id, status: 'ready', dotSetupStatus: 'configured',
          dotSetupChecks: { mcpHttps: 'verified', workerRegistration: 'verified', workerPolling: 'verified' },
          dotWorkerSetup: { endpointUrl: endpoint, oauthAuthorization: 'authorized', oauthPolling: fresh ? 'recent' : 'not_seen',
            lastOAuthPollAt: fresh ? undefined : lastOAuthPollAt },
          ...(fresh && { dotPendingWork: { status: 'checked', hasMore: false, entries: [] } }),
        } satisfies AgentHealthResult });
        return fresh ? awaitedRefresh.then(fulfill) : fulfill();
      });
      await page.goto('/ai-agents');
      if (narrow) await page.getByRole('button', { name: 'Configuration', exact: true }).tap();
      await page.getByRole('button', { name: 'Expand dot configuration and models' }).click();
      const disclosures = page.locator('details:visible');
      const setup = disclosures.filter({ hasText: 'Dot worker setup' });
      const pending = disclosures.filter({ hasText: 'Pending work' });
      const setupSummary = setup.locator('summary');
      await expect(setupSummary.getByText('Setup complete')).toBeVisible();
      const stamp = setupSummary.locator('time');
      await expect(stamp).toHaveText('Last checked 12m ago');
      await expect(stamp).toHaveAttribute('datetime', lastOAuthPollAt);
      await expect(stamp).toHaveAttribute('title', /Last checked for work: .+local time/);
      if (narrow) await setupSummary.tap();
      else {
        await setupSummary.focus();
        await page.keyboard.press('Enter');
      }
      await expect(setup.getByText('Authorized', { exact: true })).toBeVisible();
      await expect(setup.getByRole('list', { name: 'Activity' }).getByText('No recent activity', { exact: true })).toBeVisible();
      await expect(setup.locator('time')).toHaveCount(1);

      const copy = setup.getByRole('button', { name: 'Copy Dot MCP URL' });
      if (narrow) await copy.focus();
      else await page.keyboard.press('Tab');
      await expect(copy).toBeFocused();
      await page.keyboard.press('Enter');
      await expect(setup.getByText('Dot MCP URL copied.')).toBeVisible();
      await expect(copy).toBeFocused();
      await expect(page.locator('html')).toHaveAttribute('data-fixture-clipboard', endpoint);
      const geometry = await setup.evaluate(node => ({ content: node.scrollWidth, visible: node.clientWidth }));
      expect(geometry.content).toBeLessThanOrEqual(geometry.visible + 1);
      const codeBox = (await setup.getByText(endpoint, { exact: true }).boundingBox())!;
      const copyBox = (await copy.boundingBox())!;
      if (width >= 390) {
        expect(copyBox.x).toBeGreaterThanOrEqual(codeBox.x + codeBox.width);
        expect(copyBox.y).toBeLessThan(codeBox.y + codeBox.height);
      }
      await expect(page.getByRole('button', { name: 'Refresh status' })).toHaveCount(1);
      await expect(pending.getByText('Not checked')).toBeVisible();
      const refresh = page.getByRole('button', { name: 'Refresh status' });
      const card = setup.locator('..');
      await capture(page, card, `dot-worker-status-${width}`);

      await refresh.focus();
      await page.keyboard.press('Enter');
      try {
        await expect(refresh).toBeFocused();
        await expect(refresh).toHaveAttribute('aria-disabled', 'true');
        await expect(pending.getByText('Checking…')).toBeVisible();
        await page.keyboard.press('Space');
        expect(healthRequests).toEqual(['ordinary', 'fresh']);
      } finally {
        releaseRefresh();
      }
      await expect(refresh).not.toHaveAttribute('aria-disabled', 'true');
      await expect(refresh).toBeFocused();
      await expect(setup.getByText('Recent activity', { exact: true })).toBeVisible();
      await expect(setup.getByText(/does not confirm a live connection/)).toBeVisible();
      await expect(setup.locator('time')).toHaveCount(0);
      await expect(setup.getByText('Connected', { exact: true })).toHaveCount(0);
      await expect(pending.getByText('No pending work')).toBeVisible();
      expect(healthRequests).toEqual(['ordinary', 'fresh']);
    });
  });
}

test('authorized Dot without a monitored repository shows the actual blocker and an actionable link', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 900 });
  let checks = 0;
  await mockConfiguration(page, [dot], (route, { pathname }) => {
    if (pathname !== `/api/agents/${dot.id}/health`) return;
    checks++;
    return route.fulfill({ json: {
      agentId: dot.id, status: 'error', errorCode: 'runtime_unavailable', dotSetupStatus: 'repository_not_configured',
      dotSetupChecks: { mcpHttps: 'verified', workerRegistration: 'not_configured', workerPolling: 'not_verified' },
      dotWorkerSetup: { endpointUrl: endpoint, oauthAuthorization: 'authorized', oauthPolling: 'not_seen' },
    } satisfies AgentHealthResult });
  });
  await page.goto('/ai-agents');
  await page.getByRole('button', { name: 'Configuration', exact: true }).click();
  await page.getByRole('button', { name: 'Expand dot configuration and models' }).click();
  const setup = page.locator('details:visible').filter({ hasText: 'Dot worker setup' });
  const summary = setup.locator('summary');
  await expect(summary.getByText('Needs repository', { exact: true })).toBeVisible();
  await summary.press('Enter');
  await expect(setup.getByText('Authorized', { exact: true })).toBeVisible();
  await expect(setup.getByRole('link', { name: 'Repositories' })).toHaveAttribute('href', '/repositories');
  await expect(setup.getByText('Repository required', { exact: true })).toBeVisible();
  await expect(setup.getByText('Setup complete', { exact: true })).toHaveCount(0);
  await expect(setup.getByText('start propr loop in foreground')).toHaveCount(0);
  await expect(setup.locator('time')).toHaveCount(0);
  expect(checks).toBe(1);
});
