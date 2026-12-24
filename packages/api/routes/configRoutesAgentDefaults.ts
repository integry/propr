import type * as configManager from '@propr/core';
import { db, isGroupDefaultSelector, loadProviderAccountGroups, projectProviderAccountGroups } from '@propr/core';
import { validateExecutableSyntheticDefault } from '@propr/shared';
import { ConfigRouteError, loadPersistedSettingsRecord } from './configHelpers.js';

type DefaultAgentConfigStore = Pick<
  typeof configManager,
  'loadSettings' | 'loadSyntheticAgents' | 'loadAgents'
>;

export async function validateDefaultAgentSetting(
  settings: Record<string, unknown>,
  configStore: DefaultAgentConfigStore,
): Promise<void> {
  const [currentSettings, syntheticAgents, directAgents] = await Promise.all([
    loadPersistedSettingsRecord(configStore),
    configStore.loadSyntheticAgents(db),
    configStore.loadAgents({ fresh: true }),
  ]);
  const effectiveDefault = typeof settings.default_agent_alias === 'string'
    ? settings.default_agent_alias
    : typeof currentSettings.default_agent_alias === 'string'
      ? currentSettings.default_agent_alias.trim()
      : '';
  const groupDefault = isGroupDefaultSelector(effectiveDefault, directAgents, syntheticAgents);
  const groups = groupDefault ? projectProviderAccountGroups(await loadProviderAccountGroups(), directAgents, syntheticAgents) : [];
  if (groupDefault && !groups.some(group => group.alias === effectiveDefault)) throw new ConfigRouteError(409, { error: 'Selected provider account group is not available.' });
  const defaultError = validateExecutableSyntheticDefault(effectiveDefault, [...syntheticAgents, ...groups], directAgents);
  if (defaultError) throw new ConfigRouteError(409, { error: defaultError });
}

export async function providerGroupsForDefault(current: string | undefined, previous: configManager.AgentConfig[], next: configManager.AgentConfig[], pools: import('@propr/shared').SyntheticAgentConfig[]) {
  if (!current || !isGroupDefaultSelector(current, previous, pools)) return [];
  const groups = projectProviderAccountGroups(await loadProviderAccountGroups(), next, pools);
  return groups.some(group => group.alias === current) ? groups : undefined;
}
