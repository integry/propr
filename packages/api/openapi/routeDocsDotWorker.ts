import { JsonObject } from './schemas.js';
import type { RouteDoc } from './types.js';

export const DOT_WORKER_ROUTE_DOCS: Record<string, RouteDoc> = {
  'GET /.well-known/oauth-protected-resource/api/mcp/dot': {
    operationId: 'getDotWorkerProtectedResourceMetadata',
    summary: 'Discover the separate Dot worker OAuth resource',
    description: 'RFC 9728 metadata for the dedicated Dot worker endpoint. ProPR reuses the same OAuth issuer with an explicitly approved dot-worker scope and exact worker audience.',
    tags: ['MCP'],
    responses: {
      200: { description: 'Protected resource metadata.', schema: JsonObject },
      404: { description: 'MCP is disabled on this instance.' },
    },
  },
  'POST /api/mcp/dot': {
    operationId: 'dotWorkerMcpRequest',
    summary: 'Call the dedicated Dot worker transport',
    description: 'The worker can only access ProPR-dispatched work through its live assignment lease. Normal MCP grants cannot claim work. Git publication and administrative tools are not exposed.',
    tags: ['MCP'],
    requestBody: { schema: JsonObject, description: 'An MCP JSON-RPC request or notification.' },
    responses: {
      200: { description: 'JSON-RPC response.', schema: JsonObject },
      202: { description: 'Notification accepted.' },
      401: { description: 'Missing, expired, revoked or wrong-audience worker access token.' },
      404: { description: 'MCP is disabled on this instance.' },
    },
  },
  'POST /api/mcp/dot/checkout/:id': {
    operationId: 'postApiMcpDotCheckoutId',
    summary: 'Download the pinned checkout for a live Dot assignment',
    description: 'Use an empty POST on the same origin as the configured MCP endpoint. Only the assigned Dot worker, authenticated with a worker-only OAuth token or an explicitly configured legacy bearer, may download the archive using its current lease for an enabled monitored repository. Before using it, verify `X-ProPR-Dot-Commit` equals the assignment commit. Keep the bearer and lease out of URLs and logs.',
    tags: ['MCP'],
    pathParams: { id: 'UUID of the claimed Dot assignment.' },
    headers: [
      { name: 'X-ProPR-Dot-Repository', required: true, maxLength: 255, description: 'Repository handle (`owner/repo`) from the assignment.' },
      { name: 'X-ProPR-Dot-Lease', required: true, pattern: '^[a-f0-9]{64}$', description: 'Current lease from the assignment.' },
    ],
    errors: 'empty',
    responses: {
      200: {
        description: 'Uncompressed tar archive of tracked files at the pinned assignment commit.',
        contentType: 'application/x-tar',
        binary: true,
        headers: [
          { name: 'X-ProPR-Dot-Commit', required: true, description: 'Exact Git commit exported by the archive.' },
          { name: 'Content-Disposition', required: true, description: 'Download attachment (`checkout.tar`).' },
        ],
      },
      401: { description: 'Missing or invalid worker authentication, request headers, or assignment ID. Empty body.' },
      404: { description: 'MCP is disabled, or the checkout is unavailable or not authorized for this worker and lease. Empty body.' },
      429: {
        description: 'There are too many checkout downloads in progress, or this assignment is already downloading. Empty body.',
        headers: [{ name: 'Retry-After', required: true, description: 'How many seconds to wait before retrying.' }],
      },
    },
  },
};
