import { trimTrailingSlashes } from '@propr/shared';
import { isPublicMcpUrl } from '../agents/runtime/remote/runnerMcpForwardConfig.js';
import { ExtensionError } from './extensionProfileStore.js';

/** Reuse the existing container-reachable Core MCP URL, including a reverse
 * proxy path prefix. Operator URLs never put authentication values in args. */
export function extensionGatewayBaseUrl(environment: NodeJS.ProcessEnv = process.env, mcpEndpoint?: string): string {
  // A remote runtime reaches ProPR MCP at its own reachable URL; the gateway sits beside it.
  const endpoint = mcpEndpoint || environment.PROPR_AGENT_MCP_URL || `${trimTrailingSlashes(environment.PROPR_INTERNAL_API_URL || 'http://api:4000')}/api/mcp`;
  let url: URL; try { url = new URL(endpoint); } catch { throw new ExtensionError(503, 'Core gateway URL is invalid'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash || !/\/api\/mcp\/?$/.test(url.pathname)) throw new ExtensionError(503, 'Core gateway URL must name the credential-free Core MCP endpoint');
  url.pathname = url.pathname.replace(/\/api\/mcp\/?$/, '/api/extensions/mcp');
  return url.toString();
}

/**
 * An ordinary Docker issue run has no ProPR MCP grant to join the API-only
 * Compose network. On its default bridge the bundled "api" alias cannot
 * resolve. Prefer the configured public HTTPS API in that one topology;
 * never join a network or change the task's egress policy to make it work.
 */
export function dockerBridgeExtensionEndpoint(environment: NodeJS.ProcessEnv): string | undefined {
  if (environment.PROPR_AGENT_MCP_URL || environment.PROPR_AGENT_DOCKER_NETWORK) return undefined;
  const internal = trimTrailingSlashes(environment.PROPR_INTERNAL_API_URL || 'http://api:4000');
  if (internal !== 'http://api:4000' || !environment.API_PUBLIC_URL) return undefined;
  try {
    const url = new URL(environment.API_PUBLIC_URL);
    if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash || !isPublicMcpUrl(url.href)) return undefined;
    url.pathname = `${trimTrailingSlashes(url.pathname)}/api/mcp`;
    return url.toString();
  } catch { return undefined; }
}

/** The gateway URL, or undefined when it cannot be derived from this endpoint. */
export function tryExtensionGatewayBaseUrl(environment: NodeJS.ProcessEnv, mcpEndpoint?: string): string | undefined {
  try { return extensionGatewayBaseUrl(environment, mcpEndpoint); }
  catch { return undefined; }
}
