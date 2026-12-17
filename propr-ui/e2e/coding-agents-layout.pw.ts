import { expect, test } from '@playwright/test';
import { AGENT_DEFAULTS, AGENT_MODELS } from '@propr/shared';
import { mockConfiguration } from './coding-agents-configuration.fixtures';

const agents = (['antigravity', 'opencode'] as const).map(type => ({
  id: type, type, alias: type, enabled: true, dockerImage: 'propr/agent:test',
  configPath: AGENT_DEFAULTS[type].configPath,
  supportedModels: AGENT_MODELS[type].map(model => model.id),
  defaultModel: AGENT_MODELS[type][0].id,
}));

test('agent names stay on one line when the configuration pane is narrow', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const alias = 'custom-'.repeat(12);
  await mockConfiguration(page, [...agents, { ...agents[0], id: 'custom', alias }], () => undefined);
  await page.goto('/ai-agents');
  const configuration = page.getByTestId('ai-agents-configuration-pane');
  const names = configuration.locator('.coding-agent-name [title]');
  await expect(names).toHaveCount(agents.length + 1);
  for (const width of [250, 460, 495, 640]) {
    await configuration.locator('.coding-agent-card').evaluateAll((cards, size) => {
      for (const card of cards) (card as HTMLElement).style.width = size + 'px';
    }, width);
    for (const { type } of agents) {
      const label = configuration.locator(`.coding-agent-name [title="${type}"]`);
      expect(await label.evaluate(el => el.scrollWidth <= el.clientWidth && el.clientHeight <= parseFloat(getComputedStyle(el).lineHeight))).toBe(true);
    }
    await expect(configuration.getByRole('button', { name: `Expand ${alias} models` })).toBeVisible();
    await expect(configuration.getByTitle(alias, { exact: true })).toHaveCSS('text-overflow', 'ellipsis');
  }
});
