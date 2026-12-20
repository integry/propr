import { expect, test } from '@playwright/test';
import type { OutboundWebhookEndpoint, OutboundWebhookEndpointInput } from '@propr/shared';
import { BASE, HEALTHY, installFixture, MANIFEST, NOW } from './plugins.fixture';

const eventOptions = ['pull_request.opened', 'pull_request.merged', 'task.failed'];
const secret = 'fixture-signing-value-only-0123456789';
const endpointUrl = (i: number) => 'https://hooks.example.test/propr-' + i;

for (const width of [320, 1440]) {
  test('outbound webhook endpoints can be added, edited and removed at ' + width + 'px', async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await installFixture(page, { installed: false, enabled: false, token: false, oauth: false, repositories: null, refuseUninstall: false });
    let installed = false, enabled = false, serial = 0;
    let endpoints: OutboundWebhookEndpoint[] = [];
    const saves: OutboundWebhookEndpointInput[] = [];
    const plugin = () => ({
      id: 'webhooks', available: true, manifest: {
        ...MANIFEST, id: 'webhooks', name: 'Outbound webhooks', connections: [],
        contributes: { ...MANIFEST.contributes, commands: [], mcpServers: [], automationTemplates: [], skills: [],
          subscriptions: eventOptions.map(on => ({ on, handler: 'deliver' })) },
        settings: { type: 'object', properties: { target1Url: { type: 'string', label: 'Target 1 URL' } }, required: ['target1Url'] },
      },
      state: enabled ? 'enabled' : installed ? 'installed' : 'available', connections: [],
      installation: installed ? { settings: {}, enabled, repositories: null, installedBy: '1042', installedAt: NOW, installedVersion: '1.1.0' } : null,
      ...(installed && { outboundWebhookEndpoints: { endpoints, limit: 8, eventOptions } }),
      enableBlockers: endpoints.length ? [] : ['Add an HTTPS endpoint with a signing secret before enabling Outbound webhooks'],
      pendingPermissions: [], pendingAcknowledgements: [], needsApproval: false, audit: [],
    });
    await page.route('**' + BASE + '/webhooks**', async route => {
      const request = route.request();
      const path = new URL(request.url()).pathname.slice((BASE + '/webhooks').length);
      const method = request.method();
      if (path === '/activity') return route.fulfill({ json: { health: HEALTHY, deliveries: [] } });
      if (method !== 'GET') expect(request.headers()['x-propr-plugins']).toBe('1');
      if (path === '/install') installed = true;
      if (path === '/enabled') enabled = request.postDataJSON().enabled;
      if (path === '/outbound-endpoints' || path.startsWith('/outbound-endpoints/')) {
        const id = path.split('/')[2];
        if (method === 'DELETE') endpoints = endpoints.filter(row => row.id !== id);
        else {
          const values = request.postDataJSON() as OutboundWebhookEndpointInput;
          saves.push({ ...values });
          const { signingSecret, ...settings } = values;
          if (method === 'POST') endpoints.push({ id: 'destination-' + String(++serial).padStart(24, '0'), ...settings, hasSigningSecret: Boolean(signingSecret) });
          else endpoints = endpoints.map(row => row.id === id ? { ...row, ...settings } : row);
        }
      }
      return route.fulfill({ json: { plugin: plugin() } });
    });
    await page.goto('/plugins/webhooks');
    await page.getByRole('button', { name: 'Install', exact: true }).click();
    const area = page.getByRole('region', { name: 'Webhook endpoints', exact: true });
    const plus = area.getByRole('button', { name: 'Add endpoint', exact: true });
    await expect(area.getByText('No endpoints yet.', { exact: false })).toBeVisible();
    await expect(page.getByText('Target 1 URL')).toHaveCount(0);
    for (const i of [1, 2]) {
      await plus.click();
      const form = area.getByRole('form', { name: 'Add endpoint' });
      await expect(form.getByLabel('Endpoint URL')).toBeFocused();
      await form.getByLabel('Endpoint URL').fill(endpointUrl(i));
      await form.getByLabel('Signing secret', { exact: true }).fill(secret);
      if (i === 2) {
        await form.getByRole('checkbox', { name: 'task.failed' }).uncheck();
        await form.getByRole('checkbox', { name: 'integry/propr', exact: true }).check();
        if (process.env.PROPR_OUTBOUND_PREVIEW_DIR) {
          await form.screenshot({ path: process.env.PROPR_OUTBOUND_PREVIEW_DIR + '/outbound-form-' + width + '.png', animations: 'disabled' });
        }
      }
      await form.getByRole('button', { name: 'Add endpoint' }).click();
      await expect(area.getByText(endpointUrl(i), { exact: true })).toBeVisible();
      await expect(plus).toBeFocused();
    }
    await expect(area.getByRole('listitem')).toHaveCount(2);
    await expect(area.getByText('2 events · 1 repository')).toBeVisible();
    expect(saves[1].repositories).toEqual(['integry/propr']);
    expect(saves[1].events).toEqual(['pull_request.opened', 'pull_request.merged']);
    await page.getByRole('checkbox', { name: /^Turn the plugin on/ }).check();
    await expect(page.getByText('Enabled', { exact: true })).toBeVisible();
    await expect(area.getByRole('listitem')).toHaveCount(2);
    await area.getByRole('button', { name: 'Edit ' + endpointUrl(1), exact: true }).click();
    const edit = area.getByRole('form', { name: 'Edit endpoint' });
    await expect(edit.getByLabel('Replace signing secret')).toHaveValue('');
    await edit.getByLabel('Endpoint URL').fill(endpointUrl(3));
    await edit.getByRole('button', { name: 'Save changes', exact: true }).click();
    await expect(area.getByText(endpointUrl(3), { exact: true })).toBeVisible();
    expect(saves[2].signingSecret).toBeUndefined();
    await expect(area).not.toContainText(secret);
    const dimensions = await page.locator('body').evaluate(body => ({ scroll: body.scrollWidth, viewport: window.innerWidth }));
    expect(dimensions.scroll).toBeLessThanOrEqual(dimensions.viewport);
    if (process.env.PROPR_OUTBOUND_PREVIEW_DIR) {
      await area.screenshot({ path: process.env.PROPR_OUTBOUND_PREVIEW_DIR + '/outbound-' + width + '.png', animations: 'disabled' });
    }
    const remove = area.getByRole('button', { name: 'Remove ' + endpointUrl(3), exact: true });
    await remove.click();
    const confirm = area.getByRole('group', { name: 'Confirm endpoint removal' });
    await confirm.getByRole('button', { name: 'Cancel' }).click();
    await expect(remove).toBeFocused();
    await remove.click();
    await confirm.getByRole('button', { name: 'Remove endpoint' }).click();
    await expect(area.getByRole('listitem')).toHaveCount(1);
    await expect(area.getByText(endpointUrl(2), { exact: true })).toBeVisible();
    expect(endpoints).toHaveLength(1);
  });
}
