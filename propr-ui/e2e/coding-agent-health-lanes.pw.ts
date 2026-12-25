import { expect, test } from '@playwright/test';
import type { AgentHealthResult } from '../src/api/agentHealthApi';
import type { AgentConfig } from '../src/api/proprTypes';
import { mockConfiguration } from './coding-agents-configuration.fixtures';

function agent(type: AgentConfig['type'], model?: string): AgentConfig {
  return {
    id: type, alias: type, type, enabled: true, dockerImage: 'fixture',
    configPath: type === 'dot' ? '' : `~/.${type}`,
    supportedModels: model ? [model] : [], defaultModel: model,
  };
}

const agents = [
  agent('claude', 'claude-opus-5-5'), agent('antigravity', 'antigravity-gemini-3.8-flash'),
  agent('grok', 'grok-4-3'), agent('opencode', 'opencode-gpt-6.3-astra'),
  agent('pi'), agent('dot', 'dot-gpt-6.3-astra'),
];

const health: Record<string, Partial<AgentHealthResult>> = {
  antigravity: { status: 'error', errorCode: 'rate_limit', error: 'Antigravity quota resets in 70h 19m 9s.' },
  grok: { status: 'error', errorCode: 'runtime_unavailable', error: 'Start the worker and check the runtime connection.' },
  pi: { status: 'error', errorCode: 'unknown', error: 'No models configured. Edit this agent to add a model.' },
  dot: { status: 'error', errorCode: 'runtime_unavailable', dotSetupStatus: 'worker_not_configured' },
};

for (const width of [1440, 320]) {
  const hasTouch = width === 320;
  test.describe(`quiet health lanes at ${width}px`, () => {
    test.use({ hasTouch, viewport: { width, height: 900 } });
    test('retains real-provider actions and the external-worker checklist without full-width alerts', async ({ page }, testInfo) => {
      await mockConfiguration(page, agents, (route, { pathname, searchParams }) => {
        if (pathname === '/api/config/agent-tank/usage') return route.fulfill({ json: {
          enabled: true, agents: { antigravity: { name: 'antigravity', usage: { models: [{ model: 'Gemini Flash', percentUsed: 100 }] } } },
        } });
        const id = /^\/api\/agents\/([^/]+)\/health$/.exec(pathname)?.[1];
        if (!id) return;
        return route.fulfill({ json: { agentId: id, status: 'ready', ...(id !== 'grok' || searchParams.get('fresh') !== 'true' ? health[id] : {}) } });
      });
      await page.goto('/ai-agents');
      if (hasTouch) await page.getByRole('button', { name: 'Configuration', exact: true }).tap();
      const pane = page.getByTestId(hasTouch ? 'ai-agents-mobile-configuration-scroll' : 'ai-agents-configuration-pane');
      const card = (name: string) => pane.locator('.coding-agent-card').filter({
        has: page.getByRole('button', { name: `More actions for ${name}` }),
      });
      const quota = card('antigravity'), failed = card('grok'), pi = card('pi'), dot = card('dot');
      await expect(quota.getByRole('alert')).toContainText('Antigravity quota resets in 2 days and 22 hours.');
      await expect(failed.getByRole('alert')).toContainText('Start the worker and check the runtime connection.');
      await expect(pi.getByText('No models yet', { exact: true })).toBeVisible();
      await expect(pi.getByRole('button', { name: 'Edit models', exact: true })).toBeVisible();
      await expect(pi.getByRole('button', { name: 'Log in', exact: true })).toBeVisible();
      for (const provider of ['claude', 'opencode']) {
        await expect(card(provider).getByText('Ready', { exact: true })).toBeVisible();
        await expect(card(provider).getByTestId('agent-health-notice')).toHaveCount(0);
      }

      for (const row of await pane.getByTestId('agent-health-notice').all()) {
        expect(await row.evaluate(node => {
          const box = node.getBoundingClientRect();
          return getComputedStyle(node).backgroundColor === 'rgba(0, 0, 0, 0)' &&
            box.left >= 0 && box.right <= innerWidth && node.scrollWidth <= node.clientWidth + 1;
        })).toBe(true);
      }
      await dot.getByRole('button', { name: 'Expand dot configuration and models' }).click();
      const guide = dot.locator('details > summary').filter({ hasText: 'Dot worker setup' });
      const docs = dot.locator('a[href="https://docs.propr.dev/docs/features/dot-agent#connect-a-trusted-worker-once"]');
      await expect(guide).toBeVisible();
      await expect(docs).toBeHidden();
      await pane.screenshot({ path: testInfo.outputPath('health-lanes.png') });
      if (hasTouch) await guide.tap();
      else await guide.press('Enter');
      await expect(docs).toBeVisible();
      await pane.screenshot({ path: testInfo.outputPath('health-lanes-dot-open.png') });

      const usage = quota.getByRole('button', { name: 'View Quota / Usage' });
      await expect(usage).toHaveAttribute('aria-expanded', 'false');
      if (hasTouch) await usage.tap();
      else await usage.press('Enter');
      await expect(usage).toHaveAttribute('aria-expanded', 'true');
      await expect(quota.getByRole('region', { name: 'antigravity quota / usage' }).getByText('100%')).toBeVisible();
      const retry = failed.getByRole('button', { name: 'Check again' });
      if (hasTouch) await retry.tap();
      else {
        await retry.focus();
        await retry.press('Enter');
        await expect(failed.getByRole('button', { name: 'Expand grok models' })).toBeFocused();
      }
      await expect(failed.getByText('Ready', { exact: true })).toBeVisible();
    });
  });
}
