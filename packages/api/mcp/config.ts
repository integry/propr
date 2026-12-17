import { redactDetails, redactSecrets, type McpErrorEnvelope, type McpErrorStage } from './errorEnvelope.js';

export const MCP_SCOPES = ['read', 'plan', 'publish', 'execute', 'review', 'merge', 'deploy', 'manage'] as const;
export type McpScope = typeof MCP_SCOPES[number];

/** A separate protected resource. This is deliberately not an ordinary MCP scope. */
export const DOT_WORKER_MCP_PATH = '/api/mcp/dot';
export const DOT_WORKER_RESOURCE_METADATA_PATH = '/.well-known/oauth-protected-resource/api/mcp/dot';
export const DOT_WORKER_SCOPE = 'dot-worker' as const;
export type DotWorkerScope = typeof DOT_WORKER_SCOPE;

export function dotWorkerResource(origin: string): string { return `${origin}${DOT_WORKER_MCP_PATH}`; }
export function dotWorkerPolicyEnabled(config: Pick<McpConfig, 'scopeCeiling'>): boolean {
  return config.scopeCeiling === undefined || config.scopeCeiling.includes('execute');
}


export interface McpConfig {
  origin: string;
  resource: string;
  instanceId: string;
  encryptionKey: Buffer;
  /** Admin-configured upper bound on grantable scopes. Absent means every scope is grantable. */
  scopeCeiling?: McpScope[];
  connect?: { issuer: string; jwks: string; installationId: number; resource: string; tunnelId: string; relayToken: string };
}

function httpsUrl(value: string | undefined, name: string): string {
  if (!value) throw new Error(`MCP: ${name} is required`);
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password || url.hash || url.search) {
    throw new Error(`MCP: ${name} must be an HTTPS URL without credentials, query or fragment`);
  }
  return url.href;
}

export interface LoadMcpConfigOptions {
  /**
   * Hosted UI tunnel mode. The tunnel token stays with the cloudflared sidecar
   * there, so an enabled tunnel with its instance id is enough for Connect.
   */
  hostedTunnel?: boolean;
}

export function loadMcpConfig(env: NodeJS.ProcessEnv = process.env, options: LoadMcpConfigOptions = {}): McpConfig | undefined {
  if (env.MCP_ENABLED !== 'true') return undefined;
  const origin = new URL(httpsUrl(env.MCP_PUBLIC_ORIGIN, 'MCP_PUBLIC_ORIGIN')).origin;
  if (new URL(env.MCP_PUBLIC_ORIGIN!).pathname !== '/') throw new Error('MCP_PUBLIC_ORIGIN must have no path');
  if (!env.MCP_INSTANCE_ID || !/^[a-zA-Z0-9_-]{8,128}$/.test(env.MCP_INSTANCE_ID)) throw new Error('MCP_INSTANCE_ID must be a stable 8–128 character identifier');
  const encryptionKey = Buffer.from(env.MCP_ENCRYPTION_KEY || '', 'base64');
  if (encryptionKey.length !== 32) throw new Error('MCP_ENCRYPTION_KEY must contain 32 random bytes encoded as base64');
  const config: McpConfig = { origin, resource: `${origin}/api/mcp`, instanceId: env.MCP_INSTANCE_ID, encryptionKey };
  if (env.MCP_CONNECT_TRUST === 'true') {
    config.connect = loadConnectConfig(env, config.instanceId, options);
  }
  return config;
}

/** Largest serialized tool result (`data`) the executor returns; larger results are RESULT_TOO_LARGE. */
export const MAX_TOOL_RESULT_BYTES = 256 * 1024;

/**
 * Largest JSON body accepted at /api/mcp, enforced by the endpoint's own parser
 * before authentication, and by the SDK on a body it reads itself. It matches
 * the limit every MCP request already had under the API's default parser, so no
 * existing workflow changes. A 192 KiB upload is about 256 KiB as base64, and
 * long plans fit with room to spare. The SDK default is 4 MiB.
 */
export const MCP_MAX_REQUEST_BODY_BYTES = 1024 * 1024;

/**
 * Largest number of array elements plus object keys in one tool call's
 * arguments, checked by the SDK before schema validation and the tool itself.
 * Every bounded tool schema needs at most a tenth of it (mcpToolInputBudget.test.ts
 * computes them; the largest is a 50-issue plan whose items each name 20
 * prerequisites); synthetic agent compositions are the only unbounded inputs,
 * and this leaves them room for dozens of models with many members each.
 */
export const MCP_MAX_TOOL_INPUT_ELEMENTS = 15_000;

export class McpError extends Error {
  readonly stage: McpErrorStage | null;
  readonly retryable: boolean;
  readonly details?: Record<string, unknown>;

  constructor(
    public readonly code: string,
    message: string,
    public readonly status = 400,
    options: { stage?: McpErrorStage | null; retryable?: boolean; details?: Record<string, unknown> } = {},
  ) {
    super(message);
    this.name = 'McpError';
    this.stage = options.stage ?? null;
    this.retryable = options.retryable ?? false;
    this.details = options.details;
  }

  toEnvelope(): McpErrorEnvelope {
    return {
      code: this.code,
      message: redactSecrets(this.message),
      stage: this.stage,
      retryable: this.retryable,
      status: this.status,
      ...(this.details ? { details: redactDetails(this.details) } : {}),
    };
  }
}

const present = (value: unknown) => value !== undefined && value !== null && value !== '';

/** Reject anything but exactly one of `keys` (at most one when `optional`) with an INVALID_INPUT envelope. */
export function requireExactlyOne(args: Record<string, unknown>, keys: [string, string], options: { optional?: boolean } = {}): void {
  const given = keys.filter(key => present(args[key])).length;
  if (given === 1 || (given === 0 && options.optional)) return;
  const [first, second] = keys;
  throw new McpError('INVALID_INPUT', options.optional ? `Provide at most one of ${first} or ${second}.` : `Provide exactly one of ${first} or ${second}.`, 400, {
    stage: 'validation', details: { arguments: keys },
  });
}

function loadConnectConfig(env: NodeJS.ProcessEnv, instanceId: string, options: LoadMcpConfigOptions): McpConfig['connect'] {
  const installationId = Number(env.GH_INSTALLATION_ID);
  // Existing tunnel setup stores the registry UUID in PROPR_INSTANCE_ID. It
  // is a routing address, separate from the persistent MCP instance identity.
  const tunnelId = env.MCP_CONNECT_TUNNEL_ID || env.PROPR_INSTANCE_ID;
  if (!/^[1-9][0-9]*$/.test(env.GH_INSTALLATION_ID || '') || !Number.isSafeInteger(installationId) || installationId <= 0 || !env.PROPR_GH_RELAY_TOKEN?.startsWith('prt_')
    || !tunnelId || !/^[a-zA-Z0-9_-]{1,100}$/.test(tunnelId) || env.PROPR_UI_TUNNEL_ENABLED !== 'true' || (!env.PROPR_UI_TUNNEL_TOKEN && !options.hostedTunnel)) {
    throw new Error('MCP Connect requires GH_INSTALLATION_ID, PROPR_GH_RELAY_TOKEN, PROPR_INSTANCE_ID (or MCP_CONNECT_TUNNEL_ID) and an enabled configured UI tunnel');
  }
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{15,99}$/.test(instanceId)) throw new Error('Connect instance identity must be a persistent 16–100 character identifier');
  const issuer = httpsUrl(env.MCP_CONNECT_ISSUER || 'https://mcp.propr.dev', 'MCP_CONNECT_ISSUER').replace(/\/$/, '');
  if (new URL(issuer).pathname !== '/') throw new Error('MCP_CONNECT_ISSUER must be a bare HTTPS origin');
  return { issuer, jwks: `${issuer}/.well-known/jwks.json`, resource: `${issuer}/mcp`,
    installationId, tunnelId, relayToken: env.PROPR_GH_RELAY_TOKEN };
}
