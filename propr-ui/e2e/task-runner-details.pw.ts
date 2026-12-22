import { expect, test } from '@playwright/test';
import { events, startedAt, stubTaskDetailsApis, taskId } from './task-details-responsive.fixture';

const earlier = 'responsive-run-0';
const at = (seconds: number) => new Date(startedAt + seconds * 1000).toISOString();

function teardownReceipt(runner: string, run: string, old: boolean, width: number) {
  return {
    state: 'CLAUDE_EXECUTION', timestamp: at(15), metadata: { event: 'agent.runner.teardown',
      remoteRunner: { runner, run, outcome: old || width === 320 ? 'lease_elapsed' : 'confirmed', ...(!old && { slotReleased: true }) } },
  };
}

for (const width of [320, 390, 1440]) test(`opens keyboard-accessible, selected-run runner details at ${width}px`, async ({ page }) => {
  await page.setViewportSize({ width, height: 900 });
  await stubTaskDetailsApis(page, 1, 2);
  await page.route('https://**', route => route.abort());
  await page.route(`**/api/task/${earlier}/live-details`, route => route.fulfill({ json: { events, todos: [], currentTask: null } }));
  await page.route('**/api/task/*/history', async route => {
    const id = new URL(route.request().url()).pathname.split('/')[3];
    if (id !== taskId && id !== earlier) return route.fallback();
    const old = id === earlier;
    const running = !old && width === 390;
    const alias = old ? 'earlier-runner' : 'latest-runner';
    const name = old ? 'old-container-only' : 'current-container-only';
    const step = (seconds: number, status: string, phase = 'connect') => ({
      state: 'CLAUDE_EXECUTION', timestamp: at(seconds), reason: 'Recorded runner step', metadata: {
        event: 'agent.runner.startup', remoteRunner: { runner: 'internal-machine-ref', run: name, status, step: phase, detail: 'do-not-display-diagnostic-secret' },
      },
    });
    await route.fulfill({ json: {
      history: [
        { state: 'PENDING', timestamp: at(0) },
        ...(old || width === 1440 ? [
          { state: 'PROCESSING', timestamp: at(1), metadata: { event: 'agent.runner', agentRunner: { runner: alias, run: name } } },
        ] : []),
        ...(!old && width === 390 ? [{
          state: 'PROCESSING', timestamp: at(1), metadata: {
            event: 'agent.runner.startup', remoteRunner: { runner: alias, run: name, status: 'completed', step: 'machine', detail: 'do-not-display-provider-machine' },
          },
        }] : []),
        ...(!old ? [{
          state: 'PROCESSING', timestamp: at(1), metadata: {
            event: 'agent.runtime', agentRuntime: {
              agentAlias: 'codex', agentType: 'codex', cliVersion: '1.2.3',
              ...(width === 390 ? { configuredCliVersion: '1.2.4' } : {}),
              image: 'configured-registry.example/image@sha256:' + 'a'.repeat(64),
            },
          },
        }] : []),
        step(2, 'started'), step(5, old ? 'failed' : 'completed'),
        ...(old ? [{ state: 'CLAUDE_EXECUTION', timestamp: at(6), metadata: { event: 'agent.runner.startup',
          remoteRunner: { runner: 'internal-machine-ref', run: name, status: 'completed', step: 'slot', reapedAt: at(22) } } }] : []),
        ...(running ? [step(6, 'started', 'clone')] : []),
        ...(old || running ? [] : [step(6, 'started', 'clone'), step(9, 'completed', 'clone'), {
          state: 'CLAUDE_EXECUTION', timestamp: at(11), reason: 'Runner reconnected', metadata: {
            event: 'agent.runner.connection', remoteRunner: { runner: 'internal-machine-ref', run: name, state: 'reconnected', since: at(10) },
          },
        }, { state: 'CLAUDE_EXECUTION', timestamp: at(15), metadata: {
          computeUsage: { runtime: 'remote', runner: alias, wallTimeMs: 9000, provisioningMs: 1000, cpuSeconds: 2, peakMemoryBytes: null, avgMemoryBytes: null, costUsd: null, costSource: null },
        } }]),
        ...(!running ? [
          teardownReceipt(alias, name, old, width),
          { state: old ? 'FAILED' : 'COMPLETED', timestamp: at(16) },
        ] : []),
      ],
      taskInfo: { title: 'Run details fixture', type: 'issue', number: 2252, repoOwner: 'integry', repoName: 'propr-responsive-workspace-fixture' },
    } });
  });
  await page.goto(`/tasks/${taskId}`);
  const timeline = page.getByRole('region', { name: 'Task timeline' });
  const disclosure = timeline.getByTestId('runner-run-details');
  const toggle = disclosure.getByText('Run details', { exact: true });
  await expect(disclosure).toHaveCount(1);
  await expect(disclosure.getByText('current-container-only')).toBeHidden();
  await toggle.press('Enter');
  await expect(disclosure.getByText('current-container-only')).toBeVisible();
  await expect(toggle).toBeFocused();
  await expect(disclosure.locator('dt', { hasText: /^Effective agent CLI$/ }).locator('+ dd')).toHaveText('codex · 1.2.3');
  const configuredCli = disclosure.locator('dt', { hasText: /^Configured agent CLI$/ }).locator('+ dd');
  if (width === 390) await expect(configuredCli).toHaveText('codex · 1.2.4');
  else await expect(configuredCli).toHaveCount(0);
  await expect(disclosure.getByText('Configured agent image digest', { exact: true })).toBeVisible();
  if (width === 320) {
    await expect(disclosure.getByText('Observed runner', { exact: true })).toBeVisible();
    await expect(disclosure.getByText('internal-machine-ref', { exact: true })).toBeVisible();
    await expect(disclosure.getByText('latest-runner', { exact: true })).toHaveCount(0);
  } else {
    await expect(disclosure.getByText('latest-runner', { exact: true })).toBeVisible();
    await expect(disclosure.getByText('internal-machine-ref', { exact: true })).toHaveCount(0);
  }
  await expect(disclosure.getByRole('list', { name: 'Runner setup' })).toContainText('Clone repository');
  const teardown = disclosure.getByRole('list', { name: 'Runner teardown' });
  await expect(disclosure.getByText('Runner reported lease cleanup')).toHaveCount(0);
  if (width === 390) await expect(teardown).toHaveCount(0);
  else if (width === 320) await expect(teardown).toContainText('Lease elapsed; removal not confirmed; admission holder released');
  else await expect(teardown).toContainText('Execution confirmed gone; admission holder released');
  if (width === 390) {
    await expect(disclosure.getByRole('list', { name: 'Runner setup' }).getByText('Started', { exact: true })).toBeVisible();
    await expect(disclosure.getByText('Measured usage')).toHaveCount(0);
  } else {
    await expect(disclosure.getByRole('list', { name: 'Runner connection' })).toContainText('1s');
    await expect(disclosure.getByText('Provisioning time')).toBeVisible();
  }
  await expect(disclosure).not.toContainText(/do-not-display-diagnostic-secret|do-not-display-provider-machine|configured-registry/);
  expect(await disclosure.evaluate(node => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1);
  if (process.env.PROPR_RUN_DETAIL_PREVIEWS) await disclosure.screenshot({ path: `${process.env.PROPR_RUN_DETAIL_PREVIEWS}/selected-run-details-${width}.png`, animations: 'disabled' });

  await timeline.getByTestId('run-timeline-run').first().getByRole('button').first().click();
  await expect(disclosure.getByText('current-container-only')).toHaveCount(0);
  await expect(disclosure.getByText('old-container-only')).toBeHidden();
  await toggle.press('Enter');
  await expect(disclosure.getByText('old-container-only')).toBeVisible();
  await expect(disclosure.getByText('earlier-runner', { exact: true })).toBeVisible();
  await expect(disclosure.getByRole('list', { name: 'Runner setup' })).toContainText('Failed');
  await expect(teardown).toContainText('Lease elapsed; removal not confirmed');
  await expect(teardown).not.toContainText('holder released');
  const cleanup = teardown.getByRole('listitem').filter({ hasText: 'Runner reported lease cleanup' });
  await expect(cleanup).toBeVisible();
  await expect(cleanup.locator('time')).toHaveAttribute('datetime', at(22));
  await expect(disclosure.getByText('Measured usage')).toHaveCount(0);
  await expect(disclosure.getByRole('list', { name: 'Runner connection' })).toHaveCount(0);
});
