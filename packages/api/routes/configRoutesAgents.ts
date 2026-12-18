import { assertConfigRevision } from './configRevision.js';
import { reconcileDotSubagentDefaults } from './configDotSubagentDefaults.js';
import { Request, Response } from 'express';
import { db, isStockDotAgent, logger, planStockDotAgentSave, STOCK_DOT_SUBAGENT_DEFAULTS_CONFIG_KEY } from '@propr/core';
import * as configManager from '@propr/core';
import { AgentRegistry } from '@propr/core';
import type { AgentConfig } from '@propr/core';
import type { Knex } from 'knex';
import {
  findSyntheticReferencesToDirectAgent,
  validateSyntheticAgentReferences,
  validateExecutableSyntheticDefault,
  redactAgentConfigsSecrets,
  restoreRedactedAgentEnvVars,
  type SyntheticAgentConfig,
} from '@propr/shared';
import { withConfigLock, SETTINGS_CONFIG_LOCK_KEY, buildMergedSettings, stripSpecializedSettings, loadPersistedSettingsRecord, type ConfigLockContext } from './configHelpers.js';
import type { AgentConfigStore, AgentRegistrySync, AgentsRoutesDeps, ApplyAgentsUpdateParams, ApplyAgentsUpdateResult, PersistAgentConfigurationResult, PublishAgentUpdatesParams, RollbackAgentConfigStateParams } from './configRoutesAgentsTypes.js';
import { DEFAULT_PREPARATION_DEPS, loadProcessedAgents, prepareAgentsUpdate, resolveDefaultAgentAlias } from './configRoutesAgentsPreparation.js';
import { createAgentRuntimePatch } from './configRoutesAgentRuntimePatch.js';
import { buildAgentsUpdateSuccessBody, loadAgentCliVersionStates } from './configRoutesAgentsCliVersions.js';
export { loadAgentCliVersionStates } from './configRoutesAgentsCliVersions.js';
export { validateDefaultAgentSetting } from './configRoutesAgentDefaults.js';
const buildAgentPreparationError = (error: string, code?: string) => code ? { code, error } : { error };
function validateDirectAgentUpdateIntegrity(
  previousAgents: AgentConfig[],
  processedAgents: AgentConfig[],
  syntheticAgents: SyntheticAgentConfig[],
): ApplyAgentsUpdateResult | undefined {
  const proposedAliases = new Set(processedAgents.map(agent => agent.alias));
  const removalConflicts = previousAgents.flatMap(agent => {
    if (proposedAliases.has(agent.alias)) return [];
    const references = findSyntheticReferencesToDirectAgent(syntheticAgents, agent.alias);
    return references.length > 0 ? [{ alias: agent.alias, references }] : [];
  });
  if (removalConflicts.length > 0) {
    const details = removalConflicts
      .map(conflict => `Direct agent '${conflict.alias}' is referenced by ${conflict.references.join(', ')}`)
      .join('; ');
    return {
      status: 409,
      body: { error: `${details}. Remove those synthetic pool members before deleting the direct agent.` },
    };
  }

  const referenceValidation = validateSyntheticAgentReferences(syntheticAgents, processedAgents);
  return referenceValidation.errors.length > 0
    ? { status: 400, body: { error: referenceValidation.errors.join('; ') } }
    : undefined;
}
async function rollbackAgentConfigState({
  configStore,
  registry,
  previousAgents,
  currentDefault,
  defaultChanged,
  database,
  lock,
  errorContext,
  runtimeOnly
}: RollbackAgentConfigStateParams): Promise<boolean> {
  try {
    const { settingsWereUpdated } = await persistAgentConfigurationAtomically({
      configStore,
      agents: previousAgents,
      previousAgents,
      settingsPatch: defaultChanged ? { default_agent_alias: currentDefault } : null,
      database,
      lock
    });
    if (settingsWereUpdated) {
      await configStore.handleSettingsSaveSideEffects();
    }
    await lock?.assertLockHeld();
    await registry.refresh({ afterConfigWrite: true, ...(runtimeOnly && { runtimeOnly }) });
    await lock?.assertLockHeld();
    if (!runtimeOnly) registry.setDefaultAgentAlias(currentDefault ?? null);
    return true;
  } catch (rollbackError) {
    if (lock?.hasLockBeenLost()) {
      throw rollbackError;
    }
    console.error(errorContext ?? 'Failed to roll back agent configuration after agents update failure:', rollbackError);
    return false;
  }
}
async function persistAgentConfigurationAtomically({
  configStore,
  agents,
  previousAgents,
  isAliasReferenced,
  settingsPatch,
  database,
  lock
}: {
  configStore: AgentConfigStore;
  agents: AgentConfig[];
  previousAgents: AgentConfig[];
  isAliasReferenced?: (alias: string) => boolean;
  settingsPatch: Record<string, unknown> | null;
  database: Pick<Knex, 'transaction'>;
  lock?: ConfigLockContext;
}): Promise<PersistAgentConfigurationResult> {
  let trx: Knex.Transaction | null = null;
  let committed = false;
  try {
    await lock?.assertLockHeld();
    const mergedSettings = settingsPatch === null ? null
      : buildMergedSettings(stripSpecializedSettings(await loadPersistedSettingsRecord(configStore)), settingsPatch);
    const settingsWereUpdated = mergedSettings !== null;
    trx = await database.transaction();
    const persisted = planStockDotAgentSave(agents, previousAgents, isAliasReferenced);
    await configManager.saveConfig('agents', persisted.agents, trx);
    if (persisted.stockDefaults !== undefined) {
      await configManager.saveConfig(STOCK_DOT_SUBAGENT_DEFAULTS_CONFIG_KEY, persisted.stockDefaults, trx);
    }
    if (settingsWereUpdated) {
      await configManager.saveConfig('settings', mergedSettings, trx);
    }
    await lock?.assertLockHeld();
    await trx.commit();
    committed = true;
    lock?.markCommitted();
    return { settingsWereUpdated };
  } catch (error) {
    if (trx && !committed) {
      try {
        await trx.rollback();
      } catch {
        // Ignore rollback failures after a failed transaction; the original error is more useful.
      }
    }
    throw error;
  }
}
async function applyCommittedAgentsUpdate({
  configStore,
  registry,
  previousAgents,
  currentDefault,
  newDefault,
  settingsWereUpdated,
  defaultChanged,
  database,
  lock,
  runtimeOnly
}: {
  configStore: AgentConfigStore;
  registry: AgentRegistrySync;
  previousAgents: AgentConfig[];
  currentDefault: string | undefined;
  newDefault: string | undefined;
  settingsWereUpdated: boolean;
  defaultChanged: boolean;
  database: Pick<Knex, 'transaction'>;
  lock?: ConfigLockContext;
  runtimeOnly?: boolean;
}): Promise<ApplyAgentsUpdateResult | void> {
  try {
    if (settingsWereUpdated) {
      await configStore.handleSettingsSaveSideEffects();
    }
    await lock?.assertLockHeld();
    await registry.refresh({ afterConfigWrite: true, ...(runtimeOnly && { runtimeOnly }) });
    await lock?.assertLockHeld();
    if (!runtimeOnly) registry.setDefaultAgentAlias(newDefault ?? null);
  } catch (refreshError) {
    const rollbackSucceeded = await rollbackAgentConfigState({
      configStore,
      registry,
      previousAgents,
      currentDefault,
      defaultChanged,
      database,
      lock,
      runtimeOnly,
      errorContext: 'Failed to roll back agent configuration after live apply failure:'
    });
    console.error('Failed to apply agent configuration after commit:', refreshError);
    if (!rollbackSucceeded) {
      return {
        status: 500,
        body: {
          error: 'Failed to apply committed agent configuration to the live registry, and automatic rollback did not complete. Persisted config may be out of sync with the live registry.',
          out_of_sync: true
        }
      };
    }
    return { status: 500, body: { error: 'Failed to apply agent configuration to the live registry' } };
  }
}
async function publishAgentUpdates({
  processedAgents,
  defaultChanged,
  publishConfigUpdate,
  logActivityHelper,
  username,
  runtimeOnly
}: PublishAgentUpdatesParams): Promise<void> {
  await publishConfigUpdate(runtimeOnly ? 'agent_runtime_update' : 'agents_update');
  if (defaultChanged) {
    await publishConfigUpdate('settings_update');
  }
  try {
    await logActivityHelper(`Updated agents configuration (${processedAgents.length} agents)`, 'agents-update', 'agents_updated', username);
  } catch (error) {
    console.error('Failed to log agents configuration update activity:', error);
  }
}
function resolveUpdatedDefaultAgent(
  processedAgents: AgentConfig[],
  syntheticAgents: SyntheticAgentConfig[],
  currentDefault: string | undefined,
): string | undefined {
  return syntheticAgents.some(agent => agent.enabled && agent.alias === currentDefault)
    ? currentDefault
    : resolveDefaultAgentAlias(processedAgents, currentDefault);
}
async function loadSyntheticAgents(configStore: AgentConfigStore): Promise<SyntheticAgentConfig[]> {
  return configStore.loadSyntheticAgents ? configStore.loadSyntheticAgents(db) : [];
}
async function resolveAgentUpdateDefaults(
  configStore: AgentConfigStore,
  processedAgents: AgentConfig[],
  syntheticAgents: SyntheticAgentConfig[],
  previousAgents: AgentConfig[],
): Promise<ApplyAgentsUpdateResult | {
  currentDefault: string | undefined;
  newDefault: string | undefined;
  defaultChanged: boolean;
}> {
  const settings = await loadPersistedSettingsRecord(configStore);
  const currentDefault = (settings as Record<string, unknown>).default_agent_alias as string | undefined;
  const defaultError = validateExecutableSyntheticDefault(
    currentDefault?.trim() || '',
    syntheticAgents,
    processedAgents,
  );
  if (defaultError) return { status: 409, body: { error: defaultError } };
  // The no-config Claude agent is registered at runtime, not in the Settings rows.
  const preservesImplicitDefault = currentDefault === 'default' && previousAgents.length === 1
    && planStockDotAgentSave(processedAgents, previousAgents).agents.length === 0;
  const newDefault = preservesImplicitDefault ? currentDefault : resolveUpdatedDefaultAgent(processedAgents, syntheticAgents, currentDefault);
  return { currentDefault, newDefault, defaultChanged: newDefault !== currentDefault };
}

function disableRemovedStockDotAgent(previousAgents: AgentConfig[], processedAgents: AgentConfig[]): ApplyAgentsUpdateResult | undefined {
  const stock = previousAgents.find(isStockDotAgent);
  if (!stock || processedAgents.some(agent => agent.id === stock.id)) return;
  if (processedAgents.some(agent => agent.alias === stock.alias)) {
    return { status: 409, body: { error: 'Disable the stock Dot agent before reusing its alias.' } };
  }
  // Persist the disabled row so it isn't generated again on the next configuration read.
  processedAgents.push({ ...stock, enabled: false });
}

export async function applyAgentsUpdate({
  agents,
  processedAgents: providedProcessedAgents,
  username,
  publishConfigUpdate,
  logActivityHelper,
  configStore = configManager,
  database = db,
  registry = AgentRegistry.getInstance(),
  preparationDeps: preparationOverrides,
  lock
}: ApplyAgentsUpdateParams): Promise<ApplyAgentsUpdateResult> {
  const preparationDeps = { ...DEFAULT_PREPARATION_DEPS, ...preparationOverrides };
  const preparedAgents = await loadProcessedAgents(agents, providedProcessedAgents, preparationDeps);
  if (preparedAgents.error) {
    return {
      status: preparedAgents.status ?? 400,
      body: buildAgentPreparationError(preparedAgents.error, preparedAgents.code),
    };
  }
  if (!preparedAgents.processedAgents) {
    return { status: 500, body: { error: 'Failed to prepare agent configuration update' } };
  }

  const previousAgents = await configStore.loadAgents({ fresh: true });
  // Clients only ever see redacted env values; resolve unchanged markers under the lock.
  const restored = restoreRedactedAgentEnvVars(preparedAgents.processedAgents, previousAgents);
  if (restored.error !== undefined) return { status: 400, body: { error: restored.error } };
  const dotDefaults = reconcileDotSubagentDefaults(restored.agents, agents, previousAgents);
  if (dotDefaults.error !== undefined) return { status: 400, body: { error: dotDefaults.error } };
  const processedAgents = dotDefaults.agents;
  const stockError = disableRemovedStockDotAgent(previousAgents, processedAgents);
  if (stockError) return stockError;
  const syntheticAgents = await loadSyntheticAgents(configStore);
  const integrityError = validateDirectAgentUpdateIntegrity(previousAgents, processedAgents, syntheticAgents);
  if (integrityError) return integrityError;
  const defaults = await resolveAgentUpdateDefaults(configStore, processedAgents, syntheticAgents, previousAgents);
  if ('status' in defaults) return defaults;
  const { currentDefault, newDefault, defaultChanged } = defaults;

  const failed = await commitPreparedAgentUpdate({ processedAgents, previousAgents, currentDefault, newDefault, defaultChanged,
    configStore, registry, database, lock, username, publishConfigUpdate, logActivityHelper,
    isAliasReferenced: alias => alias === newDefault || findSyntheticReferencesToDirectAgent(syntheticAgents, alias).length > 0 });
  if (failed) return failed;
  return { status: 200, body: await buildAgentsUpdateSuccessBody(configStore, registry, processedAgents) };
}

/** Shared commit, live refresh, failure reconciliation and publication for already prepared agents. */
async function commitPreparedAgentUpdate({
  processedAgents, previousAgents, currentDefault, newDefault, defaultChanged, configStore, registry, database, lock,
  username, publishConfigUpdate, logActivityHelper, runtimeOnly, isAliasReferenced,
}: PublishAgentUpdatesParams & Omit<RollbackAgentConfigStateParams, 'errorContext'> & {
  newDefault: string | undefined;
  /** Keeps a referenced stock Dot agent as an explicit row instead of dropping it back to its projection. */
  isAliasReferenced?: (alias: string) => boolean;
}): Promise<ApplyAgentsUpdateResult | undefined> {
  try {
    const { settingsWereUpdated } = await persistAgentConfigurationAtomically({
      configStore,
      agents: processedAgents,
      previousAgents,
      isAliasReferenced,
      settingsPatch: defaultChanged ? { default_agent_alias: newDefault } : null,
      database,
      lock
    });
    const liveApplyResult = await applyCommittedAgentsUpdate({
      configStore,
      registry,
      previousAgents,
      currentDefault,
      newDefault,
      settingsWereUpdated,
      defaultChanged,
      database,
      lock,
      runtimeOnly,
    });
    if (liveApplyResult) return liveApplyResult;
  } catch (syncError) {
    if (lock?.hasLockBeenLost()) {
      throw syncError;
    }
    console.error('Failed to persist agent configuration atomically:', syncError);
    return {
      status: 500,
      body: {
        error: 'Failed to persist agent configuration. No changes were committed. Please retry or check system logs.'
      }
    };
  }

  try {
    await publishAgentUpdates({ processedAgents, defaultChanged, publishConfigUpdate, logActivityHelper, username, runtimeOnly });
  } catch (error) {
    if (lock?.hasLockBeenLost()) {
      throw error;
    }
    console.error('Failed to publish agent configuration updates after commit:', error);
    return {
      status: 500,
      body: {
        error: 'Agent configuration was saved, but publishing the config update notification failed. Other processes may still be using stale configuration.',
        committed: true
      }
    };
  }

  return undefined;
}

export function createAgentsRoutes(deps: AgentsRoutesDeps) {
  const {
    redisClient,
    publishConfigUpdate,
    logActivityHelper,
    applyAgentsUpdateFn,
    configStore = configManager,
    database = db,
    registry = AgentRegistry.getInstance(),
    preparationDeps: preparationOverrides,
  } = deps;
  const preparationDeps = { ...DEFAULT_PREPARATION_DEPS, ...preparationOverrides };
  const effectiveApplyFn = applyAgentsUpdateFn ?? applyAgentsUpdate;
  async function getAgents(_req: Request, res: Response): Promise<void> {
    try {
      const agents = await configStore.loadAgents();
      const cliVersionStates = await loadAgentCliVersionStates(registry, agents, true);
      res.json({ agents: redactAgentConfigsSecrets(agents), ...(cliVersionStates.length > 0 ? { cliVersionStates } : {}) });
    } catch (error) {
      console.error('Error in /api/config/agents GET:', error);
      res.status(500).json({ error: 'Failed to load agents configuration' });
    }
  }
  async function postAgents(req: Request, res: Response): Promise<void> {
    if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) {
      res.status(400).json({ error: 'Request body must be a JSON object' });
      return;
    }
    const prepared = await prepareAgentsUpdate(req.body.agents, preparationDeps, req.body.requireKnownRunners === true);
    if (prepared.error) {
      res.status(prepared.status ?? 400).json(buildAgentPreparationError(prepared.error, prepared.code));
      return;
    }
    if (!prepared.processedAgents) {
      res.status(500).json({ error: 'Failed to prepare agent configuration update' });
      return;
    }

    // Agent updates share the settings lock because they may also rewrite default_agent_alias.
    const result = await withConfigLock(redisClient, SETTINGS_CONFIG_LOCK_KEY, async lock => {
      if (req.body.expectedRevision !== undefined) {
        assertConfigRevision(req.body.expectedRevision, await configStore.loadAgents({ fresh: true }));
      }
      return effectiveApplyFn({
        agents: req.body.agents,
        processedAgents: prepared.processedAgents,
        username: req.user?.username,
        publishConfigUpdate,
        logActivityHelper,
        configStore,
        database,
        registry,
        preparationDeps,
        lock,
      });
    });

    if (!result || typeof result.status !== 'number' || !result.body) {
      logger.error({ hasResult: !!result, statusType: typeof result?.status, hasBody: !!result?.body, resultKeys: result ? Object.keys(result) : [] }, 'applyAgentsUpdate returned unexpected shape — possible bug in withConfigLock or applyFn');
      res.status(500).json({ error: 'Unexpected response from agent configuration update' });
      return;
    }
    const body = Array.isArray(result.body.agents)
      ? { ...result.body, agents: redactAgentConfigsSecrets(result.body.agents) }
      : result.body;
    res.status(result.status).json(body);
  }
  const patchAgentRuntime = createAgentRuntimePatch({
    redisClient, configStore, knownAgentRunnerIds: preparationDeps.knownAgentRunnerIds,
    commit: async (params, username, lock) => commitPreparedAgentUpdate({ ...params, configStore, registry, database, lock,
      username, publishConfigUpdate, logActivityHelper, currentDefault: undefined, newDefault: undefined,
      defaultChanged: false, runtimeOnly: true }),
  });
  return { getAgents, postAgents, patchAgentRuntime };
}
