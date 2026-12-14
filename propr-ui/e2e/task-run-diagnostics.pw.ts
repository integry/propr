import { expect, test } from '@playwright/test';
import { events, startedAt, stubTaskDetailsApis, taskId } from './task-details-responsive.fixture';

for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
  test(`puts the selected result first and keeps GitHub diagnostics run-local at ${viewport.width}px`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await stubTaskDetailsApis(page, 1, 2);
    const earlier = 'responsive-run-0';
    await page.route('**/api/task/*/history', async route => {
      const id = new URL(route.request().url()).pathname.split('/')[3];
      if (id !== taskId && id !== earlier) return route.fallback();
      const old = id === earlier;
      const at = (offset: number) => new Date(startedAt + offset * 1000).toISOString();
      const grant = {
        kind: 'agent', authMode: 'relay', permissions: { contents: 'read' }, repositorySelection: 'installation',
        repositories: [{ id: old ? 1 : 2, fullName: old ? 'integry/old-run' : 'integry/latest-run' }],
        omittedRepositories: 213, grantGroup: 1, droppedOptionalPermissions: old ? ['checks'] : [],
        recordedAt: at(1), expiresAt: null,
      };
      await route.fulfill({ json: {
        history: [
          { state: 'PROCESSING', timestamp: at(0) },
          { state: 'PROCESSING', timestamp: at(1), metadata: { event: 'github.token_scope' }, reason: 'Agent token: read-only, 214 granted repositories' },
          { state: 'PROCESSING', timestamp: at(2) },
          { state: 'COMPLETED', timestamp: at(10) },
        ],
        taskInfo: {
          title: old ? 'Earlier execution' : 'Latest execution', type: 'issue', number: 2252,
          repoOwner: 'integry', repoName: 'propr-responsive-workspace-fixture',
          githubGrants: { entries: [grant, { ...grant, recordedAt: at(2) }], hasMore: false },
        },
      } });
    });
    await page.route(`**/api/task/${earlier}/live-details`, async route => {
      await route.fulfill({ json: { events, todos: [], currentTask: null } });
    });
    await page.goto(`/tasks/${taskId}`);
    const details = page.getByTestId('task-details');
    const overview = details.getByRole('region', { name: 'Selected run overview' });
    const timeline = details.getByRole('region', { name: 'Task timeline' });
    await expect(overview).toContainText('Run 2 of 2');
    await expect(overview.getByTestId('task-summary')).toContainText('Implementation summary final marker.');
    await expect(details.getByText('Implementation summary final marker.', { exact: false })).toHaveCount(1);
    expect((await overview.boundingBox())!.y).toBeLessThan((await timeline.boundingBox())!.y);
    await expect(timeline.getByText('Analyzing Request', { exact: true })).toHaveCount(1);
    await expect(timeline.getByText(/Agent token:|GitHub token access/)).toHaveCount(0);
    await expect(overview.getByRole('button', { name: 'View GitHub access' })).toHaveCount(0);

    if (viewport.width < 640) {
      await details.getByTestId('task-mobile-metadata').getByRole('button', { name: 'More task actions' }).click();
      await page.getByRole('menuitem', { name: 'Logs' }).click();
    } else {
      await details.getByRole('button', { name: 'Logs', exact: true }).click();
    }
    const logs = page.getByRole('dialog', { name: 'Log Files' });
    await expect(logs).toContainText('Run 2');
    const disclosure = logs.getByText('Diagnostics · GitHub access', { exact: true });
    const group = logs.getByText('Agent · relay · 214 repositories · 2 grants', { exact: true });
    await expect(group).toBeHidden();
    await disclosure.click();
    await expect(group).toHaveCount(1);
    await group.click();
    await logs.getByText('Granted repositories · 213 not shown', { exact: true }).click();
    await expect(logs.getByText('integry/latest-run (#2)')).toBeVisible();
    await expect(logs.getByText('integry/old-run (#1)')).toHaveCount(0);
    await logs.getByRole('button', { name: 'Close log files' }).click();

    await timeline.getByTestId('run-timeline-run').first().getByRole('button').first().click();
    await expect(overview).toContainText('Run 1 of 2');
    await overview.getByRole('button', { name: 'View GitHub access' }).click();
    await expect(logs).toContainText('Run 1');
    await expect(group).toBeVisible();
    await group.click();
    await expect(logs.getByText('Optional reads dropped')).toBeVisible();
    await logs.getByText('Granted repositories · 213 not shown', { exact: true }).click();
    await expect(logs.getByText('integry/old-run (#1)')).toBeVisible();
    await expect(logs.getByText('integry/latest-run (#2)')).toHaveCount(0);
  });
}
