import { expect, test } from '@playwright/test';
import { installFixture, capture, step, type State } from './plugins.fixture';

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
  await expect(install.getByRole('list', { name: 'What it adds' })).toContainText('Adds the runner type Example VM: starts billable machines that each run several tasks on its service, which receive repository and agent credentials');
  const permission = install.getByRole('list', { name: 'Permissions' }).getByRole('listitem').filter({ hasText: 'runners.provision' });
  await expect(permission).toContainText('billable machines');
  await expect(permission).toContainText('will receive repository and agent credentials');
  await capture(page, 'plugins-runner-provider-install-review-desktop', install.getByText('What it adds'));
});
