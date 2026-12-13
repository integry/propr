import { expect, test } from '@playwright/test';
import { AGENT_DEFAULTS, AGENT_MODELS } from '@propr/shared';
import { mockConfiguration } from './coding-agents-configuration.fixtures';

const claude = {
  id: 'claude-config', type: 'claude' as const, alias: 'claude', enabled: true,
  dockerImage: 'propr/agent:test', configPath: AGENT_DEFAULTS.claude.configPath,
  supportedModels: AGENT_MODELS.claude.map(model => model.id), defaultModel: 'claude-opus-5-5',
};

for (const [name, width] of [['desktop', 1440], ['mobile', 320]] as const) {
  test(`${name} opens the full agent editor without moving the expanded model list`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await mockConfiguration(page, [claude], (route, { pathname }) => {
      if (/\/api\/agents\/[^/]+\/health$/.test(pathname)) return route.fulfill({ json: { agentId: pathname.split('/')[3], status: 'ready', model: 'fixture-model' } });
    });
    await page.goto('/ai-agents');
    if (name === 'mobile') await page.getByRole('button', { name: 'Configuration', exact: true }).click();
    const pane = page.getByTestId(name === 'mobile' ? 'ai-agents-mobile-configuration-scroll' : 'ai-agents-configuration-pane');
    const card = pane.locator('.coding-agent-card');
    await expect(card.getByText('Ready', { exact: true })).toBeVisible();
    const trigger = card.getByRole('button', { name: 'More actions for claude' });
    const model = card.getByRole('button', { name: 'Copy opus55', exact: true });
    const before = await model.boundingBox();
    expect(before).not.toBeNull();
    await trigger.click();
    const menu = card.getByRole('menu');
    await expect(menu).toBeInViewport({ ratio: 1 });
    expect(await model.boundingBox()).toEqual(before);
    const triggerBox = (await trigger.boundingBox())!;
    expect((await menu.boundingBox())!.y).toBeGreaterThanOrEqual(triggerBox.y + triggerBox.height);
    await menu.getByRole('menuitem', { name: 'Edit agent' }).click();
    await expect(menu).toHaveCount(0);
    const editor = page.getByRole('dialog', { name: 'Edit agent' });
    await expect(editor).toBeVisible();
    await expect(editor.getByRole('button', { name: 'Save Changes' })).toBeVisible();
    await editor.getByRole('button', { name: 'Cancel' }).click();
    await expect(editor).toHaveCount(0);
    expect(await model.boundingBox()).toEqual(before);

    // In a short viewport the menu must flip above the button, not expand the pane.
    await page.setViewportSize({ width, height: Math.ceil(triggerBox.y + triggerBox.height + 80) });
    await trigger.click();
    await expect(menu).toBeInViewport({ ratio: 1 });
    const overlay = (await menu.boundingBox())!;
    expect(overlay.y + overlay.height).toBeLessThanOrEqual((await trigger.boundingBox())!.y);
    await page.keyboard.press('Escape');
    await expect(trigger).toBeFocused();
  });
}
