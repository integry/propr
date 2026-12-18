import type { RouteDoc } from './types.js';

export const DOT_WORKER_ROUTE_DOCS: Record<string, RouteDoc> = {
  'POST /api/mcp/dot/checkout/:id': {
    operationId: 'postApiMcpDotCheckoutId',
    summary: 'Download the pinned checkout for a live Dot assignment',
    description: 'Use an empty POST on the same origin as the configured MCP endpoint. Only the assigned registered Dot worker with the current lease for a monitored repository can download the archive. Before using it, verify `X-ProPR-Dot-Commit` equals the assignment commit. Keep the bearer and lease out of URLs and logs.',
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
