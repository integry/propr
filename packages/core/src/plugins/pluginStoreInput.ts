import { PLUGIN_REPOSITORY_LIMIT, PLUGIN_REPOSITORY_PATTERN, PLUGIN_SECRET_PATTERN } from '@propr/shared';
import type { PluginOAuthClient } from './pluginContributions.js';
import { PluginError } from './pluginState.js';

/** Validation of the plugin store's request input that is not a manifest setting. */
const CLIENT_ID_PATTERN = /^[\x21-\x7e]{1,512}$/;

export function parseOAuthClient(value: unknown): PluginOAuthClient | null {
  if (value === null) return null;
  const invalid = () => new PluginError(400, 'client must be null or { clientId, clientSecret? }: a client id of 1 to 512 printable characters without spaces and an optional secret of 1 to 4096');
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => key !== 'clientId' && key !== 'clientSecret')) throw invalid();
  const { clientId, clientSecret } = value as Record<string, unknown>;
  if (typeof clientId !== 'string' || !CLIENT_ID_PATTERN.test(clientId)) throw invalid();
  if (clientSecret !== undefined && clientSecret !== null && (typeof clientSecret !== 'string' || !PLUGIN_SECRET_PATTERN.test(clientSecret))) throw invalid();
  return { clientId, ...(typeof clientSecret === 'string' ? { clientSecret } : {}) };
}

export function parseRepositories(value: unknown): string[] | null {
  if (value === null) return null;
  if (!Array.isArray(value) || value.length > PLUGIN_REPOSITORY_LIMIT || value.some(item => typeof item !== 'string' || !PLUGIN_REPOSITORY_PATTERN.test(item))) throw new PluginError(400, `repositories must be null or up to ${PLUGIN_REPOSITORY_LIMIT} owner/repo names`);
  const unique = [...new Set(value as string[])];
  return unique.length ? unique : null;
}
