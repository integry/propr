import { expect, test, type Locator, type Page } from '@playwright/test';
import { ago, capture, fixture, tag, tasks } from './task-list-desktop.fixture';

const user = (login: string, id: number) => ({ id: String(id), login, displayName: null, avatarUrl: null });
const me = user('mona', 1);
const octocat = user('octocat', 2);
const hubot = user('hubot', 3);
const crowd = [hubot, user('defunkt', 4), user('pjhyett', 5), user('wycats', 6), user('mojombo', 7)];

// Assignment belongs to the pull request, so every run of a PR carries the same assignees.
const ASSIGNEES: Record<number, ReturnType<typeof user>[]> = { 2664: [me, octocat], 2661: crowd, 2663: [hubot] };
const assignedTasks = tasks.map(task => ({ ...task, assignees: ASSIGNEES[(task as { prNumber?: number }).prNumber ?? 0] ?? [] }));

const signedIn = {
  id: me.id, login: me.login, username: me.login, displayName: 'Mona', email: null, avatarUrl: null,
  role: 'admin', permissions: [], authorizationSource: 'demo',
};

/** The task-list fixture plus assignees, an assignee-aware `/api/tasks`, and optionally a signed-in user. */
async function assigneeFixture(page: Page, { signedInUser = true, extraTasks = [] as Array<{ assignees: ReturnType<typeof user>[] }> } = {}) {
  const pageTasks: Array<{ assignees: ReturnType<typeof user>[] }> = [...assignedTasks, ...extraTasks];
  await fixture(page);
  const requests: URL[] = [];
  // Registered after the fixture's catch-all, so these answer first. Without a user the
  // catch-all's 503 stands: the demo instance stays open with nobody signed in.
  if (signedInUser) await page.route(url => url.pathname === '/api/auth/user', route => route.fulfill({ json: signedIn }));
  await page.route(url => url.pathname === '/api/tasks', route => {
    const url = new URL(route.request().url());
    requests.push(url);
    const assignee = url.searchParams.get('assignee');
    if (assignee && !/^(?:me|unassigned|@?[A-Za-z0-9-]+(?:,@?[A-Za-z0-9-]+)*)$/.test(assignee)) {
      return route.fulfill({ status: 400, json: { error: `assignee contains an invalid GitHub login: ${assignee}` } });
    }
    const logins = assignee === 'me' ? [me.login] : assignee?.split(',').map(login => login.replace(/^@/, '')) ?? [];
    const matching = pageTasks.filter(task => !assignee ? true
      : assignee === 'unassigned' ? task.assignees.length === 0
        : task.assignees.some(person => logins.includes(person.login)));
    return route.fulfill({ json: { tasks: matching, total: assignee ? matching.length : 1842, totalRuns: 14769 } });
  });
  return requests;
}

const assigneeTrigger = (scope: Page | Locator) => scope.getByRole('button', { name: /^Assignee:/ });

async function openAssigneeFilter(page: Page) {
  await assigneeTrigger(page).click();
  return page.getByRole('dialog', { name: 'Filter by assignee' });
}

const pageFits = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);

const showAssignees = async (page: Page) => {
  const columns = page.getByRole('button', { name: 'Columns' });
  await columns.click();
  const assignees = page.getByRole('checkbox', { name: 'Assignees' });
  await assignees.check();
  await assignees.press('Escape');
  await expect(columns).toBeFocused();
};

test('status changes keep search and assignees; column preferences survive reload without refetching', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const requests = await assigneeFixture(page);
  await page.goto('/tasks?status=implementing&search=update&assignee=octocat&page=2');
  const table = page.getByRole('table', { name: 'Tasks' });
  const toggle = page.getByRole('button', { name: 'Columns' });
  const headers = table.getByRole('columnheader');
  const defaults = ['Task / PR', 'Repository', 'Status', 'Agent', 'Duration', 'Updated', 'Score'];
  await expect(headers).toHaveText(defaults);
  const strip = page.getByRole('radiogroup', { name: 'Task status' });
  const active = strip.getByRole('radio', { name: 'Active' });
  await expect(active).toBeChecked();
  await active.press('ArrowRight');
  await expect(strip.getByRole('radio', { name: 'Completed' })).toBeChecked();
  await expect.poll(() => requests.at(-1)?.searchParams.get('status')).toBe('completed');
  const params = new URL(page.url()).searchParams;
  expect(params.get('status')).toBe('completed');
  expect(params.get('search')).toBe('update');
  expect(params.get('assignee')).toBe('octocat');
  expect(params.has('page')).toBe(false);
  await expect(headers).toHaveText(defaults);
  const count = requests.length;
  const previous = page.url();
  await showAssignees(page);
  await toggle.click();
  await page.getByRole('checkbox', { name: 'Agent' }).uncheck();
  await page.getByRole('heading', { name: 'Tasks', exact: true }).click();
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  const custom = ['Task / PR', 'Repository', 'Status', 'Assignees', 'Duration', 'Updated', 'Score'];
  await expect(headers).toHaveText(custom);
  expect(requests).toHaveLength(count);
  expect(page.url()).toEqual(previous);
  await page.reload();
  await expect(headers).toHaveText(custom);
  await toggle.click();
  await page.getByRole('button', { name: 'Restore defaults' }).click();
  await expect(headers).toHaveText(defaults);
  await expect(toggle).toBeFocused();
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(toggle).toBeHidden();
  await expect(page.getByRole('combobox', { name: 'Task status' })).toHaveValue('completed');
  await expect(page.getByRole('textbox', { name: 'Search tasks' })).toHaveValue('update');
});

test('1440px the ledger shows an Assignees column between Agent and Duration when enabled', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await assigneeFixture(page);
  await page.goto('/tasks');
  const table = page.getByRole('table', { name: 'Tasks' });
  await showAssignees(page);
  await expect(table.getByRole('columnheader')).toHaveText(['Task / PR', 'Repository', 'Status', 'Agent', 'Assignees', 'Duration', 'Updated', 'Score']);

  const rows = table.getByTestId('task-row');
  const cell = (text: string) => rows.filter({ hasText: text }).getByTestId('task-assignees');
  // Overlapping avatars, capped at three with a `+N` naming the rest.
  await expect(cell('Stop work when an issue').getByRole('listitem')).toHaveCount(2);
  await expect(cell('Stop work when an issue').getByLabel('Assigned to @octocat')).toBeVisible();
  await expect(cell('read-only GitHub token').getByTestId('assignee-stack-avatar')).toHaveCount(3);
  await expect(cell('read-only GitHub token').getByTestId('assignee-overflow')).toHaveText('+2');
  await expect(cell('Repo-owned workflow file').getByTestId('assignee-stack-avatar')).toHaveCount(1);
  // Nobody assigned: the em dash keeps the column aligned.
  await expect(cell('Retry webhook deliveries').getByTestId('assignee-unassigned')).toHaveText('—Unassigned');

  // Zero, one, two or five assignees: every row is the same height, and every cell fits its column.
  const layout = await table.evaluate(element => ({
    heights: [...element.querySelectorAll('[data-testid="task-row"] > [role="row"]')].map(row => Math.round(row.getBoundingClientRect().height)),
    overflow: [...element.querySelectorAll('[data-testid="task-assignees"]')].some(node => node.scrollWidth > node.parentElement!.clientWidth),
  }));
  expect(new Set(layout.heights).size).toBe(1);
  expect(layout.overflow).toBe(false);
  expect(await pageFits(page)).toBe(true);
  await capture(page, 'tasks-assignees-1440');
});

// An implementation run of issue #2650, assigned to octocat, that the list groups under PR #2654.
// The PR's newer runs carry its own assignees, and it has none.
const linkedIssueRun = {
  ...assignedTasks.find(task => task.id === 'pr-2654-run-1')!,
  id: 'issue-2650-run-0', issueNumber: 2650, prNumber: null, linkedIssueNumber: null,
  title: `New Issue: ${tag(2650)} Retry webhook deliveries that time out`, subtitle: null,
  createdAt: ago(300), processedAt: ago(300), completedAt: ago(290), assignees: [octocat],
};

test('a PR grouped with its assigned issue shows the issue\'s assignees in the row and on the card', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await assigneeFixture(page, { extraTasks: [linkedIssueRun] });
  await page.goto('/tasks');
  await showAssignees(page);
  const row = page.getByRole('table', { name: 'Tasks' }).getByTestId('task-row').filter({ hasText: 'Retry webhook deliveries' });
  await expect(row.getByRole('img', { name: '3 runs' })).toBeVisible();
  await expect(row.getByTestId('task-assignees').getByLabel('Assigned to @octocat')).toBeVisible();
  await expect(row.getByTestId('assignee-unassigned')).toHaveCount(0);
  await capture(page, 'tasks-assignees-linked-issue-1440');

  await page.setViewportSize({ width: 390, height: 844 });
  const card = page.getByTestId('task-card').filter({ hasText: 'Retry webhook deliveries' });
  await expect(card.getByTestId('task-card-assignees').getByRole('listitem')).toHaveCount(1);
});

test('expanding a row or resizing keeps header and row columns aligned', async ({ page }) => {
  await page.setViewportSize({ width: 1200, height: 820 });
  await assigneeFixture(page);
  await page.goto('/tasks');
  const table = page.getByRole('table', { name: 'Tasks' });
  const widths = () => table.evaluate(element => {
    const measure = (cells: Element[]) => cells.slice(1).map(cell => Math.round(cell.getBoundingClientRect().width));
    return {
      header: measure([...element.querySelectorAll('[role="columnheader"]')]),
      rows: [...element.querySelectorAll('[data-testid="task-row"] > [role="row"]:first-child')].map(row => measure([...row.children])),
    };
  });
  const before = await widths();
  for (const row of before.rows) expect(row).toEqual(before.header);
  await table.getByRole('button', { name: '7 runs' }).click();
  await expect(table.getByRole('list', { name: 'Earlier runs' })).toBeVisible();
  expect((await widths()).header).toEqual(before.header);
  // Every row stays aligned with its header as responsive columns grow.
  await page.setViewportSize({ width: 1440, height: 820 });
  const wide = await widths();
  for (const row of wide.rows) expect(row).toEqual(wide.header);
  await page.setViewportSize({ width: 1920, height: 1080 });
  const widest = await widths();
  for (const row of widest.rows) expect(row).toEqual(widest.header);
});

test('the assignee filter narrows the list, lives in the URL and resets to page 1', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const requests = await assigneeFixture(page);
  await page.goto('/tasks?page=2');
  const table = page.getByRole('table', { name: 'Tasks' });
  await expect(table).toBeVisible();
  await expect(assigneeTrigger(page)).toHaveAccessibleName('Assignee: All assignees');
  let dialog = await openAssigneeFilter(page);
  // Everyone, me, nobody, then the people seen and the signed-in user.
  await expect(dialog.getByRole('radio')).toHaveCount(3);
  await expect(dialog.getByTestId('task-assignee-filter-person')).toHaveText(['@defunkt', '@hubot', '@mojombo', '@mona', '@octocat', '@pjhyett', '@wycats']);
  const rows = table.getByTestId('task-row');

  // People combine: ticking a second one adds them rather than replacing the first.
  await dialog.getByRole('checkbox', { name: '@hubot' }).click();
  await expect(page).toHaveURL(/\/tasks\?assignee=hubot$/);
  await expect(rows).toHaveCount(2);
  expect(requests.at(-1)!.searchParams.get('offset')).toBe('0');
  await expect(rows.filter({ hasText: 'Stop work when an issue' })).toHaveCount(0);
  await dialog.getByRole('checkbox', { name: '@octocat' }).click();
  await expect(page).toHaveURL(/\/tasks\?assignee=hubot%2Coctocat$/);
  await expect(rows).toHaveCount(3);
  await expect(rows.filter({ hasText: 'Stop work when an issue' })).toHaveCount(1);
  await expect.poll(() => requests.at(-1)!.searchParams.get('assignee')).toBe('hubot,octocat');
  await capture(page, 'tasks-assignee-filter-multi-1440');
  await page.keyboard.press('Escape');
  await expect(assigneeTrigger(page)).toHaveAccessibleName('Assignee: @hubot +1');

  dialog = await openAssigneeFilter(page);
  await dialog.getByRole('radio', { name: 'Assigned to me' }).click();
  await expect(page).toHaveURL(/\/tasks\?assignee=me$/);
  await expect(rows).toHaveCount(1);
  await expect(rows).toContainText('Stop work when an issue or PR withdraws intent');
  const last = requests.at(-1)!;
  expect(last.searchParams.get('assignee')).toBe('me');
  expect(last.searchParams.get('offset')).toBe('0');

  // Reloading restores the selection.
  await page.reload();
  await expect(assigneeTrigger(page)).toHaveAccessibleName('Assignee: Assigned to me');
  await expect(rows).toHaveCount(1);

  dialog = await openAssigneeFilter(page);
  await dialog.getByRole('radio', { name: 'Unassigned' }).click();
  await expect(page).toHaveURL(/\/tasks\?assignee=unassigned$/);
  await expect(rows).toHaveCount(7);
  await expect(table.getByTestId('assignee-stack-avatar')).toHaveCount(0);

  // All assignees removes the parameter.
  dialog = await openAssigneeFilter(page);
  await dialog.getByRole('radio', { name: 'All assignees' }).click();
  await expect(page).toHaveURL(/\/tasks$/);
  // The URL changes before the refetch is sent, so wait for the request rather than reading it once.
  await expect.poll(() => requests.at(-1)!.searchParams.has('assignee')).toBe(false);
});

test('a login on no page seen yet can be typed into the assignee filter', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const requests = await assigneeFixture(page);
  await page.goto('/tasks?assignee=hubot');
  await expect(page.getByRole('table', { name: 'Tasks' }).getByTestId('task-row')).toHaveCount(2);
  const dialog = await openAssigneeFilter(page);
  const field = dialog.getByRole('searchbox', { name: 'Find or add a GitHub login' });
  await field.fill('monalisa');
  await expect(dialog.getByTestId('task-assignee-filter-person')).toHaveCount(0);
  await field.press('Enter');
  await expect(page).toHaveURL(/\/tasks\?assignee=hubot%2Cmonalisa$/);
  await expect.poll(() => requests.at(-1)!.searchParams.get('assignee')).toBe('hubot,monalisa');
  await expect(dialog.getByRole('checkbox', { name: '@monalisa' })).toBeChecked();

  await field.fill('not a login');
  await field.press('Enter');
  await expect(dialog.getByRole('alert')).toHaveText('@not a login is not a valid GitHub login.');
  await expect(page).toHaveURL(/\/tasks\?assignee=hubot%2Cmonalisa$/);
});

test('an unknown ?assignee= surfaces the API error instead of a blank page', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await assigneeFixture(page);
  await page.goto('/tasks?assignee=not%20a%20login');
  await expect(page.getByText('assignee contains an invalid GitHub login: not a login')).toBeVisible();
  await expect(assigneeTrigger(page)).toBeVisible();
});

test('without a signed-in user the filter offers only All and Unassigned', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await assigneeFixture(page, { signedInUser: false });
  await page.goto('/tasks');
  await expect(page.getByRole('table', { name: 'Tasks' })).toBeVisible();
  const dialog = await openAssigneeFilter(page);
  await expect(dialog.getByRole('radio')).toHaveCount(2);
  await expect(dialog.getByRole('radio', { name: 'Assigned to me' })).toHaveCount(0);
  await expect(dialog.getByTestId('task-assignee-filter-person')).toHaveCount(0);
});

test('390px the card shows assignees on its meta line and the filter shares the search row', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await assigneeFixture(page);
  await page.goto('/tasks');
  const cards = page.getByTestId('task-card');
  await expect(cards.first()).toBeVisible();

  const card = cards.filter({ hasText: 'Stop work when an issue' });
  const meta = card.getByTestId('task-card-meta');
  // The result gets its own line. The run track and assigned avatars share the metadata row.
  await expect(meta.getByTestId('task-card-assignees').getByRole('listitem')).toHaveCount(2);
  const metaLayout = await meta.evaluate(node => {
    const track = node.querySelector('[data-testid="run-count"]')!.getBoundingClientRect();
    const assignees = node.querySelector('[data-testid="task-card-assignees"]')!.getBoundingClientRect();
    return { height: Math.round(node.getBoundingClientRect().height), after: assignees.left >= track.right, sameLine: Math.abs(assignees.top + assignees.height / 2 - track.top - track.height / 2) < 6 };
  });
  expect(metaLayout).toEqual({ height: 20, after: true, sameLine: true });
  await expect(cards.filter({ hasText: 'Retry webhook deliveries' }).getByTestId('task-card-assignees')).toHaveCount(0);

  // The filter sits beside search, not as a fourth control on the title line.
  const search = page.getByRole('textbox', { name: 'Search tasks' });
  const filter = assigneeTrigger(page);
  const [searchBox, filterBox, statusBox] = await Promise.all([search, filter, page.getByRole('combobox', { name: 'Task status' })].map(locator => locator.boundingBox()));
  expect(Math.abs(filterBox!.y + filterBox!.height / 2 - (searchBox!.y + searchBox!.height / 2))).toBeLessThan(4);
  expect(filterBox!.y).toBeGreaterThan(statusBox!.y + statusBox!.height);
  expect(filterBox!.x + filterBox!.width).toBeLessThanOrEqual(390);
  expect(await pageFits(page)).toBe(true);
  expect(filterBox!.width).toBe(44);
  expect(searchBox!.width).toBeGreaterThan(280);
  await expect(page.locator('.task-assignee-filter-icon')).toBeVisible();
  await expect(page.locator('.task-assignee-filter-label')).toBeHidden();
  await capture(page, 'tasks-assignees-390');

  const dialog = await openAssigneeFilter(page);
  // The popover stays on screen beside the filter at the right edge.
  const popover = await dialog.boundingBox();
  expect(popover!.x).toBeGreaterThanOrEqual(0);
  expect(popover!.x + popover!.width).toBeLessThanOrEqual(390);
  await capture(page, 'tasks-assignee-filter-390');
  await dialog.getByRole('radio', { name: 'Assigned to me' }).click();
  await expect(page).toHaveURL(/assignee=me/);
  await expect(cards).toHaveCount(1);
  expect(await pageFits(page)).toBe(true);
});

for (const width of [768, 1440, 1920]) {
  test(`${width}px no horizontal overflow, including beside an open task`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await assigneeFixture(page);
    await page.goto('/tasks');
    await expect(assigneeTrigger(page)).toBeVisible();
    expect(await pageFits(page)).toBe(true);
    if (width < 1440) return;
    await page.goto('/tasks?task=pr-2664-run-0');
    await expect(page.getByTestId('task-split-details')).toBeVisible();
    const list = page.getByTestId('task-split-list');
    await expect(assigneeTrigger(list)).toBeVisible();
    await expect(list.getByRole('button', { name: 'Columns' })).toBeHidden();
    await expect(list.getByRole('table', { name: 'Tasks' })).toBeHidden();
    const fits = await list.evaluate(node => {
      const pane = node.getBoundingClientRect();
      return [...node.querySelectorAll('select, input, button, h1')].every(control => {
        const box = control.getBoundingClientRect();
        return box.width === 0 || (box.left >= pane.left - 1 && box.right <= pane.right + 1);
      });
    });
    expect(fits).toBe(true);
    // Narrow toolbars keep enough room for each selected value.
    const pickers = await list.evaluate(node => {
      const repo = node.querySelector('.task-repo-filter')!;
      const box = (element: Element) => element.getBoundingClientRect();
      const [wrapper, trigger] = [box(repo), box(repo.querySelector('button')!)];
      return { width: Math.round(wrapper.width), overflow: trigger.right > wrapper.right + 1, gap: box(node.querySelector('.task-assignee-filter')!).left - wrapper.right };
    });
    expect(pickers.width).toBeGreaterThanOrEqual(128);
    await expect(list.locator('.task-assignee-filter-label')).toBeVisible();
    expect(pickers.overflow).toBe(false);
    expect(pickers.gap).toBeGreaterThanOrEqual(7);
    expect(await pageFits(page)).toBe(true);
    await capture(page, `tasks-assignees-split-${width}`);
  });
}

test.describe('Short landscape phones', () => {
  test.use({ hasTouch: true, isMobile: true });
  for (const width of [568, 640, 667]) {
    test(`${width}×320 a task stays in view and every filter remains usable`, async ({ page }) => {
      await page.setViewportSize({ width, height: 320 });
      await assigneeFixture(page);
      await page.goto('/tasks');
      const list = page.getByTestId('task-list-scroll');
      const title = list.getByTestId('task-card').first().getByRole('link');
      const status = page.getByRole('combobox', { name: 'Task status' });
      const repo = page.getByRole('button', { name: 'All Repos' });
      const search = page.getByRole('textbox', { name: 'Search tasks' });
      const footer = page.getByTestId('task-list-footer');
      await expect(title).toBeInViewport({ ratio: 1 });
      await expect(list.getByTestId('task-card-status').first()).toBeInViewport({ ratio: 1 });
      await expect(footer).toBeInViewport({ ratio: 1 });
      // Even with the 36px demo banner, leave room for a task and keep the
      // full pager above the fixed mobile navigation (not just in the DOM).
      const nav = await page.getByRole('navigation', { name: 'Primary navigation' }).boundingBox();
      const pager = await footer.boundingBox();
      expect(pager!.y + pager!.height).toBeLessThanOrEqual(nav!.y + 1);
      expect((await list.boundingBox())!.height).toBeGreaterThanOrEqual(112);
      expect(await pageFits(page)).toBe(true);
      for (const control of [search, status, repo, assigneeTrigger(page), footer.getByRole('button', { name: 'Next' })]) {
        const bounds = await control.boundingBox();
        expect(Math.min(bounds!.height, bounds!.width)).toBeGreaterThanOrEqual(44);
      }
      await capture(page, `tasks-landscape-${width}`);
      await footer.getByRole('button', { name: 'Next' }).tap();
      await expect(page).toHaveURL(/page=2/);
      await status.selectOption('attention');
      await expect(page).toHaveURL(/status=attention/);
      await repo.tap();
      await page.getByTestId('repo-item').filter({ hasText: 'propr' }).tap();
      await expect(page).toHaveURL(/repository=integry%2Fpropr/);
      await search.fill('issue');
      await expect(page).toHaveURL(/search=issue/);
      const dialog = await openAssigneeFilter(page);
      const octocatFilter = dialog.getByRole('checkbox', { name: '@octocat' });
      await octocatFilter.tap();
      await expect(octocatFilter).toBeChecked();
      await expect(page).toHaveURL(/assignee=octocat/);
      await page.keyboard.press('Escape');
      await expect(title).toBeInViewport({ ratio: 1 });
      expect(await pageFits(page)).toBe(true);
    });
  }
});
