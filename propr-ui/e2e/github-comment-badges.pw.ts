import { expect, test } from '@playwright/test';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { githubTaskNavigationBlock } from '../../packages/shared/src/githubCommentBadges';

const assetDir = fileURLToPath(new URL('../../docs/static/img/github-comment-badges/', import.meta.url));
const assetRoot = 'https://raw.githubusercontent.com/integry/propr/main/docs/static/img/github-comment-badges/';

for (const width of [320, 1280]) {
  for (const colorScheme of ['light', 'dark'] as const) {
    test(`GitHub comment navigation badges at ${width}px in ${colorScheme} mode`, async ({ page }) => {
      await page.setViewportSize({ width, height: 600 });
      await page.emulateMedia({ colorScheme });
      await page.route(`${assetRoot}*.svg`, route => route.fulfill({ path: path.join(assetDir, path.basename(new URL(route.request().url()).pathname)), contentType: 'image/svg+xml' }));
      await page.route('https://propr.example/**', route => route.abort());
      const taskUrl = 'https://propr.example/tasks?task=fixture.1';
      // The exact production HTML badge is displayed with a synthetic GitHub
      // comment surface and a plain-text fallback link (no GitHub comment post).
      const review = githubTaskNavigationBlock(taskUrl, 'View Task Details', 'review');
      const progress = githubTaskNavigationBlock(taskUrl, 'View Task Progress');
      const rendered = (block: string, badgeFirst = false) => {
        const [text, badge] = block.split('\n\n');
        const link = /^\[([^\]]+)\]\(([^)]+)\)$/.exec(text)!;
        const fallback = `<p><a href="${link[2]}">${link[1]}</a></p>`;
        const themed = badge.replace('<picture>', '<themed-picture><picture>').replace('</picture>', '</picture></themed-picture>');
        return badgeFirst ? `${themed}${fallback}` : `${fallback}${themed}`;
      };
      await page.setContent(`<meta name="viewport" content="width=device-width,initial-scale=1"><style>body{margin:0;padding:16px;background:${colorScheme === 'dark' ? '#0d1117' : '#fff'};color:${colorScheme === 'dark' ? '#e6edf3' : '#24292f'};font:14px/1.5 Arial,sans-serif}article{padding:16px;border:1px solid ${colorScheme === 'dark' ? '#30363d' : '#d0d7de'};border-radius:6px;max-width:740px;margin:0 auto}p{margin:0 0 16px}a{color:${colorScheme === 'dark' ? '#58a6ff' : '#0969da'}}img{max-width:100%}</style><article><h2>AI Code Review</h2>${rendered(review, true)}<hr><h2>Task complete</h2>${rendered(progress)}</article>`);
      for (const [label, name] of [['View in ProPR', 'view-in-propr'], ['View task', 'view-task']] as const) {
        const link = page.getByRole('link', { name: label, exact: true });
        await expect(link).toHaveAttribute('href', taskUrl);
        const img = link.locator('img');
        await expect.poll(() => img.evaluate(image => (image as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);
        await expect.poll(() => img.evaluate(image => (image as HTMLImageElement).currentSrc)).toBe(`${assetRoot}${name}-${colorScheme}.svg`);
        const [imageBox, paragraphBox] = await Promise.all([img.boundingBox(), link.locator('..').boundingBox()]);
        expect(imageBox!.width).toBeGreaterThanOrEqual(108);
        expect(imageBox!.height).toBe(30);
        expect(Math.abs(imageBox!.x + imageBox!.width - paragraphBox!.x - paragraphBox!.width)).toBeLessThanOrEqual(1);
      }
      const reviewFallback = page.getByRole('link', { name: 'View Task Details' });
      await expect(reviewFallback).toHaveAttribute('href', taskUrl);
      expect((await page.getByRole('link', { name: 'View in ProPR', exact: true }).boundingBox())!.y).toBeLessThan((await reviewFallback.boundingBox())!.y);
      await expect(page.getByRole('link', { name: 'View Task Progress' })).toHaveAttribute('href', taskUrl);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
      const screenshot = test.info().outputPath('github-comment-badges.png');
      await page.screenshot({ path: screenshot });
      await test.info().attach('github-comment-badges', { path: screenshot, contentType: 'image/png' });
    });
  }
}

test('the existing text link still navigates when badge images cannot load', async ({ page }) => {
  const taskUrl = 'https://propr.example/tasks?task=fixture.2';
  await page.route(`${assetRoot}*.svg`, route => route.abort());
  await page.route(taskUrl, route => route.fulfill({ contentType: 'text/html', body: '<h1>Synthetic task page</h1>' }));
  const [text, badge] = githubTaskNavigationBlock(taskUrl, 'View Task Progress').split('\n\n');
  const [, label, href] = /^\[([^\]]+)\]\(([^)]+)\)$/.exec(text)!;
  await page.setContent(`<p><a href="${href}">${label}</a></p>${badge}`);
  const fallback = page.getByRole('link', { name: 'View Task Progress' });
  await expect(fallback).toBeVisible();
  await expect(fallback).toHaveAttribute('href', taskUrl);
  await fallback.click();
  await expect(page.getByRole('heading', { name: 'Synthetic task page' })).toBeVisible();
});
