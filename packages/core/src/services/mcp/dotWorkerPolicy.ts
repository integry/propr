import { createHmac } from 'node:crypto';
import type { Knex } from 'knex';
import { DOT_OAUTH_REGISTRATION_KIND, parseTruthyEnvValue } from '@propr/shared';
import { deriveEncryptionKey, deriveKeyCheckValue, derivePublicOrigin, loadMcpAdminSettings, type McpAdminSettings } from './adminConfig.js';
import { dotWorkerPolicyEnabled, loadMcpConfig, type McpConfig } from './config.js';
import { deriveTunnelMcpEnvironment, isHostedTunnelMode, readExistingTunnelMcpEncryptionKey } from './tunnelMode.js';

/**
 * Read the worker's current runtime identity and policy directly. Unlike the
 * web status resolver this cannot initialize keys or consume cached settings.
 * The scheduler and OAuth authorization use the exact same eligibility check.
 */
export async function readDotWorkerRuntimePolicy(database: Knex, env = process.env): Promise<McpConfig | null> {
  if (env.MCP_ENABLED === 'false' || parseTruthyEnvValue(env.PROPR_DEMO_MODE)) return null;
  const settings = await loadMcpAdminSettings(database);
  const forced = env.MCP_ENABLED === 'true';
  const scopeCeiling = !forced || settings.explicitScopeCeiling ? settings.scopeCeiling : undefined;
  if (!dotWorkerPolicyEnabled({ scopeCeiling })) return null;
  if (isHostedTunnelMode(env)) {
    if (!forced && !settings.connectEnabled) return null;
    const key = env.MCP_ENCRYPTION_KEY ? undefined : await readExistingTunnelMcpEncryptionKey(env, database);
    if (!env.MCP_ENCRYPTION_KEY && !key) return null;
    const config = loadMcpConfig(deriveTunnelMcpEnvironment(env, key), { hostedTunnel: true });
    return config ? { ...config, scopeCeiling } : null;
  }
  if (forced) {
    const config = loadMcpConfig(env);
    return config ? { ...config, scopeCeiling } : null;
  }
  return readWebManagedPolicy(settings, env, scopeCeiling);
}

function readWebManagedPolicy(settings: McpAdminSettings, env: NodeJS.ProcessEnv, scopeCeiling: McpConfig['scopeCeiling']): McpConfig | null {
  if (!settings.enabled) return null;
  const origin = derivePublicOrigin(env);
  const encryptionKey = deriveEncryptionKey(env);
  const instanceId = env.MCP_INSTANCE_ID || settings.instanceId;
  if (!origin || !encryptionKey || !instanceId || !/^[a-zA-Z0-9_-]{8,128}$/.test(instanceId)) return null;
  if (settings.keyCheckValue && settings.keyCheckValue !== deriveKeyCheckValue(encryptionKey)) return null;
  return { origin, resource: `${origin}/api/mcp`, instanceId, encryptionKey, scopeCeiling };
}

/** Indexed namespace bound to the worker issuer, instance and encryption generation. */
export function dotOAuthRegistrationKind(config: Pick<McpConfig, 'instanceId' | 'origin' | 'encryptionKey'>): string {
  const namespace = createHmac('sha256', config.encryptionKey)
    .update(JSON.stringify(['propr:dot:oauth:registration:v2', config.instanceId, config.origin])).digest('hex');
  return `${DOT_OAUTH_REGISTRATION_KIND}:${namespace}`;
}
