import type { Express, RequestHandler } from 'express';
import type { Knex } from 'knex';
import { DOT_WORKER_MCP_PATH, DOT_WORKER_RESOURCE_METADATA_PATH, DOT_WORKER_SCOPE, type McpConfig } from './config.js';
import { MCP_CONNECT_CONTRACT } from './connect.js';
import { createDotCheckoutHandler } from './dotCheckout.js';
import { DotCheckoutAdmission } from './dotCheckoutAdmission.js';
import { authenticateDotOAuthWorker, type DotOAuthProvider } from './dotOAuth.js';
import { authenticateDotWorker, serveDotOAuthWorkerRequest, serveDotWorkerRequest } from './dotWorker.js';
import type { DotPollRedis } from './dotWorkerPolling.js';

export function mountDotWorkerRoutes(app: Express, {
  gate, mcpJsonParser, services, workerOAuth: getOAuth, legacyEndpoint,
}: {
  gate: RequestHandler;
  mcpJsonParser: RequestHandler;
  services: { db: Knex; redisClient: DotPollRedis };
  workerOAuth: () => DotOAuthProvider;
  legacyEndpoint: () => Pick<McpConfig, 'instanceId' | 'resource'>;
}): void {
  const checkout = new DotCheckoutAdmission();
  app.get(DOT_WORKER_RESOURCE_METADATA_PATH, gate, (_req, res) => {
    const workerOAuth = getOAuth();
    res.set('Cache-Control', 'no-store').json({
      resource: workerOAuth.config.resource,
      authorization_servers: [`${workerOAuth.config.origin}/`],
      scopes_supported: [DOT_WORKER_SCOPE],
      bearer_methods_supported: ['header'],
      resource_name: 'ProPR Dot worker',
    });
  });

  const workerEndpoint: RequestHandler = async (req, res) => {
    res.set({ 'Cache-Control': 'no-store', 'X-ProPR-MCP-Contract': MCP_CONNECT_CONTRACT }).type('application/json');
    const workerOAuth = getOAuth();
    const bearer = /^Bearer ([^\s]+)$/i.exec(req.get('authorization') || '')?.[1];
    const fail = () => res.set('WWW-Authenticate',
      `Bearer resource_metadata="${workerOAuth.config.origin}${DOT_WORKER_RESOURCE_METADATA_PATH}", scope="${DOT_WORKER_SCOPE}"`)
      .status(401).json({ error: 'invalid_token' });
    if (!bearer) { fail(); return; }
    const deps = { db: services.db, redis: services.redisClient, endpoint: workerOAuth.config, checkout };
    let worker;
    try {
      if (bearer.startsWith('propr_dot_')) {
        const legacy = authenticateDotWorker(bearer);
        if (!legacy) { fail(); return; }
        // Keep legacy polling keyed to the original resource and allowlist.
        return await serveDotWorkerRequest(legacy, req, res, { ...deps, endpoint: legacyEndpoint() });
      }
      worker = await authenticateDotOAuthWorker(workerOAuth, bearer);
    } catch { if (!res.headersSent) fail(); else res.end(); return; }
    if (!worker) { fail(); return; }
    try { await serveDotOAuthWorkerRequest({ ...worker, provider: workerOAuth, bearer }, req, res, deps); }
    catch { if (!res.headersSent) res.status(503).json({ error: 'MCP_UNAVAILABLE' }); else res.end(); }
  };
  app.post('/api/mcp/dot/checkout/:id', gate, createDotCheckoutHandler(services.db, undefined, async bearer => {
    if (bearer.startsWith('propr_dot_')) return authenticateDotWorker(bearer);
    const worker = await authenticateDotOAuthWorker(getOAuth(), bearer);
    return worker && { id: worker.id, current: async () => (await authenticateDotOAuthWorker(getOAuth(), bearer))?.id === worker.id };
  }, checkout));
  app.all(DOT_WORKER_MCP_PATH, gate, mcpJsonParser, workerEndpoint);
}
