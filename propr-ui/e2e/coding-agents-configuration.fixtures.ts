import { expect, type Page, type Route } from '@playwright/test';
import { AGENT_MODELS } from '@propr/shared';
import type { AgentConfig } from '../src/api/proprTypes';

export function mockConfiguration(
  page: Page,
  agents: AgentConfig[],
  handleRequest: (route: Route, url: URL) => ReturnType<Route['fulfill']> | undefined,
  extraResponses: Record<string, unknown> = {},
) {
  const responses: Record<string, unknown> = {
    '/api/auth/demo-mode': { demoMode: false },
    '/api/auth/user': {
      id: 'configuration-fixture', login: 'configuration-fixture', username: 'configuration-fixture',
      displayName: 'Configuration Fixture', email: null, avatarUrl: null, role: 'admin',
      permissions: ['instance.manage_agents'], authorizationSource: 'local',
    },
    '/api/config/agents': { agents },
    '/api/config/synthetic-agents': { synthetic_agents: [] },
    '/api/config/agent-tank/status': { available: false },
    '/api/notifications/unread-count': { unreadCount: 0 },
    '/api/notifications': { notifications: [], unreadCount: 0, nextCursor: null },
    ...extraResponses,
  };
  return page.route('**/api/**', route => {
    const url = new URL(route.request().url());
    return handleRequest(route, url) ?? route.fulfill(url.pathname in responses
      ? { json: responses[url.pathname] }
      : { status: 503, json: { error: 'Unavailable in configuration fixture' } });
  });
}

export const piAstra = 'pi-openai-codex/gpt-6.2-astra';

export function piDiscoveryResponse(agent: AgentConfig) {
  return {
    agentId: agent.id,
    providers: ['openai-codex'],
    models: [
      { id: piAstra, model: 'gpt-6.2-astra', name: 'Pi GPT-6.2 Astra', shortName: 'GPT-6.2 Astra', contextWindowLabel: '1.05M', inCatalog: true },
      { id: 'pi-openai-codex/gpt-6-luna', model: 'gpt-6-luna', name: 'GPT-6 Luna', shortName: 'GPT-6 Luna', contextWindowLabel: '272K', inCatalog: false },
    ].map(model => ({ ...model, provider: 'openai-codex', thinking: true, images: true })),
    catalog: AGENT_MODELS.pi.map(model => ({
      id: model.id, provider: model.id.slice(3).split('/')[0], credentialed: model.id === piAstra,
    })),
    discoveredAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 300_000).toISOString(),
    cached: false,
  };
}

export async function mockPiSetup(page: Page, initial?: AgentConfig) {
  let pi = initial;
  let signedIn = false;
  await mockConfiguration(page, initial ? [initial] : [], (route, { pathname }) => {
    if (pathname === '/api/config/agents' && route.request().method() === 'POST') {
      [pi] = route.request().postDataJSON().agents;
      return route.fulfill({ json: { agents: [pi] } });
    }
    if (!pi) return;
    const base = `/api/agents/${pi.id}`;
    if (pathname === `${base}/credentials`) {
      return route.fulfill({ json: { agentId: pi.id, credentials: [], loginPresent: signedIn, piProviders: signedIn ? ['openai-codex'] : [] } });
    }
    if (pathname === `${base}/login-sessions`) {
      if (!initial) expect(pi).toMatchObject({ supportedModels: [] });
      if (!initial) expect(pi.defaultModel).toBeUndefined();
      expect(route.request().postDataJSON()).toEqual({ provider: 'openai-codex' });
      signedIn = true;
      return route.fulfill({ json: {
        id: 'fixture-login', agentId: pi.id, agentAlias: pi.alias, agentType: pi.type, provider: 'openai-codex',
        status: 'succeeded', output: '', createdAt: new Date().toISOString(),
      } });
    }
    if (pathname.startsWith(`${base}/discovered-models`)) {
      if (!initial) expect(signedIn).toBe(true);
      return route.fulfill({ json: piDiscoveryResponse(pi) });
    }
    if (pathname === `${base}/health`) {
      if (!initial || pi.defaultModel === piAstra) {
        return route.fulfill({ json: { agentId: pi.id, status: pi.defaultModel ? 'ready' : 'error', model: pi.defaultModel } });
      }
      return route.fulfill({ json: {
        agentId: pi.id, status: 'error', model: initial.defaultModel, errorCode: 'auth_required',
        error: signedIn ? 'Credentials are available for another Pi provider.' : 'No login is stored for this agent.',
        credentials: {
          status: 'not_ready', provider: 'anthropic',
          reason: signedIn ? 'different_provider_configured' : 'credentials_not_configured',
          providerStatuses: { anthropic: 'not_ready', 'openai-codex': signedIn ? 'ready' : 'not_ready', google: 'not_ready', openrouter: 'not_ready' },
        },
      } });
    }
  });
  return () => pi;
}
