import { z } from 'zod';
import { component } from './schemas.js';
import type { RouteDoc } from './types.js';

const isoDateTime = z.string().meta({ format: 'date-time' });

const McpSetup = component('McpSetup', z.object({
  enabled: z.boolean(),
  resource: z.url().optional(),
  reachability: z.enum(['public', 'local-only', 'connect-pending']),
  managedByConnect: z.boolean(),
  connectedAppsUrl: z.url().nullable(),
  moreApps: z.boolean(),
  apps: z.array(z.object({ id: z.string(), name: z.string(), lastUsedAt: isoDateTime.nullable().optional() })),
}));

export const MCP_SETUP_ROUTE_DOCS: Record<string, RouteDoc> = {
  'GET /api/instance/mcp/setup': {
    operationId: 'getMcpSetup',
    summary: 'Read MCP connection status and the current user’s connected apps',
    tags: ['System'],
    responses: {
      200: {
        description: 'Secret-free MCP resource and status, with a preview of the caller’s active direct OAuth grants. ProPR Connect manages its grants separately.',
        schema: McpSetup,
      },
    },
  },
};
