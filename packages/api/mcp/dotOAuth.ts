import { activeDotOAuthRegistrationIds, isGithubUserWhitelisted } from '@propr/core';
import { readDotWorkerRuntimePolicy } from '@propr/core/mcp';
import type { Knex } from 'knex';
import { resolveDurableInstanceAuthorization } from '../authorization.js';
import { DOT_WORKER_SCOPE, dotWorkerPolicyEnabled, dotWorkerResource, type DotWorkerScope, type McpConfig, type McpScope } from './config.js';
import { McpOAuthProvider } from './oauth.js';
import type { McpStore } from './store.js';

export type DotOAuthProvider = McpOAuthProvider<DotWorkerScope>;

export async function canAuthorizeDotWorker(ownerId: string, database: Knex): Promise<boolean> {
  const role = await resolveDurableInstanceAuthorization(ownerId, database);
  if (!role.permissions.includes('instance.manage_agents')) return false;
  const member = await database('instance_members').where({ github_user_id: ownerId }).first<{ github_username: string }>('github_username');
  return !!member && isGithubUserWhitelisted(member.github_username);
}

export function createDotWorkerOAuth(
  store: McpStore, config: McpConfig, scopeCeiling: () => McpScope[] | undefined = () => config.scopeCeiling,
): DotOAuthProvider {
  return new McpOAuthProvider(store, { ...config, resource: dotWorkerResource(config.origin) }, scopeCeiling, {
    scope: DOT_WORKER_SCOPE,
    enabled: () => dotWorkerPolicyEnabled({ scopeCeiling: scopeCeiling() }),
    current: async database => {
      const current = await readDotWorkerRuntimePolicy(database).catch(() => null);
      return !!current && current.origin === config.origin && current.instanceId === config.instanceId
        && current.encryptionKey.equals(config.encryptionKey);
    },
    canAuthorize: canAuthorizeDotWorker,
  });
}

/** OAuth-derived holders cannot collide with legacy configured worker IDs. */
export const dotOAuthHolder = (grantId: string): string => `oauth:${grantId}`;

export async function authenticateDotOAuthWorker(provider: DotOAuthProvider, bearer: string, database: Knex = provider.store.db) {
  if (!/^propr_mcp_[A-Za-z0-9_-]{43}$/.test(bearer)) return;
  const token = await provider.verifyAccessToken(bearer, database);
  if (token.resource.href !== provider.config.resource || !token.scopes.includes(DOT_WORKER_SCOPE)) return;
  return { id: dotOAuthHolder(token.extra.grantId), grantId: token.extra.grantId };
}

/** Authenticated grant state only; no connection or work observation is inferred. */
export async function validDotOAuthGrantIds(provider: DotOAuthProvider): Promise<string[]> {
  return provider.store.db.transaction(async tx => {
    const ids = await activeDotOAuthRegistrationIds(tx);
    // Only the current instance policy can validate the registered grants.
    // If this provider captured an older issuer or key, don't advertise them.
    const current = await readDotWorkerRuntimePolicy(tx);
    return current && dotWorkerResource(current.origin) === provider.config.resource &&
      current.instanceId === provider.config.instanceId && current.encryptionKey.equals(provider.config.encryptionKey)
      ? ids : [];
  });
}
