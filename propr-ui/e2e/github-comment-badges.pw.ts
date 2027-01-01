import { expect, test } from '@playwright/test';
import { micromark } from 'micromark';
import { gfm, gfmHtml } from 'micromark-extension-gfm';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { normalFailureHandoffMarkers } from '../../src/jobs/followupHandoffMarker';
import { buildFollowupFailureCommentBody } from '../../src/jobs/prCommentFailureComment';
import { withGithubTaskBadge } from '../../packages/shared/src/githubCommentBadges';

const assetDir = fileURLToPath(new URL('../../docs/static/img/github-comment-badges/', import.meta.url));
const assetRoot = 'https://raw.githubusercontent.com/integry/propr/main/docs/static/img/github-comment-badges/';
const task = buildFollowupFailureCommentBody({
  handoffMarkers: normalFailureHandoffMarkers({ repository: 'acme/widgets', pull_request: 7, incarnation: 'fixture' }),
  publicationStatus: 'Implementation destination: [continuation PR #38](https://github.com/acme/widgets/pull/38). Original discussion: https://github.com/acme/widgets/pull/7.',
  authorsText: '@octo', errorMessage: 'Build failed', comments: [], taskId: 'fixture.1',
});
const reviewUrl = 'https://propr.example/tasks/review';
const review = withGithubTaskBadge('## 🔍 AI Code Review — Claude Opus 5.5', reviewUrl, 'review') + '\n\nReview summary.';
const statusUrl = 'https://propr.example/tasks/review-status';
const status = withGithubTaskBadge('⚠️ **AI Code Review Complete** requested by @octo', statusUrl, 'review') + '\n\nPosted 1 review, 1 failed.';
// GitHub's /markdown renderer retains the inline link/image and wraps picture
// in themed-picture. Reproduce that wrapper and its public Markdown spacing
// here so this regression does not rely on a remote render service.
const html = (markdown: string) => micromark(markdown, { allowDangerousHtml: true, extensions: [gfm()], htmlExtensions: [gfmHtml()] })
  .replace(/<picture>/g, '<themed-picture data-catalyst-inline="true"><picture>')
  .replace(/<\/picture>/g, '</picture></themed-picture>');

for (const width of [320, 1280]) {
  for (const colorScheme of ['light', 'dark'] as const) {
    test(`GitHub comment actions at ${width}px in ${colorScheme} mode`, async ({ page }) => {
      await page.setViewportSize({ width, height: 820 });
      await page.emulateMedia({ colorScheme });
      await page.route(`${assetRoot}*.svg`, route => route.fulfill({ path: path.join(assetDir, path.basename(new URL(route.request().url()).pathname)), contentType: 'image/svg+xml' }));
      // Real comment Markdown rendered in a local GFM surface. No GitHub post.
      await page.setContent(`<meta name="viewport" content="width=device-width,initial-scale=1"><style>body{margin:0;padding:16px;background:${colorScheme === 'dark' ? '#0d1117' : '#fff'};color:${colorScheme === 'dark' ? '#e6edf3' : '#24292f'};font:16px/1.5 Arial,sans-serif}article{padding:16px;border:1px solid #888;border-radius:6px;max-width:740px;margin:0 auto 16px;display:flow-root}p,h2{margin:0 0 16px}h2{font-size:1.5em;line-height:1.25;border-bottom:1px solid #888;padding-bottom:.3em}a{color:inherit}.markdown-body img{max-width:100%;box-sizing:content-box}.markdown-body img[align=right]{padding-left:20px}</style><article class="markdown-body" data-variant="review">${html(review)}</article><article class="markdown-body" data-variant="status">${html(status)}</article><article class="markdown-body" data-variant="followup">${html(task)}</article>`);
      for (const [variant, label, name] of [['review', 'View in ProPR', 'view-in-propr'], ['status', 'View in ProPR', 'view-in-propr'], ['followup', 'View task', 'view-task']] as const) {
        const article = page.locator(`article[data-variant="${variant}"]`);
        const link = article.getByRole('link', { name: label, exact: true });
        const heading = article.locator(':scope > :first-child');
        await expect(heading.getByRole('link', { name: label })).toHaveCount(1);
        await expect(article.locator(`a[href="${await link.getAttribute('href')}"]`)).toHaveCount(1);
        if (label === 'View task') {
          const destination = article.getByRole('link', { name: 'continuation PR #38' });
          await expect(destination).toHaveAttribute('href', 'https://github.com/acme/widgets/pull/38');
          expect((await destination.boundingBox())!.y).toBeGreaterThan((await link.boundingBox())!.y);
          await expect(article.getByRole('link', { name: 'https://github.com/acme/widgets/pull/7' })).toBeVisible();
        } else await expect(article.getByRole('link')).toHaveCount(1);
        const img = link.locator('img');
        await expect.poll(() => img.evaluate(el => (el as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);
        await expect.poll(() => img.evaluate(el => (el as HTMLImageElement).currentSrc)).toBe(`${assetRoot}${name}-${colorScheme}.svg`);
        const [box, title] = await Promise.all([img.boundingBox(), heading.boundingBox()]);
        expect(box!.height).toBe(30);
        expect(Math.abs(box!.x + box!.width - title!.x - title!.width)).toBeLessThanOrEqual(1);
        if (width === 1280) expect(Math.abs(box!.y - title!.y)).toBeLessThanOrEqual(1);
      }
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
      const screenshot = test.info().outputPath('github-comment-badges.png');
      await page.screenshot({ path: screenshot });
      await test.info().attach('github-comment-badges', { path: screenshot, contentType: 'image/png' });
    });
  }
}

test('the single named link remains usable when badge images cannot load', async ({ page }) => {
  await page.route(`${assetRoot}*.svg`, route => route.abort());
  await page.route(reviewUrl, route => route.fulfill({ contentType: 'text/html', body: '<h1>Synthetic task page</h1>' }));
  await page.setContent(html(review));
  const link = page.getByRole('link', { name: 'View in ProPR', exact: true });
  await expect(link).toHaveAttribute('href', reviewUrl);
  await page.keyboard.press('Tab');
  await expect(link).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('heading', { name: 'Synthetic task page' })).toBeVisible();
});
