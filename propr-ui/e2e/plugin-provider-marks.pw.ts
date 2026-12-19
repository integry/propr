import { expect, test } from '@playwright/test';
import { BASE, capture, installFixture, MANIFEST, otherView } from './plugins.fixture';

const providers = [
  ['webhooks', 'Outbound Webhooks', 'other', null],
  ['slack', 'Slack', 'messaging', /^Slack is a trademark and service mark/],
  ['discord', 'Discord', 'messaging', null],
  ['teams', 'Microsoft Teams', 'messaging', /^Microsoft and Microsoft Teams/],
  ['linear', 'Linear', 'issue-tracking', null],
  ['jira', 'Jira Cloud', 'issue-tracking', null],
  ['sentry', 'Sentry', 'observability', null],
  ['notion', 'Notion', 'context', /^Notion and the Notion logo/],
  ['cloudflare', 'Cloudflare', 'deployment', /^Cloudflare and the Cloudflare logo/],
  ['vercel', 'Vercel', 'deployment', /^Vercel, the Vercel design,/],
] as const;
const plugins = providers.map(([id, name, category]) => otherView({ id, name, category, description: MANIFEST.description }, false));

for (const width of [320, 390, 690, 1440]) {
  test(`provider brand artwork and category labels fit at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await installFixture(page, { installed: false, enabled: false, token: false, oauth: false, repositories: null, refuseUninstall: false });
    await page.route(`**${BASE}`, route => route.fulfill({ json: { plugins } }));
    for (const fixture of plugins) {
      await page.route(`**${BASE}/${fixture.id}`, route => route.fulfill({ json: { plugin: { ...fixture, audit: [] } } }));
    }
    const remoteImages: string[] = [];
    page.on('request', request => {
      if (request.resourceType() === 'image' && /^https?:/.test(request.url()) && !request.url().startsWith('http://127.0.0.1:4173/')) remoteImages.push(request.url());
    });
    await page.goto('/plugins');
    const cards = page.getByTestId('plugin-card');
    await expect(cards).toHaveCount(providers.length);
    for (const [index, [id, name, , notice]] of providers.entries()) {
      const card = cards.nth(index);
      const link = card.getByRole('link', { name: `${name}: open` });
      const mark = card.getByTestId('plugin-mark');
      const category = card.getByTestId('plugin-category');
      const state = card.getByTestId('plugin-state');
      await expect(link).toBeVisible();
      await expect(state).toHaveText('Not installed');
      await expect(category.locator('svg')).toHaveAttribute('aria-hidden', 'true');
      let artwork = mark;
      if (id === 'notion') {
        artwork = card.getByRole('img', { name: 'Made for Notion' });
        await expect(mark).toHaveCount(0);
        await expect.poll(() => artwork.evaluate(image => (image as HTMLImageElement).naturalWidth)).toBe(528);
      } else if (id === 'webhooks') {
        await expect(mark.locator('img')).toHaveCount(0);
      } else {
        await expect(mark).toHaveAttribute('data-brand', id);
        await expect.poll(() => mark.locator('img').evaluate(image => (image as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);
      }
      if (notice) await expect(page.getByText(notice)).toHaveCount(1);
      const [bounds, artBox, categoryBox, stateBox] = await Promise.all([card.boundingBox(), artwork.boundingBox(), category.boundingBox(), state.boundingBox()]);
      for (const box of [artBox!, categoryBox!, stateBox!]) {
        expect(box.x).toBeGreaterThanOrEqual(bounds!.x);
        expect(box.x + box.width).toBeLessThanOrEqual(bounds!.x + bounds!.width + 1);
      }
      if (id === 'notion') {
        expect(artBox!.y).toBeGreaterThan(categoryBox!.y + categoryBox!.height);
        expect(artBox!.width / artBox!.height).toBeCloseTo(528 / 240, 2);
      } else {
        expect(artBox!.x + artBox!.width).toBeLessThan(categoryBox!.x);
      }
    }
    expect(await page.locator('html').evaluate(el => el.scrollWidth)).toBeLessThanOrEqual(width);
    await capture(page, `plugin-provider-marks-${width}`);
    for (const [id, name, , notice] of providers) {
      const target = page.getByRole('link', { name: `${name}: open` });
      await target.click();
      await expect(page.getByRole('heading', { level: 1, name: new RegExp(name) })).toBeVisible();
      const mark = page.getByTestId('plugin-mark');
      if (id === 'notion') {
        await expect(mark).toHaveCount(0);
        const badge = page.getByRole('img', { name: 'Made for Notion' });
        await expect(badge).toHaveCount(1);
        await expect.poll(() => badge.evaluate(image => (image as HTMLImageElement).naturalWidth)).toBe(528);
        await capture(page, `plugin-notion-mark-${width}`);
      } else if (id !== 'webhooks') {
        await expect(mark).toHaveAttribute('data-brand', id);
        await expect.poll(() => mark.locator('img').evaluate(image => (image as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);
      }
      for (const [, , , candidate] of providers) {
        if (candidate) await expect(page.getByText(candidate)).toHaveCount(candidate === notice ? 1 : 0);
      }
      await page.getByRole('link', { name: 'All plugins' }).click();
    }
    await page.getByLabel('Search by name').fill('webhooks');
    await expect(cards).toHaveCount(1);
    for (const [, , , notice] of providers) {
      if (notice) await expect(page.getByText(notice)).toHaveCount(0);
    }
    expect(remoteImages).toEqual([]);
  });
}
