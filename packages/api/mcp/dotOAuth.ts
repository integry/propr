import { activeDotOAuthRegistrationIds, isGithubUserWhitelisted } from '@propr/core';
import { InvalidTokenError } from '@modelcontextprotocol/sdk/server/auth/errors.js';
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
  const candidates = await activeDotOAuthRegistrationIds(provider.store.db);
  const validated = await Promise.all(candidates.map(async id => {
    try { return (await provider.grant(id)).id; }
    catch (error) {
      // Invalid rows and former administrators are not registrations.
      if (error instanceof InvalidTokenError) return null;
      throw error;
    }
  }));
  return validated.filter((id): id is string => id !== null);
}
