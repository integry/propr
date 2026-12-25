import { expect, test } from '@playwright/test';
import type { AgentHealthResult } from '../src/api/agentHealthApi';
import type { AgentConfig } from '../src/api/proprTypes';
import { mockConfiguration } from './coding-agents-configuration.fixtures';

const dot: AgentConfig = {
  id: 'dot-queue-fixture', type: 'dot', alias: 'dot', enabled: true, configPath: '', dockerImage: '',
  supportedModels: ['dot-gpt-6.3-astra'],
};
const enqueuedAt = '2026-12-18T00:00:00.000Z';

for (const width of [1440, 390, 320]) {
  const mobile = width !== 1440;
  test.describe(`Dot queue at ${width}px`, () => {
    test.use({ hasTouch: mobile });
    test('keeps keyboard order and only loads queue status or Dot settings on the matching action', async ({ page }) => {
      await page.setViewportSize({ width, height: 900 });
      const healthChecks: string[] = [];
      const emailRequests: string[] = [];
      await mockConfiguration(page, [dot], (route, { pathname, searchParams }) => {
        if (pathname === '/api/config/agents/dot/wake-email') {
          emailRequests.push(route.request().method());
          return route.fulfill({ json: { enabled: false, recipient: '', sender: null, relayConfigured: false,
            workers: [], repositories: ['fixture/repository'], repoRouting: {} } });
        }
        if (pathname !== `/api/agents/${dot.id}/health`) return;
        const fresh = searchParams.get('fresh') === 'true';
        healthChecks.push(fresh ? 'fresh' : 'ordinary');
        return route.fulfill({ json: {
          agentId: dot.id, status: 'ready', dotSetupStatus: 'configured',
          dotSetupChecks: { mcpHttps: 'verified', workerRegistration: 'verified', workerPolling: 'verified' },
          dotWorkerSetup: { endpointUrl: 'https://worker-fixture.invalid/api/mcp/dot', oauthAuthorization: 'authorized',
            oauthPolling: 'recent', lastOAuthPollAt: enqueuedAt },
          ...(fresh && { dotPendingWork: {
            status: 'checked', hasMore: false, entries: [
              { enqueuedAt, kind: 'review', eligibility: 'eligible' },
              { enqueuedAt, kind: 'execute', eligibility: 'not_claimable' },
            ],
          } }),
        } satisfies AgentHealthResult });
      });
      await page.goto('/ai-agents');
      if (mobile) await page.getByRole('button', { name: 'Configuration', exact: true }).tap();
      await page.getByRole('button', { name: 'Expand dot configuration and models' }).click();
      const disclosures = mobile ? page.locator('details:visible')
        : page.getByTestId('ai-agents-configuration-pane').locator('details');
      const pending = disclosures.filter({ has: page.getByText('Pending work', { exact: true }) });
      await expect(pending.getByText('Not checked')).toBeVisible();
      const summary = pending.locator('summary');
      const connectedSummary = disclosures.locator('summary').filter({ hasText: /Connected Dots/ });
      const emailSummary = disclosures.locator('summary').filter({ hasText: /Email wake-up\s+Optional/ });
      const connected = connectedSummary.locator('..');
      const email = emailSummary.locator('..');
      await expect(connected).toHaveJSProperty('open', false);
      await expect(email).toHaveJSProperty('open', false);
      if (mobile) await summary.tap();
      else {
        await summary.focus();
        await page.keyboard.press('Enter');
      }
      const refresh = page.getByRole('button', { name: 'Refresh status' });
      await expect(pending.getByRole('button')).toHaveCount(0);
      await expect(refresh).toBeVisible();
      expect(healthChecks).toEqual(['ordinary']);
      expect(emailRequests).toEqual([]);
      if (mobile) await refresh.tap();
      else {
        await page.keyboard.press('Tab');
        await expect(refresh).toBeFocused();
        await page.keyboard.press('Enter');
      }
      await expect(pending.getByText('2 pending')).toBeVisible();
      await expect(pending.getByText('Awaiting pickup')).toBeVisible();
      await expect(pending.getByText('No eligible worker')).toBeVisible();
      await expect(pending.locator('time')).toHaveCount(2);
      expect(healthChecks).toEqual(['ordinary', 'fresh']);
      expect(await pending.evaluate(node => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1);

      // Both admin disclosures follow the shared status action. Neither loads
      // merely by visiting or refreshing work, nor does either open the other.
      await expect(connected).toHaveJSProperty('open', false);
      await expect(email).toHaveJSProperty('open', false);
      expect(emailRequests).toEqual([]);
      if (mobile) await connectedSummary.tap();
      else {
        await expect(refresh).toBeFocused();
        await page.keyboard.press('Tab');
        await expect(connectedSummary).toBeFocused();
        await page.keyboard.press('Tab');
        await expect(emailSummary).toBeFocused();
        await page.keyboard.press('Shift+Tab');
        await expect(connectedSummary).toBeFocused();
        await page.keyboard.press('Enter');
      }
      await expect(connected.getByText('No Dots connected.', { exact: false })).toBeVisible();
      await expect(email).toHaveJSProperty('open', false);
      expect(emailRequests).toEqual(['GET']);
      expect(healthChecks).toEqual(['ordinary', 'fresh']);
      expect(await connected.evaluate(node => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1);

      // Opening the optional email panel while Connections is still open uses
      // the shared settings snapshot; it must not start another queue read.
      if (mobile) await emailSummary.tap();
      else { await emailSummary.focus(); await page.keyboard.press('Enter'); }
      await expect(email.getByText('No SMTP sender configured on the server.')).toBeVisible();
      await expect(connected).toHaveJSProperty('open', true);
      expect(emailRequests).toEqual(['GET']);
      expect(healthChecks).toEqual(['ordinary', 'fresh']);
      expect(await email.evaluate(node => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1);

      // Once both panels close, reopening just email loads current settings;
      // there is still no queue poll or unnecessary connection disclosure.
      if (mobile) { await emailSummary.tap(); await connectedSummary.tap(); }
      else {
        await page.keyboard.press('Enter');
        await connectedSummary.focus(); await page.keyboard.press('Enter');
      }
      // Native details toggle events can be coalesced. Wait for both React panels
      // to close, not just for the browser to hide their content, before reopening.
      await expect(connected.getByText('No Dots connected.', { exact: false })).toHaveCount(0);
      await expect(email.getByText('No SMTP sender configured on the server.')).toHaveCount(0);
      expect(emailRequests).toEqual(['GET']);
      if (mobile) await emailSummary.tap();
      else {
        await page.keyboard.press('Tab'); await expect(emailSummary).toBeFocused(); await page.keyboard.press('Enter');
      }
      await expect(connected).toHaveJSProperty('open', false);
      await expect.poll(() => emailRequests).toEqual(['GET', 'GET']);
      await expect(email.getByText('No SMTP sender configured on the server.')).toBeVisible();
      expect(healthChecks).toEqual(['ordinary', 'fresh']);
    });
  });
}
