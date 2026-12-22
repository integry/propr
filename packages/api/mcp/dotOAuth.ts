import { activeDotOAuthRegistrations, canAuthorizeDotWorker, type ActiveDotOAuthRegistration } from '@propr/core';
import { readDotWorkerRuntimePolicy, sameMcpIdentity } from '@propr/core/mcp';
import type { Knex } from 'knex';
import { DOT_WORKER_SCOPE, dotWorkerPolicyEnabled, dotWorkerResource, type DotWorkerScope, type McpConfig, type McpScope } from './config.js';
import { McpOAuthProvider } from './oauth.js';
import type { McpStore } from './store.js';

export type DotOAuthProvider = McpOAuthProvider<DotWorkerScope>;

export { canAuthorizeDotWorker };

export { dotWorkerRepositoryPattern, monitoredDotWorkerRepositories } from '@propr/core';

export function createDotWorkerOAuth(
  store: McpStore, config: McpConfig, scopeCeiling: () => McpScope[] | undefined = () => config.scopeCeiling,
): DotOAuthProvider {
  return new McpOAuthProvider(store, { ...config, resource: dotWorkerResource(config.origin) }, scopeCeiling, {
    scope: DOT_WORKER_SCOPE,
    enabled: () => dotWorkerPolicyEnabled({ scopeCeiling: scopeCeiling() }),
    current: async database => {
      const current = await readDotWorkerRuntimePolicy(database).catch(() => null);
      return !!current && sameMcpIdentity(current, config);
    },
    canAuthorize: canAuthorizeDotWorker,
  });
}

/** OAuth-derived holders cannot collide with legacy configured worker IDs. */
export const dotOAuthHolder = (grantId: string): string => `oauth:${grantId}`;

export async function authenticateDotOAuthWorker(provider: DotOAuthProvider, bearer: string, database: Knex = provider.store.db) {
  if (!/^propr_mcp_[A-Za-z0-9_-]{43}$/.test(bearer)) return;
  const token = await provider.verifyAccessToken(bearer, database);
  if (token.resource.href !== provider.config.resource || !token.scopes.includes(DOT_WORKER_SCOPE) || !token.extra.workerGeneration) return;
  return { id: dotOAuthHolder(token.extra.grantId), grantId: token.extra.grantId, generation: token.extra.workerGeneration };
}

/** Authenticated grant state only; no connection or work observation is inferred. */
export async function validDotOAuthGrantIds(provider: DotOAuthProvider): Promise<string[]> {
  return (await validDotOAuthRegistrations(provider)).map(registration => registration.id);
}

export async function validDotOAuthRegistrations(provider: DotOAuthProvider): Promise<ActiveDotOAuthRegistration[]> {
  return provider.store.db.transaction(async tx => {
    const registrations = await activeDotOAuthRegistrations(tx);
    // Only the current instance policy can validate the registered grants.
    // If this provider captured an older issuer or key, don't advertise them.
    const current = await readDotWorkerRuntimePolicy(tx);
    return current && sameMcpIdentity(current, provider.config) && dotWorkerResource(current.origin) === provider.config.resource
      ? registrations : [];
  });
}
