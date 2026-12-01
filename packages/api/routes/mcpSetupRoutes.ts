import { isIPv4 } from 'node:net';
import type { Request, Response } from 'express';
import type { Knex } from 'knex';
import { isProprLoopbackHostname } from '@propr/shared';
import { loadMcpGrantActivity } from '../mcp/accessLog.js';
import { AGENT_RUN_MCP_CLIENT_ID } from '../mcp/agentRunGrants.js';
import { loadConnectedAppsPage } from '../mcp/browser.js';
import { derivePublicOrigin, resolveMcpConfig, resolveMcpStatus } from '../mcp/configResolver.js';
import { McpStore } from '../mcp/store.js';

function isLocalOrigin(origin: string): boolean {
  const host = new URL(origin).hostname.replace(/\.$/, '');
  return isProprLoopbackHostname(host)
    || host.endsWith('.local') || host.endsWith('.internal')
    || (!host.includes('.') && !host.startsWith('['))
    || (isIPv4(host) && /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.)/.test(host))
    || /^\[(f[cd]|fe[89ab])/i.test(host);
}

export function createMcpSetupHandler(database: Knex) {
  return async (req: Request, res: Response): Promise<void> => {
    const status = await resolveMcpStatus(database);
    const origin = status.origin ?? derivePublicOrigin(process.env);
    const resource = status.tunnelMode ? status.connectResource : status.resource ?? (origin && `${origin}/api/mcp`);
    // A configured HTTPS origin is a deployment signal, not an external probe.
    const reachability = status.tunnelMode
      ? status.connectMcp === 'registered' ? 'public' : 'connect-pending'
      : !origin || isLocalOrigin(origin) ? 'local-only' : 'public';
    const config = status.enabled ? await resolveMcpConfig(database) : null;
    const connectedAppsUrl = status.tunnelMode
      ? 'https://connect.propr.dev/connected-apps'
      : config && `${config.origin}/mcp/apps`;

    // Connect grants are issued and stored by Connect. The instance can only
    // enumerate grants it issued itself, never infer active grants from logs.
    const { grants, next } = config && !status.tunnelMode
      ? await loadConnectedAppsPage({ store: new McpStore(database, config.encryptionKey) }, req.user!.id, '', {
        include: grant => grant.clientId !== AGENT_RUN_MCP_CLIENT_ID && grant.resource === config.resource && grant.instanceId === config.instanceId,
      })
      : { grants: [], next: null };
    const activity = await loadMcpGrantActivity(database, grants.map(grant => grant.id));
    res.json({
      enabled: config !== null,
      resource,
      reachability,
      managedByConnect: !!status.tunnelMode,
      connectedAppsUrl,
      moreApps: next !== null,
      apps: grants.map(grant => {
        const lastSeen = activity?.get(grant.id)?.lastSeenAt;
        return {
          id: grant.id,
          name: grant.clientName,
          lastUsedAt: activity === null ? undefined : lastSeen == null ? null : new Date(lastSeen).toISOString(),
        };
      }),
    });
  };
}
