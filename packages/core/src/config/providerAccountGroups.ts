import { createHash } from 'node:crypto';
import path from 'node:path';
import { realpathSync } from 'node:fs';
import { DEFAULT_CONFIG_PATHS, resolveAgentTankCredentialPath, resolveConfigPath, resolveVibeExecutionConfigPath } from './agentConfigPaths.js';
import type { Knex } from 'knex';
import { isAccountGroupProvider, providerAccountAlias, reservedAccountAlias, type AccountGroupProvider, type SyntheticAgentConfig } from '@propr/shared';
import { db } from '../db/connection.js';
import logger from '../utils/logger.js';
import { getConfigWithClient, saveConfig } from './configStore.js';
import { loadSyntheticAgents } from './configManagerSyntheticAgents.js';
import type { AgentConfig } from './configManagerAgents.js';

const KEY = 'provider_account_groups';
type Client = Knex | Knex.Transaction;
type Account = Pick<AgentConfig, 'id' | 'type' | 'alias' | 'enabled' | 'supportedModels' | 'defaultModel' | 'configPath' | 'runtime' | 'envVars'>;
export interface AccountGroupRoute extends SyntheticAgentConfig { providerAccountType: AccountGroupProvider }
export function isProviderAccountRoute(config: SyntheticAgentConfig): config is AccountGroupRoute {
  return 'providerAccountType' in config && isAccountGroupProvider(config.providerAccountType);
}

export function isGroupDefaultSelector(alias: string, accounts: Pick<Account, 'alias'>[], pools: Pick<SyntheticAgentConfig, 'alias'>[]) {
  return reservedAccountAlias(alias) && ![...accounts, ...pools].some(row => row.alias === alias);
}

export async function loadProviderAccountGroups(client: Client = db): Promise<AccountGroupProvider[]> {
  const values = await getConfigWithClient<unknown>(KEY, [], client, true);
  if (!Array.isArray(values) || !values.every(isAccountGroupProvider)) throw new Error('Invalid provider account group configuration');
  return [...new Set(values)].sort();
}
export const saveProviderAccountGroups = (values: AccountGroupProvider[], client: Client = db) => saveConfig(KEY, values, client);

// The group identity cannot collide with user-created pool UUIDs. Member identity is independent
// of display order, and a replacement account with a reused alias does not inherit an old pin.
// Resolve *directory metadata* only. Never open login files or return paths or credentials in API responses.
function accountHome(account: Account): string | undefined {
  // Overrides may replace the credential store, user, OAuth token, command or provider URL.
  // Never authorize one credential with telemetry collected for a different one.
  if (Object.keys(account.envVars ?? {}).length) return;
  try {
    const configured = account.configPath || DEFAULT_CONFIG_PATHS[account.type];
    const raw = account.type === 'vibe' ? resolveVibeExecutionConfigPath({ ...account, configPath: configured })
      : resolveAgentTankCredentialPath(account.type, configured) ?? resolveConfigPath(configured);
    if (!raw) return;
    const absolute = path.resolve(raw);
    try { return realpathSync.native(absolute); }
    catch (error) { return (error as NodeJS.ErrnoException).code === 'ENOENT' ? absolute : undefined; }
  } catch { return; }
}

export function eligibleGroupAccounts(accounts: Account[], provider: AccountGroupProvider): Account[] {
  const seen = new Set<string>();
  return accounts.filter(row => row.enabled && row.type === provider && row.supportedModels.length)
    .sort((a, b) => a.alias.localeCompare(b.alias)).filter(row => {
      const home = accountHome(row);
      if (!home || seen.has(home)) return false;
      seen.add(home);
      return true;
    });
}

export function accountGroupMemberId(account: Account, model: string) {
  return createHash('sha256').update(JSON.stringify([account.type, account.id, account.alias, account.configPath, accountHome(account), account.runtime ?? process.env.PROPR_AGENT_RUNTIME ?? 'docker', model])).digest('hex');
}
export function projectProviderAccountGroups(providers: AccountGroupProvider[], accounts: Account[], pools: SyntheticAgentConfig[]): AccountGroupRoute[] {
  return providers.flatMap(provider => {
    const alias = providerAccountAlias(provider);
    const id = `provider-accounts/${provider}`;
    if ([...accounts, ...pools].some(row => row.alias === alias || row.id === id)) return [];
    const members = eligibleGroupAccounts(accounts, provider);
    const models = [...new Set(members.flatMap(account => account.supportedModels))].sort().map(model => ({
      id: model, enabled: true, strategy: 'round_robin' as const,
      members: members.filter(account => account.supportedModels.includes(model)).map(account => ({
        id: accountGroupMemberId(account, model), directAgentAlias: account.alias, model, enabled: true, priority: 100,
      })),
    }));
    if (!models.length) return [];
    const preferred = members.find(account => account.alias === provider)?.defaultModel ?? members[0]?.defaultModel;
    return [{ id, alias, enabled: true, providerAccountType: provider, models,
      defaultModel: models.find(model => model.id === preferred)?.id ?? models[0].id }];
  });
}

/** Read-only projection. Editing/exporting synthetic pools only ever returns the operator's own entries. */
export async function loadRoutableAgents(client: Client = db): Promise<SyntheticAgentConfig[]> {
  const pools = await loadSyntheticAgents(client);
  try {
    const providers = await loadProviderAccountGroups(client);
    if (!providers.length) return pools;
    const accounts = await getConfigWithClient<Account[]>('agents', [], client, true);
    return [...pools, ...projectProviderAccountGroups(providers, accounts, pools)];
  } catch {
    // Unavailable/invalid feature configuration revokes native facades only. An explicit
    // group request still fails closed, without taking existing physical and cross-agent routes down.
    logger.warn('Native provider account groups unavailable; retaining configured synthetic pools');
    return pools;
  }
}
