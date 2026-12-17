import { expect, type Page } from '@playwright/test';

export const instanceId = 'c63a25da-fd5e-4a46-8fe1-566136e12289';
export const allowAll = { repositories: [] as string[], agents: [] as string[], autoApply: true };
export const emptyLibrary = { version: 1, instanceId, revision: 0, servers: [], skills: [], secrets: {}, skillBundles: [], createdAt: 0, updatedAt: 0, auditActor: '' };
export const bundleId = '075bb20e-4156-4f6c-a7e2-20fd6c8ba84e';
export const reviewBundle = { id: bundleId, instanceId, name: 'documentation-review', digest: 'd853bea9e15d14bc3881f84dd19a2cb940624fda943e677e6b6ac9cc31ff1009', files: 3, bytes: 8120, requirements: ['documentation.search'], source: { kind: 'github', repository: 'example/skills', commit: 'd66d0ad62a789374f81f7e1c4f5dbcc43319e1a6', directory: 'skills/documentation-review' }, createdAt: 1791907200000, auditActor: '1' };
export const catalogAgents = {
  agents: [{ alias: 'claude-main', kind: 'direct', type: 'claude', enabled: true, supportedModels: [] }, { alias: 'codex-main', kind: 'direct', type: 'codex', enabled: true, supportedModels: [] }],
  repositories: [{ name: 'example/docs', enabled: true }, { name: 'example/app', enabled: true }],
};
type Library = Omit<typeof emptyLibrary, 'servers' | 'skills' | 'secrets' | 'skillBundles'> & { servers: Record<string, unknown>[]; skills: Record<string, unknown>[]; secrets: Record<string, unknown>; skillBundles: unknown[] };

/**
 * A stateful library API: reads return the last saved revision, saves and the
 * single-item enable switch create the next one, so a reload shows what was saved.
 */
export async function libraryApi(page: Page, initial: Library, extra: { bundles?: unknown[]; catalog?: unknown[]; usage?: unknown } = {}) {
  const state = { library: initial, saves: [] as Record<string, unknown>[], toggles: [] as Record<string, unknown>[] };
  await page.route('**/api/instance/extensions/v1**', route => {
    const request = route.request(); const url = new URL(request.url());
    if (url.pathname.endsWith('/history')) return route.fulfill({ json: { revisions: [state.library] } });
    if (url.pathname.endsWith('/validate')) return route.fulfill({ json: { results: [{ name: 'documentation', reachable: true, status: 'reachable' }] } });
    if (request.method() === 'POST') {
      expect(request.headers()['x-propr-extensions']).toBe('1');
      const body = request.postDataJSON();
      if (url.pathname.endsWith('/items/enabled')) {
        state.toggles.push(body);
        const flip = (item: Record<string, unknown>) => ((body.item.kind === 'server' ? item.name === body.item.name : item.bundleId === body.item.bundleId) ? { ...item, enabled: body.enabled } : item);
        state.library = { ...state.library, revision: state.library.revision + 1, servers: state.library.servers.map(flip), skills: state.library.skills.map(flip) };
        return route.fulfill({ json: { library: state.library } });
      }
      if (url.pathname.endsWith('/library')) {
        state.saves.push(body);
        expect(body.expectedRevision).toBe(state.library.revision);
        const secrets = { ...state.library.secrets };
        // Package secret variables are keyed server/VARIABLE; their status belongs to the server.
        for (const [server, variable] of Object.keys(body.secrets).map(name => name.split('/'))) secrets[server] = variable ? { count: 1, configured: true, configuredEnv: [variable] } : { fields: ['bearerToken'], configured: true };
        const skillBundles = body.input.skills.map((skill: { bundleId: string }) => [reviewBundle, ...(extra.bundles ?? [])].find(b => (b as { id: string }).id === skill.bundleId));
        state.library = { ...state.library, ...body.input, secrets, skillBundles, revision: state.library.revision + 1, updatedAt: 1791907200000, auditActor: '1' };
        return route.fulfill({ json: { library: state.library } });
      }
      return route.fallback();
    }
    return route.fulfill({ json: { instanceId, library: state.library, bundles: extra.bundles ?? [], catalog: extra.catalog ?? [], usage: extra.usage } });
  });
  return state;
}

export async function openExtensions(page: Page, height?: number) {
  if (height) await page.setViewportSize({ width: 1280, height });
  await page.goto('/settings?tab=agent-extensions');
  return page.getByRole('region', { name: 'Skills & MCP servers', exact: true });
}
