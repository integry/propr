import { createHash } from 'node:crypto';
import type { Knex } from 'knex';
import { isValidMcpInstanceId, MCP_SCOPES, type McpConfig, type McpScope } from './config.js';

export const DEFAULT_UI_SCOPE_CEILING: McpScope[] = ['read', 'plan', 'review'];
const MCP_ENCRYPTION_CONTEXT = 'propr:mcp:v1';

export interface McpAdminSettings {
  enabled: boolean;
  instanceId?: string;
  keyCheckValue?: string;
  scopeCeiling: McpScope[];
  /** Whether an operator/admin has persisted an explicit ceiling. */
  explicitScopeCeiling?: boolean;
  connectEnabled: boolean;
}

export async function loadMcpAdminSettings(database: Knex): Promise<McpAdminSettings> {
  const rows = await database('mcp_admin_settings').select<Array<{ key: string; value: string }>>();
  const settings: McpAdminSettings = { enabled: false, scopeCeiling: DEFAULT_UI_SCOPE_CEILING, connectEnabled: true };
  for (const row of rows) {
    switch (row.key) {
      case 'enabled': settings.enabled = row.value === 'true'; break;
      case 'instance_id': settings.instanceId = row.value; break;
      case 'key_check_value': settings.keyCheckValue = row.value; break;
      case 'scope_ceiling': {
        settings.explicitScopeCeiling = true;
        try {
          const parsed: unknown = JSON.parse(row.value);
          if (Array.isArray(parsed)) settings.scopeCeiling = (parsed as string[]).filter(s => (MCP_SCOPES as readonly string[]).includes(s)) as McpScope[];
        } catch { /* ignore */ }
        break;
      }
      case 'connect_enabled': settings.connectEnabled = row.value !== 'false'; break;
    }
  }
  return settings;
}

export function deriveEncryptionKey(env: NodeJS.ProcessEnv): Buffer | undefined {
  if (env.MCP_ENCRYPTION_KEY) {
    const raw = Buffer.from(env.MCP_ENCRYPTION_KEY, 'base64');
    return raw.length === 32 ? raw : undefined;
  }
  const secret = env.PROPR_CREDENTIAL_ENCRYPTION_KEY?.trim()
    || env.SYSTEM_TASK_SECRET?.trim()
    || env.SESSION_SECRET?.trim();
  if (!secret) return undefined;
  return createHash('sha256').update(MCP_ENCRYPTION_CONTEXT).update('\0').update(secret).digest();
}

export function deriveKeyCheckValue(key: Buffer): string {
  return createHash('sha256').update('propr:mcp:key-check').update('\0').update(key).digest('hex');
}

/** The instance's public HTTPS API origin: MCP_PUBLIC_ORIGIN, API_PUBLIC_URL or GH_OAUTH_CALLBACK_URL, first HTTPS one. */
export function derivePublicOrigin(env: NodeJS.ProcessEnv): string | undefined {
  const candidates = [
    env.MCP_PUBLIC_ORIGIN,
    env.API_PUBLIC_URL ? (() => { try { return new URL(env.API_PUBLIC_URL!).origin; } catch { return undefined; } })() : undefined,
    env.GH_OAUTH_CALLBACK_URL ? (() => { try { return new URL(env.GH_OAUTH_CALLBACK_URL!).origin; } catch { return undefined; } })() : undefined,
  ];
  for (const c of candidates) {
    if (!c) continue;
    try {
      const u = new URL(c);
      if (u.protocol === 'https:') return u.origin;
    } catch { /* skip */ }
  }
  return undefined;
}

/** Pure web-managed policy shared by bootstrap, status and worker authorization. */
export function inspectWebManagedMcpPolicy(settings: McpAdminSettings, env: NodeJS.ProcessEnv) {
  const origin = derivePublicOrigin(env);
  const encryptionKey = deriveEncryptionKey(env);
  const expectedKeyCheckValue = encryptionKey && deriveKeyCheckValue(encryptionKey);
  const keyChanged = !!(settings.keyCheckValue && expectedKeyCheckValue && settings.keyCheckValue !== expectedKeyCheckValue);
  const instanceId = env.MCP_INSTANCE_ID || settings.instanceId;
  const diagnostics = { origin, encryptionKey, expectedKeyCheckValue, keyChanged, instanceId, scopeCeiling: settings.scopeCeiling };
  if (!settings.enabled) return { ...diagnostics, status: 'disabled' as const };
  if (!origin || !encryptionKey || !expectedKeyCheckValue) return { ...diagnostics, status: 'incomplete' as const };
  if (keyChanged) return { ...diagnostics, origin, status: 'key_changed' as const };
  return { ...diagnostics, origin, encryptionKey, expectedKeyCheckValue, status: 'ready' as const };
}

export function webManagedMcpConfig(policy: ReturnType<typeof inspectWebManagedMcpPolicy>, instanceId = policy.instanceId): McpConfig | null {
  if (policy.status !== 'ready' || !isValidMcpInstanceId(instanceId)) return null;
  return { origin: policy.origin, resource: `${policy.origin}/api/mcp`, instanceId,
    encryptionKey: policy.encryptionKey, scopeCeiling: policy.scopeCeiling };
}
