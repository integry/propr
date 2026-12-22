import { test, expect } from '@playwright/test';
import { AGENT_MODELS, AGENT_DEFAULTS } from '@propr/shared';

for (const width of [390, 1440]) {
  test(`model update applies manually and preserves the agent at ${width}px`, async ({ page }) => {
    const original = { ...AGENT_MODELS.codex[0], lifecycle: 'active' };
    const next = { ...original, id: 'gpt-release-next', name: 'Release Next', shortAlias: 'next', githubLabel: 'llm-codex-next', minAgentVersion: '0.180.0' };
    const compatible = { ...next, id: 'gpt-release-ready', name: 'Release Ready', minAgentVersion: '0.171.0' };
    const config = { ...AGENT_DEFAULTS.codex, id: 'a', alias: 'my-codex', type: 'codex', enabled: true,
      supportedModels: [original.id], defaultModel: original.id, cliVersionType: 'default' };
    const writes: string[] = [];
    let applied = false, checks = 0;
    const updatedAt = '2026-12-01T10:00:00Z';
    const catalog = () => ({ installed: { revision: applied ? 'new' : 'old', source: applied ? 'downloaded' : 'bundled',
      changedAt: applied ? updatedAt : null, agents: { codex: applied ? [original, next, compatible] : [original] } },
      available: applied ? null : { revision: 'new', changedAt: updatedAt }, check: applied ? 'current' : 'available' });
    await page.routeWebSocket('**/socket.io/**', socket => socket.close());
    await page.route('**/api/**', async route => {
      const path = new URL(route.request().url()).pathname;
      if (route.request().method() !== 'GET') writes.push(path);
      if (path === '/api/config/agents/model-catalog/apply') {
        expect(route.request().postDataJSON()).toEqual({ revision: 'new' });
        applied = true;
        return route.fulfill({ json: catalog() });
      }
      if (path === '/api/config/agents/model-catalog') { checks++; return route.fulfill({ json: catalog() }); }
      const responses: Record<string, unknown> = {
        '/api/auth/demo-mode': { demoMode: false },
        '/api/auth/user': { id: 'owner', login: 'owner', username: 'owner', displayName: 'Owner', role: 'admin',
          email: null, avatarUrl: null, permissions: ['instance.manage_agents'], authorizationSource: 'local' },
        '/api/config/agents': { agents: [config], cliVersionStates: [{ agentId: 'a', alias: config.alias, type: 'codex',
          status: 'preparing', configuredVersion: '0.181.0', effectiveVersion: '0.171.0', localCatalogVersion: '0.171.0' }] },
        '/api/agent-runtime-capabilities': { defaultRuntime: 'docker', activeRuntimes: ['docker'],
          runtimes: [{ runtime: 'docker', agentTypes: ['codex'], cliVersion: 'selectable' }], agents: [{ id: 'a', runtime: 'docker' }] },
        '/api/config/synthetic-agents': { synthetic_agents: [] }, '/api/config/agent-tank/status': { available: false },
        '/api/notifications/unread-count': { unreadCount: 0 }, '/api/notifications': { notifications: [], unreadCount: 0, nextCursor: null },
      };
      return route.fulfill(path in responses ? { json: responses[path] } : { status: 503, json: { error: 'Unavailable in catalog fixture' } });
    });
    await page.setViewportSize({ width, height: 900 });
    await page.goto('/ai-agents');
    if (width < 640) await page.getByRole('button', { name: 'Configuration', exact: true }).click();
    const update = page.getByRole('button', { name: 'Update model list' });
    await expect(update).toBeVisible();
    expect(checks).toBe(1);
    expect(applied).toBe(false);
    await update.focus();
    await page.keyboard.press('Enter');
    await expect(page.getByRole('region', { name: 'Model catalog updates' })).toContainText('Added: Release Next, Release Ready');
    await page.getByRole('button', { name: 'More actions for my-codex' }).click();
    await page.getByRole('menuitem', { name: 'Edit agent' }).click();
    const dialog = page.getByRole('dialog');
    await expect(dialog.getByText('Effective CLI: 0.171.0.', { exact: false })).toBeVisible();
    await expect(dialog.getByRole('checkbox', { name: 'Release Next' })).toBeDisabled();
    await expect(dialog.getByRole('checkbox', { name: 'Release Ready' })).not.toBeChecked();
    await dialog.getByRole('button', { name: 'Select all', exact: true }).click();
    await expect(dialog.getByRole('checkbox', { name: 'Release Ready' })).toBeChecked();
    await expect(dialog.getByRole('checkbox', { name: 'Release Next' })).not.toBeChecked();
    await expect(dialog.getByRole('radio', { name: `Set ${original.name} as default` })).toBeChecked();
    expect(writes.filter(p => p.startsWith('/api/config/'))).toEqual(['/api/config/agents/model-catalog/apply']);
  });
}
