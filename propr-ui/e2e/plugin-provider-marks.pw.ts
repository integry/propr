import { expect, test } from '@playwright/test';
import { BASE, capture, installFixture, MANIFEST, otherView } from './plugins.fixture';

const providers = [
  ['discord', 'Discord', 'messaging', true],
  ['jira', 'Jira Cloud', 'issue-tracking', true],
  ['linear', 'Linear', 'issue-tracking', true],
  ['sentry', 'Sentry', 'observability', true],
  ['vercel', 'Vercel', 'deployment', true],
  ['slack', 'Slack', 'messaging', false],
  ['teams', 'Microsoft Teams', 'messaging', false],
  ['notion', 'Notion', 'context', false],
  ['cloudflare', 'Cloudflare', 'deployment', false],
  ['webhooks', 'Outbound Webhooks', 'other', false],
] as const;
const plugins = providers.map(([id, name, category]) => otherView({ id, name, category, description: MANIFEST.description }, false));

for (const width of [320, 390, 690, 1440]) {
  test(`provider marks and categories fit at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await installFixture(page, { installed: false, enabled: false, token: false, oauth: false, repositories: null, refuseUninstall: false });
    await page.route(`**${BASE}`, route => route.fulfill({ json: { plugins } }));
    for (const id of ['vercel', 'sentry']) {
      const fixture = plugins.find(plugin => plugin.id === id);
      await page.route(`**${BASE}/${id}`, route => route.fulfill({ json: { plugin: { ...fixture, audit: [] } } }));
    }
    const remoteImages: string[] = [];
    page.on('request', request => {
      if (request.resourceType() === 'image' && /^https?:/.test(request.url()) && !request.url().startsWith('http://127.0.0.1:4173/')) remoteImages.push(request.url());
    });
    await page.goto('/plugins');
    const cards = page.getByTestId('plugin-card');
    await expect(cards).toHaveCount(providers.length);
    for (const [index, [id, name, , branded]] of providers.entries()) {
      const card = cards.nth(index);
      const link = card.getByRole('link', { name: `${name}: open` });
      const mark = card.getByTestId('plugin-mark');
      const category = card.getByTestId('plugin-category');
      const state = card.getByTestId('plugin-state');
      await expect(link).toBeVisible();
      await expect(state).toHaveText('Not installed');
      await expect(category.locator('svg')).toHaveAttribute('aria-hidden', 'true');
      if (branded) {
        await expect(mark).toHaveAttribute('data-brand', id);
        await expect.poll(() => mark.locator('img').evaluate(image => (image as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);
      } else {
        await expect(mark.locator('img')).toHaveCount(0);
      }
      const [bounds, markBox, categoryBox, stateBox] = await Promise.all([card.boundingBox(), mark.boundingBox(), category.boundingBox(), state.boundingBox()]);
      for (const box of [markBox!, categoryBox!, stateBox!]) {
        expect(box.x).toBeGreaterThanOrEqual(bounds!.x);
        expect(box.x + box.width).toBeLessThanOrEqual(bounds!.x + bounds!.width + 1);
      }
      expect(markBox!.x + markBox!.width).toBeLessThan(categoryBox!.x);
    }
    await capture(page, `plugin-provider-marks-${width}`);
    await expect(page.getByText(/^Vercel, the Vercel design,/)).toBeVisible();
    await page.getByRole('link', { name: 'Vercel: open' }).click();
    await expect(page.getByRole('heading', { level: 1, name: /Vercel/ })).toBeVisible();
    await expect(page.getByTestId('plugin-mark')).toHaveAttribute('data-brand', 'vercel');
    await expect(page.getByText(/^Vercel, the Vercel design,/)).toBeVisible();
    await expect(page.getByTestId('plugin-category')).toHaveText('Deployment');
    await page.getByRole('link', { name: 'All plugins' }).click();
    await page.getByRole('link', { name: 'Sentry: open' }).click();
    await expect(page.getByRole('heading', { level: 1, name: /Sentry/ })).toBeVisible();
    await expect(page.getByTestId('plugin-mark')).toHaveAttribute('data-brand', 'sentry');
    await expect.poll(() => page.getByTestId('plugin-mark').locator('img').evaluate(img => (img as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);
    await expect(page.getByTestId('plugin-category')).toHaveText('Observability');
    await expect(page.getByText(/^Vercel, the Vercel design,/)).toHaveCount(0);
    expect(remoteImages).toEqual([]);
  });
}
