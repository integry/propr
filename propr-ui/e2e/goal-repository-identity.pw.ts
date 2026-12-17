import { fixture as taskFixture, tasks } from './task-list-desktop.fixture';
import { expect, test, type Browser, type Locator, type Page } from '@playwright/test';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';

// A completed goal's primary repository identity must read in full on the narrowest phones: at 320px
// the one-line chip was wider than its column, clipped by an ancestor while the document reported no
// overflow. The shared repository chip shows the short name (owner in the tooltip); on a phone that name
// wraps instead of truncating, and desktop keeps the compact one-line chip.

const timestamp = '2026-10-22T23:00:00.000Z';
const requester = { id: '583231', login: 'octocat', displayName: 'The Octocat', avatarUrl: null };

const repositories = {
  reported: 'propr-ultrafix/propr-desktop-acceptance-20260909',
  long: 'very-long-organisation-name-for-acceptance/an-extremely-long-repository-name-without-any-natural-breaks',
};

const goal = (repository: string) => ({
  id: 'goal-1', owner: requester.id, createdBy: requester, repository,
  title: 'Add the requested four-line Markdown file',
  objective: 'Add exactly the requested four lines to notes.md and open a draft PR.',
  launchStrategy: 'direct', initialPrompt: '/goal Add notes', attachments: [],
  baseBranch: null, branchName: 'goal/notes',
  agent: { id: 'agent-1', alias: 'codex', type: 'codex' },
  requestedModel: 'gpt-6-astra', effectiveModel: 'gpt-6-astra',
  maxParallelTasks: 3, ultrafix: true, desiredState: 'running', resultState: 'completed',
  failureReason: null, pausePending: false,
  control: { requestGeneration: 0, acknowledgedGeneration: 0, pending: false },
  taskId: 'goal-task-1', sessionId: 'thread-1', conversationId: null,
  finalPr: { number: 8, url: `https://github.com/${repository}/pull/8` },
  checkpoint: null, artifacts: [],
  artifactStats: { issues: 0, openIssues: 0, pullRequests: 1, openPullRequests: 1 },
  liveSummary: { currentTask: null, todos: [], tokenUsage: { input_tokens: 1200, output_tokens: 400 }, nativeGoal: null },
  taskState: 'completed', createdAt: timestamp, updatedAt: timestamp,
  startedAt: timestamp, pausedAt: null, completedAt: timestamp,
  elapsedMs: 66_000, activeMs: 66_000, pausedMs: 0,
});

async function stub(page: Page, repository: string, options: { native?: boolean; rootFontPx?: number } = {}) {
  if (options.native) await page.addInitScript(() => {
    const profile = { id: 'layout-fixture', name: 'Preview workspace', kind: 'remote' as const, baseUrl: 'https://fixture.example.test' };
    window.__PROPR_DESKTOP__ = {
      isDesktop: true, platform: 'linux',
      app: { onDeepLink: () => () => undefined },
      profiles: { list: async () => [profile], getActiveId: async () => profile.id, setActiveId: async () => undefined, save: async () => undefined, remove: async () => undefined },
      connection: { probe: async () => ({ status: 'ready' }) },
      authentication: { authenticate: async () => undefined },
      discovery: { supported: false, discover: async () => [] },
      localSetup: { supported: false, setup: async () => profile },
      externalBrowser: { open: async () => undefined },
    };
  });
  if (options.rootFontPx) await page.addInitScript(px => {
    document.addEventListener('DOMContentLoaded', () => { document.documentElement.style.fontSize = `${px}px`; });
  }, options.rootFontPx);
  await page.clock.install({ time: Date.parse(timestamp) + 120_000 });
  await page.routeWebSocket('**/socket.io/**', socket => socket.close());
  await page.route('**/api/**', route => {
    const { pathname } = new URL(route.request().url());
    const responses: Record<string, unknown> = {
      '/api/auth/demo-mode': { demoMode: false },
      '/api/auth/user': {
        id: 'user-1', login: 'octocat', username: 'octocat', displayName: 'The Octocat',
        email: null, avatarUrl: null, role: 'admin', permissions: [], authorizationSource: 'local',
      },
      '/api/instance/catalog': {
        agents: [{ id: 'agent-1', alias: 'codex', type: 'codex', enabled: true, models: ['gpt-6-astra'], defaultModel: 'gpt-6-astra' }],
        repositories: [{ name: repository, enabled: true }],
      },
      '/api/goals': { goals: [goal(repository)] },
      '/api/goals/goal-1': { goal: goal(repository) },
      '/api/task/goal-task-1/live-details': { events: [], todos: [], currentTask: null, tokenUsage: null },
      '/api/tasks': { tasks: [], total: 0 },
      '/api/notifications/unread-count': { unreadCount: 0 },
      '/api/notifications/preferences': { preferences: {}, quietHours: { start: null, end: null, timezone: 'UTC' }, badgeEnabled: false },
    };
    if (pathname in responses) return route.fulfill({ json: responses[pathname] });
    return route.fulfill({ status: 503, json: { error: 'Unavailable in goal repository identity fixture' } });
  });
}

const capture = async (page: Page, name: string) => {
  if (!process.env.PROPR_CAPTURE_PREVIEWS) return;
  const directory = path.resolve('../.propr/previews');
  await mkdir(directory, { recursive: true });
  await page.locator('header').filter({ has: page.getByRole('link', { name: '← All goals' }) })
    .screenshot({ animations: 'disabled', path: path.join(directory, `${name}.png`) });
};

/** The rendered geometry of every line of the chip's text, and of every ancestor that could clip it. */
const chipGeometry = (chip: Locator) => chip.evaluate(element => {
  const box = (rect: DOMRect) => ({ left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom });
  // Visible text only: each text node's line boxes, skipping the screen-reader-only slash.
  const lines: Array<ReturnType<typeof box>> = [];
  const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
  for (let text = walker.nextNode(); text; text = walker.nextNode()) {
    if (getComputedStyle(text.parentElement!).position === 'absolute') continue;
    const range = document.createRange();
    range.selectNodeContents(text);
    lines.push(...Array.from(range.getClientRects()).filter(rect => rect.width > 0).map(box));
  }
  const clippers: Array<ReturnType<typeof box>> = [];
  for (let node = element.parentElement; node; node = node.parentElement) {
    const style = getComputedStyle(node);
    if (style.overflowX !== 'visible' || style.overflowY !== 'visible') clippers.push(box(node.getBoundingClientRect()));
  }
  const textParts = Array.from(element.querySelectorAll<HTMLElement>('[data-testid^="repository-chip-"]'))
    .map(part => ({ id: part.dataset.testid!, clientWidth: part.clientWidth, scrollWidth: part.scrollWidth, ...box(part.getBoundingClientRect()) }));
  return { chip: box(element.getBoundingClientRect()), lines, clippers, textParts, innerText: (element as HTMLElement).innerText, viewport: window.innerWidth };
});

async function expectReadableIdentity(page: Page, repository: string, { stacked }: { stacked: boolean }) {
  const header = page.locator('header').filter({ has: page.getByRole('link', { name: '← All goals' }) });
  const chip = header.getByTestId('repository-chip');
  const name = repository.slice(repository.lastIndexOf('/') + 1);
  await expect(chip).toHaveText(name);
  await expect(chip).toHaveAttribute('title', repository);
  const geometry = await chipGeometry(chip);
  const content = (await header.locator('> div').boundingBox())!;
  const inside = (rect: { left: number; right: number }, bounds: { left: number; right: number }) => {
    expect(rect.left).toBeGreaterThanOrEqual(bounds.left - 0.5);
    expect(rect.right).toBeLessThanOrEqual(bounds.right + 0.5);
  };
  // The chip and every line of its text sit inside the header content, the viewport and every clipping ancestor.
  const bounds = [{ left: content.x, right: content.x + content.width }, { left: 0, right: geometry.viewport }, ...geometry.clippers];
  for (const rect of [geometry.chip, ...geometry.lines]) for (const bound of bounds) inside(rect, bound);
  for (const part of geometry.textParts) expect(part.scrollWidth).toBeLessThanOrEqual(part.clientWidth);
  if (stacked) {
    // Nothing hidden behind an ellipsis: the visible text is the whole name, wrapped as needed.
    expect(geometry.innerText.replace(/\s+/g, '')).toBe(name);
  } else {
    // Desktop keeps the compact one-line chip.
    expect(geometry.innerText).toBe(name);
    expect(new Set(geometry.lines.map(line => Math.round(line.top))).size).toBe(1);
  }
  return geometry;
}

async function expectHeaderControls(page: Page, repository: string) {
  const viewport = page.viewportSize()!.width;
  await expect(page.getByTitle('Model: GPT-6 Astra')).toBeVisible();
  await expect(page.getByTitle('Elapsed time')).toHaveText('1m 6s');
  await expect(page.getByRole('button', { name: 'Continue goal', exact: true })).toBeEnabled();
  await expect(page.getByRole('textbox', { name: 'Instructions for the continued goal' })).toBeEditable();
  await expect(page.locator('header').getByRole('group', { name: 'Created by @octocat', exact: true })).toBeVisible();
  const openPr = page.getByRole('link', { name: /Open draft PR/ });
  await expect(openPr).toHaveAttribute('href', `https://github.com/${repository}/pull/8`);
  const menu = page.getByLabel('More goal actions');
  for (const control of [openPr, menu]) {
    const box = (await control.boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(viewport);
  }
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
}

const openGoal = async (page: Page) => {
  await page.goto('/goals/goal-1');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Add the requested four-line Markdown file');
};

for (const [label, repository] of Object.entries(repositories)) {
  for (const width of [320, 390]) {
    test(`${label} repository identity reads in full at ${width}px`, async ({ page }) => {
      await page.setViewportSize({ width, height: 760 });
      await stub(page, repository);
      await openGoal(page);
      await expectReadableIdentity(page, repository, { stacked: true });
      await expectHeaderControls(page, repository);
      await capture(page, `goal-identity-${label}-${width}`);
    });
  }

  for (const rootFontPx of [24, 32]) {
    test(`${label} repository identity reads in full with ${rootFontPx}px root text at 320px`, async ({ page }) => {
      await page.setViewportSize({ width: 320, height: 760 });
      await stub(page, repository, { rootFontPx });
      await openGoal(page);
      const geometry = await expectReadableIdentity(page, repository, { stacked: true });
      // The slug scales with the reader's text size instead of staying a fixed 12px.
      expect(await page.getByTestId('repository-chip-name').evaluate(node => parseFloat(getComputedStyle(node).fontSize))).toBe(rootFontPx * 0.75);
      expect(geometry.lines.length).toBeGreaterThan(1);
      await expectHeaderControls(page, repository);
      if (rootFontPx === 24) await capture(page, `goal-identity-${label}-320-text-150`);
    });
  }

  test(`${label} repository identity keeps the compact chip on desktop`, async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await stub(page, repository);
    await openGoal(page);
    await expectReadableIdentity(page, repository, { stacked: false });
    await expectHeaderControls(page, repository);
    await capture(page, `goal-identity-${label}-desktop`);
  });
}

// Native windows: a narrow 320px window and an 880x620 window at 207% zoom, both below `sm`.
const nativeLayouts = [
  { name: 'narrow', width: 320, height: 568, deviceScaleFactor: 2 },
  { name: 'zoomed', width: 406, height: 286, deviceScaleFactor: 2.1708 },
];
const nativePage = async (browser: Browser, layout: typeof nativeLayouts[number]) => {
  const context = await browser.newContext({ viewport: { width: layout.width, height: layout.height }, deviceScaleFactor: layout.deviceScaleFactor });
  return { context, page: await context.newPage() };
};

for (const layout of nativeLayouts) {
  test(`native ${layout.name} window reads the long repository identity in full`, async ({ browser }) => {
    const { context, page } = await nativePage(browser, layout);
    try {
      await stub(page, repositories.long, { native: true });
      await openGoal(page);
      await expectReadableIdentity(page, repositories.long, { stacked: true });
      await expectHeaderControls(page, repositories.long);
      await capture(page, `goal-identity-native-${layout.name}`);
    } finally { await context.close(); }
  });
}

test('goal list keeps its compact one-line repository chip at 320px', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 760 });
  await stub(page, repositories.long);
  await page.goto('/goals');
  const chip = page.getByRole('list', { name: 'Goal work queue' }).getByTestId('repository-chip');
  await expect(chip).toHaveText(repositories.long.slice(repositories.long.lastIndexOf('/') + 1));
  await expect(chip).toHaveAttribute('title', repositories.long);
  // The list is intentionally compact: one truncated line.
  const geometry = await chipGeometry(chip);
  expect(new Set(geometry.lines.map(line => Math.round(line.top))).size).toBe(1);
  expect(await chip.locator('span.truncate').evaluate(node => node.scrollWidth > node.clientWidth)).toBe(true);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});

const workTitles = ['Validate release metadata', 'Publish release notes', 'Refresh dashboard filters', 'Add keyboard shortcuts'];
const duplicateRepos = [
  'platform-engineering-east/release-automation',
  'platform-engineering-west/release-automation',
  'northside/console',
  'southside/Console',
];

async function expectDistinctRepositories(list: Locator) {
  for (const repository of duplicateRepos) {
    const chip = list.getByRole('group', { name: repository, exact: true });
    const label = chip.getByTestId('repository-chip-name');
    await expect(label).toHaveText(repository);
    await label.scrollIntoViewIfNeeded();
    // Text content alone also passes when an ellipsis hides the distinguishing suffix.
    expect(await label.evaluate(node => {
      const bounds = node.getBoundingClientRect();
      const range = document.createRange();
      range.selectNodeContents(node);
      const lines = Array.from(range.getClientRects()).filter(rect => rect.width > 0);
      return lines.length > 0 && lines.every(rect =>
        rect.left >= bounds.left - 1 && rect.right <= bounds.right + 1 &&
        rect.top >= bounds.top - 1 && rect.bottom <= bounds.bottom + 1 &&
        node.contains(document.elementFromPoint(rect.right - 1, rect.top + rect.height / 2)));
    }), repository).toBe(true);
  }
  expect(await list.page().evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
}

test('Tasks shows distinct owners and repository names at 1440px', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await taskFixture(page);
  const rows = duplicateRepos.map((repository, index) => {
    const [repositoryOwner, repositoryName] = repository.split('/');
    return { ...tasks[index], title: workTitles[index], repository, repositoryOwner, repositoryName, prNumber: 2664 - index };
  });
  await page.route(/\/api\/tasks(\?|$)/, route => route.fulfill({ json: { tasks: rows, total: rows.length } }));
  await page.goto('/tasks');
  const table = page.getByRole('table', { name: 'Tasks' });
  await expectDistinctRepositories(table);
  if (process.env.PROPR_CAPTURE_PREVIEWS) await table.screenshot({ path: '../.propr/previews/tasks-1440.png' });
});

test.describe('touch repository identity', () => {
  test.use({ hasTouch: true, viewport: { width: 320, height: 760 } });

  test('Goals shows distinct owners and repository names at 320px', async ({ page }) => {
    await stub(page, duplicateRepos[0]);
    const goals = duplicateRepos.map((repository, index) => ({ ...goal(repository), title: workTitles[index], objective: 'Verify the changes and open a pull request.', id: `goal-${index + 1}` }));
    await page.route(/\/api\/goals(\?|$)/, route => route.fulfill({ json: { goals } }));
    await page.goto('/goals');
    const queue = page.getByRole('list', { name: 'Goal work queue' });
    if (process.env.PROPR_CAPTURE_PREVIEWS) {
      const rows = queue.getByRole('listitem');
      const first = (await rows.first().boundingBox())!;
      const second = (await rows.nth(1).boundingBox())!;
      await page.screenshot({ path: '../.propr/previews/goals-320.png', clip: { ...first, height: second.y + second.height - first.y } });
    }
    await expectDistinctRepositories(queue);
  });
});
