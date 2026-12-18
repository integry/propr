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

for (const width of [1440, 320]) {
  test.describe(`Dot worker OAuth at ${width}px`, () => {
    test.use({ hasTouch: width === 320 });
    test('open-chat checks are separate from OAuth, and the URL is keyboard-copyable', async ({ page }) => {
      await page.setViewportSize({ width, height: 900 });
      await page.addInitScript(() => {
        Object.defineProperty(navigator, 'clipboard', { value: {
          writeText: async (value: string) => { document.documentElement.dataset.fixtureClipboard = value; },
        } });
      });
      const healthRequests: string[] = [];
      await mockConfiguration(page, [dot], (route, { pathname, searchParams }) => {
        if (pathname !== `/api/agents/${dot.id}/health`) return;
        const fresh = searchParams.get('fresh') === 'true';
        healthRequests.push(fresh ? 'fresh' : 'ordinary');
        return route.fulfill({ json: {
          agentId: dot.id, status: 'ready', dotSetupStatus: 'configured',
          dotSetupChecks: { mcpHttps: 'verified', workerRegistration: 'verified', workerPolling: 'verified' },
          dotWorkerSetup: { endpointUrl: endpoint, oauthAuthorization: 'authorized', oauthPolling: fresh ? 'recent' : 'not_seen' },
        } satisfies AgentHealthResult });
      });
      await page.goto('/ai-agents');
      if (width === 320) await page.getByRole('button', { name: 'Configuration', exact: true }).tap();
      const disclosures = width === 320 ? page.locator('details:visible')
        : page.getByTestId('ai-agents-configuration-pane').locator('details');
      const setup = disclosures.filter({ hasText: 'Dot worker setup' });
      await expect(setup).toContainText('2 of 3 verified. Next: check for work in an open chat.');
      const summary = setup.locator('summary');
      if (width === 320) await summary.tap();
      else {
        await summary.focus();
        await page.keyboard.press('Enter');
      }
      await expect(setup.getByText('Authorized', { exact: true })).toBeVisible();
      await expect(setup.getByText('Not seen yet', { exact: true })).toBeVisible();

      const copy = setup.getByRole('button', { name: 'Copy Dot MCP URL' });
      if (width === 320) await copy.focus();
      else await page.keyboard.press('Tab');
      await expect(copy).toBeFocused();
      await page.keyboard.press('Enter');
      await expect(setup.getByText('Dot MCP URL copied.')).toBeVisible();
      await expect(copy).toBeFocused();
      await expect(page.locator('html')).toHaveAttribute('data-fixture-clipboard', endpoint);
      const geometry = await setup.evaluate(node => ({ content: node.scrollWidth, visible: node.clientWidth }));
      expect(geometry.content).toBeLessThanOrEqual(geometry.visible + 1);
      await capture(page, setup, `dot-worker-oauth-${width}`);

      await setup.getByRole('button', { name: 'Check again' }).click();
      await expect(setup.getByText('OAuth worker seen recently')).toBeVisible();
      await expect(setup.getByText(/does not prove this chat is still connected/)).toBeVisible();
      await expect(setup.getByText('Connected', { exact: true })).toHaveCount(0);
      expect(healthRequests).toEqual(['ordinary', 'fresh']);
    });
  });
}
