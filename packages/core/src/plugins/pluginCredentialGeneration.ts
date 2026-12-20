import { unsealExtensionSecrets } from '../extensions/privateSecrets.js';
import { createHash } from 'node:crypto';
import type { Knex } from 'knex';

/** A version of the randomized sealed row, never a hash of the plaintext credential. */
export const pluginCredentialGeneration = (sealed: string): string => createHash('sha256').update(sealed).digest('hex');

/** Authenticated connection scope: other instances, plugins and names cannot open this row. */
export const pluginSecretIdentity = (instanceId: string, pluginId: string, connection: string) => `plugin/${instanceId}/${pluginId}/${connection}`;

export function unsealPluginCredential(sealed: string, identity: string, environment: NodeJS.ProcessEnv, observe?: (generation: string) => void): string | null {
  const value = unsealExtensionSecrets(sealed, identity, environment).value ?? null;
  if (value) observe?.(pluginCredentialGeneration(sealed));
  return value;
}

export interface PluginCredentialBinding { connection: string; generation: string }

/** Look up only the exact connection; another connection's save is not evidence this one changed. */
export async function currentPluginCredential(database: Knex, pluginId: string, connection: string): Promise<string | null> {
  const row = await database('plugin_secrets').where({ plugin_id: pluginId, connection_name: connection }).first('sealed');
  return row ? pluginCredentialGeneration(row.sealed) : null;
}

/** Correlate only the terminal error's exact response, not an earlier handled error or the latest request. */
export function trackRunnerCredentialUse() {
  const rejected = new WeakMap<object, PluginCredentialBinding>();
  // Bounded by declared connections, not the number of HTTP requests.
  const accepted = new Map<string, PluginCredentialBinding>();
  let credentialRefusal: PluginCredentialBinding | undefined;
  return {
    observeCredential(response: object, status: number, binding: PluginCredentialBinding) {
      if (status === 401 || status === 403) rejected.set(response, binding);
      if (status >= 200 && status < 300) accepted.set(binding.connection, binding);
    },
    onErrorCause(cause: unknown) { if (typeof cause === 'object' && cause) credentialRefusal = rejected.get(cause); },
    result: () => ({ credentialRefusal, acceptedCredentials: [...accepted.values()] }),
  };
}
