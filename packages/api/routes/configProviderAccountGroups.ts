import type { Request, Response } from 'express';
import type { RedisClientType } from 'redis';
import type { Knex } from 'knex';
import { AgentRegistry, loadProviderAccountGroups, saveProviderAccountGroups, loadSyntheticAgents, projectProviderAccountGroups, eligibleGroupAccounts, getConfigWithClient, type AgentConfig } from '@propr/core';
import { isAccountGroupProvider, providerAccountAlias, type AccountGroupProvider } from '@propr/shared';
import { SETTINGS_CONFIG_LOCK_KEY, withConfigLock } from './configHelpers.js';
import { saveThenPublishConfigUpdate } from './configRoutesPersistence.js';

// Use the very same projection as the scheduler; no filesystem paths, login identity or quota in this response.
async function describeGroups(trx: Knex.Transaction, providers?: AccountGroupProvider[]) {
  providers ??= await loadProviderAccountGroups(trx);
  if (!providers.length) return { providers, coverage: {} };
  const [accounts, pools] = await Promise.all([getConfigWithClient<AgentConfig[]>('agents', [], trx, true), loadSyntheticAgents(trx)]);
  const routes = projectProviderAccountGroups(providers, accounts, pools);
  const coverage = Object.fromEntries(providers.map(provider => {
    const models = routes.find(route => route.providerAccountType === provider)?.models ?? [];
    const aliases = new Set(models.flatMap(model => model.members.map(member => member.directAgentAlias)));
    return [provider, {
      accountIds: accounts.filter(account => aliases.has(account.alias)).map(account => account.id),
      models: Object.fromEntries(models.map(model => [model.id, model.members.length])),
    }];
  }));
  return { providers, coverage };
}

export function createProviderAccountGroupRoutes(redis: RedisClientType, database: Pick<Knex, 'transaction'>, publish: (subtype: string) => Promise<void>,
  refresh = () => AgentRegistry.getInstance().refresh()) {
  return {
    async getProviderAccountGroups(_req: Request, res: Response) {
      res.json(await database.transaction(trx => describeGroups(trx)));
    },
    async putProviderAccountGroup(req: Request, res: Response) {
      const provider = req.params.provider;
      const enabled = req.body?.enabled;
      if (!isAccountGroupProvider(provider) || typeof enabled !== 'boolean' || Object.keys(req.body).length !== 1) {
        res.status(400).json({ error: 'Choose a supported provider and supply enabled as a boolean.' });
        return;
      }
      const result = await withConfigLock(redis, SETTINGS_CONFIG_LOCK_KEY, async lock => {
        const previous = await database.transaction(trx => loadProviderAccountGroups(trx));
        if (previous.includes(provider) === enabled) return { status: 200, body: await database.transaction(trx => describeGroups(trx, previous)) };
        if (enabled) {
          const [accounts, pools] = await database.transaction(trx => Promise.all([getConfigWithClient<AgentConfig[]>('agents', [], trx, true), loadSyntheticAgents(trx)]));
          if ([...accounts, ...pools].some(row => row.alias === providerAccountAlias(provider) || row.id === `provider-accounts/${provider}`)) {
            return { status: 409, body: { error: 'An existing agent uses the automatic group identity; rename it before enabling this group.' } };
          }
          if (eligibleGroupAccounts(accounts, provider).length < 2) {
            return { status: 409, body: { error: 'Configure at least two enabled accounts with distinct credential homes, selected models and no environment overrides.' } };
          }
        }
        if (!enabled) {
          const settings = await database.transaction(trx => getConfigWithClient<Record<string, unknown>>('settings', {}, trx, true));
          if (settings.default_agent_alias === providerAccountAlias(provider)) {
            return { status: 409, body: { error: 'Select a different default agent before disabling its account group.' } };
          }
        }
        const providers = enabled ? [...previous, provider].sort() : previous.filter(item => item !== provider);
        return saveThenPublishConfigUpdate({
          save: () => database.transaction(trx => saveProviderAccountGroups(providers, trx)),
          publish: async () => { await publish('synthetic_agents_update'); await refresh(); },
          lock, publicationContext: 'provider_account_groups_update',
          committedErrorMessage: 'Account group was saved, but registry refresh failed. Reload before continuing.',
          successBody: await database.transaction(trx => describeGroups(trx, providers)),
        });
      });
      res.status(result.status).json(result.body);
    },
  };
}
