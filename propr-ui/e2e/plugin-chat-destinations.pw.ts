import { expect, test } from '@playwright/test';
import type { ChatWebhookDestination } from '@propr/shared';
import { BASE, HEALTHY, installFixture, MANIFEST, NOW } from './plugins.fixture';

const providers = [
  { id: 'slack', name: 'Slack', secret: 'https://hooks.slack.com/services/TEST/ROUTED/synthetic-visible-only-while-editing' },
  { id: 'discord', name: 'Discord', secret: 'https://discord.com/api/webhooks/100/synthetic-visible-only-while-editing' },
  { id: 'teams', name: 'Microsoft Teams', secret: 'https://fixture.logic.azure.com/workflows/routed/invoke?sig=synthetic-visible-only-while-editing' },
];

for (const provider of providers) for (const width of [320, 390, 1440]) test(`${provider.name} webhooks can be added, routed, and removed at ${width}px`, async ({ page }) => {
  const { id, name, secret } = provider;
  const { hostname, pathname } = new URL(secret);
  const connections = ['default-webhook', 'webhook-2', 'webhook-3', 'webhook-4'].map((name, i) => ({
    type: 'token' as const, name, label: i ? `Webhook URL ${i + 1}` : 'Default webhook URL',
    secretUrl: { hosts: [hostname], pathPrefixes: [pathname.slice(0, pathname.lastIndexOf('/') + 1)] },
  }));
  await page.setViewportSize({ width, height: 900 });
  await installFixture(page, { installed: false, enabled: false, token: false, oauth: false, repositories: null, refuseUninstall: false });
  let destinations: ChatWebhookDestination[] = [];
  let mappings: Record<string, string> = { 'acme/legacy': 'webhook-2' };
  let calls = 0;
  const requests: string[] = [];
  await page.route('https://**', route => { requests.push(route.request().url()); return route.abort(); });
  const plugin = () => ({
    id, available: true, manifest: {
      ...MANIFEST, id, name, category: 'messaging', connections,
      settings: { type: 'object', required: [], properties: { repositoryDestinations: {
        type: 'object', label: 'Repository destinations', format: 'repository-map', additionalProperties: { type: 'string' },
      } } },
      contributes: { ...MANIFEST.contributes, commands: [], mcpServers: [], automationTemplates: [], skills: [] },
    },
    state: 'enabled', connections: connections.map(({ type, name, label }, i) => ({
      type, name, label, state: i < 2 ? 'connected' : 'not_connected', required: false,
    })),
    installation: { settings: { repositoryDestinations: mappings }, enabled: true, repositories: null, installedBy: '1042', installedAt: NOW, installedVersion: '1.0.0' },
    chatWebhookDestinations: { destinations, limit: 25 }, enableBlockers: [], pendingPermissions: [], pendingAcknowledgements: [], needsApproval: false, audit: [],
  });
  await page.route(`**${BASE}/${id}**`, async route => {
    const request = route.request();
    const suffix = new URL(request.url()).pathname.slice((BASE + '/' + id).length);
    if (suffix === '/activity') return route.fulfill({ json: { health: HEALTHY, deliveries: [] } });
    if (request.method() !== 'GET') expect(request.headers()['x-propr-plugins']).toBe('1');
    if (suffix === '/chat-destinations') {
      calls += 1;
      expect(request.postDataJSON()).toEqual({ name: 'Release notes', url: secret });
      if (calls === 1) return route.fulfill({ status: 400, json: { error: `Enter a valid HTTPS webhook URL on one of ${hostname}` } });
      destinations = [{ id: 'destination-111111111111111111111111', name: 'Release notes' }];
    }
    if (suffix === '/settings') mappings = request.postDataJSON().settings.repositoryDestinations;
    if (suffix.startsWith('/chat-destinations/')) destinations = destinations.filter(row => row.id !== suffix.split('/')[2]);
    return route.fulfill({ json: { plugin: plugin() } });
  });
  await page.goto(`/plugins/${id}`);
  const setup = page.getByRole('navigation', { name: 'Setup progress' });
  await setup.getByRole('button', { name: /^2\. Connect/i }).click();
  const area = page.getByRole('region', { name: 'Additional webhook URLs' });
  const add = area.getByRole('button', { name: 'Add webhook URL' });
  await expect(page.getByText('Webhook URL 2', { exact: true })).toBeVisible();
  await expect(page.getByText('Webhook URL 3', { exact: true })).toHaveCount(0);
  await expect(area.getByText('No additional webhook URLs.')).toBeVisible();
  await add.press('Enter');
  const form = area.getByRole('form', { name: 'Add webhook destination' });
  await expect(form.getByLabel('Destination name')).toBeFocused();
  await form.getByLabel('Destination name').fill('Release notes');
  await form.getByLabel('Webhook URL', { exact: true }).fill(secret);
  await expect(form.getByLabel('Webhook URL', { exact: true })).toHaveAttribute('type', 'password');
  await form.getByRole('button', { name: 'Save destination' }).click();
  await expect(area.getByRole('alert')).toHaveText(/Enter a valid HTTPS webhook URL/);
  await form.getByRole('button', { name: 'Save destination' }).click();
  await expect(area.getByRole('listitem')).toContainText('Release notes');
  await expect(add).toBeFocused();
  await expect(area).not.toContainText(secret);
  expect(await page.locator('html').evaluate(node => node.scrollWidth)).toBeLessThanOrEqual(width);
  if (process.env.PROPR_CHAT_PREVIEW_DIR) await area.screenshot({ path: `${process.env.PROPR_CHAT_PREVIEW_DIR}/chat-destinations-${id}-${width}.png`, animations: 'disabled' });

  await setup.getByRole('button', { name: /^3\. Configure/i }).click();
  const settings = page.getByRole('form', { name: 'Plugin settings' });
  const legacy = settings.getByRole('combobox', { name: 'Repository destinations: value for repository 1' });
  await expect(legacy).toHaveValue('webhook-2');
  await settings.getByRole('button', { name: 'Add repository to Repository destinations' }).click();
  await settings.getByLabel('Repository destinations: repository 2', { exact: true }).fill('acme/ops');
  const named = settings.getByRole('combobox', { name: 'Repository destinations: value for repository 2' });
  await named.selectOption({ label: 'Release notes' });
  await settings.getByRole('button', { name: 'Save settings' }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Settings saved.' })).toBeVisible();
  expect(mappings).toEqual({ 'acme/legacy': 'webhook-2', 'acme/ops': 'destination-111111111111111111111111' });

  await area.getByRole('button', { name: 'Remove Release notes' }).click();
  const confirm = area.getByRole('group', { name: 'Remove Release notes?' });
  await expect(confirm.getByText(/stops deliveries for 1 mapped repository/)).toBeVisible();
  await expect(confirm.getByRole('button', { name: 'Confirm removal' })).toBeFocused();
  await confirm.getByRole('button', { name: 'Confirm removal' }).press('Enter');
  await expect(area.getByText('No additional webhook URLs.')).toBeVisible();
  await expect(named).toHaveValue('destination-111111111111111111111111');
  await expect(named.getByRole('option', { name: 'Unavailable destination' })).toBeDisabled();
  await named.selectOption('none');
  await settings.getByRole('button', { name: 'Save settings' }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Settings saved.' })).toBeVisible();
  expect(mappings).toEqual({ 'acme/legacy': 'webhook-2', 'acme/ops': 'none' });
  expect(requests).toEqual([]);
});
