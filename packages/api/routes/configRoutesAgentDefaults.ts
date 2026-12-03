import type * as configManager from '@propr/core';
import { db } from '@propr/core';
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
  const defaultError = validateExecutableSyntheticDefault(effectiveDefault, syntheticAgents, directAgents);
  if (defaultError) throw new ConfigRouteError(409, { error: defaultError });
}
