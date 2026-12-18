import { expect, test } from '@playwright/test';
import { installFixture, capture, openStep, step, type State } from './plugins.fixture';

/** A runner of the example plugin's runner type, as the runners status lists it. */
const exampleVm = (usedBy: string[]) => ({
  id: 'example-vm-pool', kind: 'plugin', builtIn: false, enabled: true, name: 'Example VM pool', os: null, arch: null, emulated: null,
  connection: 'not_applicable', lastSeenAt: null, capabilities: [], limits: { inferred: 2, inferredSource: null, operator: null, effective: 2 },
  running: 0, waiting: 0, waitReasons: { globalLimit: 0, agentCeiling: 0, runnerLimit: 0, recovering: 0, starting: 0 },
  rate: null, rateSource: 'none', hourlyUsd: null, packages: null, load: null, enrolment: null,
  provider: { plugin: 'example-pack', provider: 'vm', mode: 'host', maxMachines: 2, minWarm: 0, runsPerMachine: 2, idleSeconds: 600, joinTimeoutSeconds: 300, settings: {} },
  machines: [], usedBy, health: 'ok', atLimitSince: null,
});

test('an enabled runner provider plugin points at Settings → Runners until an agent lists one of its runners, on a phone', async ({ page }) => {
  const state: State = {
    installed: true, enabled: true, token: true, oauth: true, repositories: null, refuseUninstall: false, runnerProvider: true, settings: { verbosity: 'normal' }, runners: [],
  };
  await page.setViewportSize({ width: 390, height: 844 });
  await installFixture(page, state);
  await page.goto('/plugins/example-pack');
  const use = step(page, 'Use it');
  await expect(use).toHaveAttribute('data-current', 'true');
  await expect(use.getByTestId('plugin-runner-use')).toHaveText('No runner uses this plugin yet. Create one in Settings → Runners.');
  await expect(use.getByRole('link', { name: 'Settings → Runners' })).toHaveAttribute('href', '/settings?tab=runners');
  await expect(page.getByTestId('plugin-next-step')).toContainText('Next: 5. Use it.');
  for (const title of ['Install', 'Connect', 'Configure', 'Enable']) await expect(step(page, title)).toHaveAttribute('data-expanded', 'false');
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(overflow).toBeLessThanOrEqual(0);
  await capture(page, 'plugins-runner-provider-use-it-phone');

  state.runners = [exampleVm(['claude'])];
  await page.reload();
  await expect(step(page, 'Use it')).toHaveAttribute('data-done', 'true');
  await expect(page.getByTestId('plugin-next-step')).toHaveText('Set up. 1 runner uses this plugin, listed by 1 agent: claude.');
  await openStep(page, 'Use it');
  await expect(step(page, 'Use it').getByTestId('plugin-runner')).toHaveText('Example VM pool · listed by claude');
  await capture(page, 'plugins-runner-provider-in-use-phone');
});

/**
 * A plugin that contributes a runner provider: the install review says it can
 * start billable machines that will receive repository and agent credentials,
 * both in what it adds and in the runners.provision permission.
 * With PROPR_CAPTURE_PREVIEWS set it captures the install review.
 */
test('the install review of a runner provider plugin says it starts billable machines that receive credentials', async ({ page }) => {
  const state: State = { installed: false, enabled: false, token: false, oauth: false, repositories: null, refuseUninstall: false, runnerProvider: true };
  await page.setViewportSize({ width: 1440, height: 900 });
  await installFixture(page, state);
  await page.goto('/plugins/example-pack');
  const install = step(page, 'Install');
  // The essential consent warning is visible without opening the supplementary details.
  const permission = install.getByRole('list', { name: 'Permissions' }).getByRole('listitem').filter({ hasText: 'runners.provision' });
  await expect(permission).toBeVisible();
  await expect(permission).toContainText('billable machines');
  await expect(permission).toContainText('will receive repository and agent credentials');
  const contributionSummary = install.getByText('What it adds', { exact: true });
  await contributionSummary.click();
  const contributions = install.getByRole('list', { name: 'What it adds' });
  await expect(contributions).toBeVisible();
  await expect(contributions).toContainText('Adds the runner type Example VM: starts billable machines that each run several tasks on its service, which receive repository and agent credentials');
  await capture(page, 'plugins-runner-provider-install-review-desktop', install);
});
