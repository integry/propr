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
  await configuration.getByRole('region', { name: 'Antigravity account group' }).getByRole('button', { name: /Antigravity accounts/ }).click();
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

test('status markers are centered on their own grid row on both sides of the layout breakpoint', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const fixtures = (['codex', 'claude', 'dot'] as const).map(type => ({
    id: type, type, alias: type, enabled: type !== 'claude', dockerImage: 'propr/agent:test',
    configPath: type === 'dot' ? '' : '~/' + type, supportedModels: [AGENT_MODELS[type][0].id],
  }));
  await mockConfiguration(page, fixtures, (route, { pathname }) => {
    const id = /^\/api\/agents\/([^/]+)\/health$/.exec(pathname)?.[1];
    if (id) return route.fulfill({ json: { agentId: id, status: 'ready' } });
  });
  await page.goto('/ai-agents');
  const pane = page.getByTestId('ai-agents-configuration-pane');
  for (const [type, status] of [['codex', 'Ready'], ['claude', 'Inactive'], ['dot', 'Configured']]) {
    const card = pane.locator('.coding-agent-card').filter({ has: page.getByRole('button', { name: 'More actions for ' + type }) });
    const badge = card.locator('.coding-agent-status').getByRole('status');
    await expect(badge).toHaveText(status);
    for (const width of [320, 459, 460, 640]) {
      await card.evaluate((el, size) => { (el as HTMLElement).style.width = size + 'px'; }, width);
      const offsets = await card.evaluate((el, wide) => {
        const center = (selector: string) => {
          const box = el.querySelector(selector)!.getBoundingClientRect();
          return box.top + box.height / 2;
        };
        // On narrow cards the path and badge share row two; controls span both rows.
        const row = center('.coding-agent-path');
        const parts = ['.coding-agent-status [role="status"]', '.coding-agent-status [aria-hidden]'];
        if (wide) parts.push('.coding-agent-name [title]', '.coding-agent-name [title] + span', '.coding-agent-name svg', '.coding-agent-actions label', '.coding-agent-actions button');
        return parts.map(part => Math.abs(center(part) - row));
      }, width >= 460);
      expect.soft(Math.max(...offsets), type + ' header at ' + width + 'px').toBeLessThanOrEqual(1);
    }
  }
});
