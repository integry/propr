/**
 * The runner read model and operator actions as the API serves them: the core
 * `RunnerStatusService` over the instance database, with the load runners
 * last reported (relayed to this process on the runner channel) and a
 * config reload published after every change to the runner definitions, so
 * workers apply a new limit, rate or enabled state without a restart.
 */
import type { Knex } from 'knex';
import {
  RunnerStatusService, loadAgentRunnerDefinitions, saveAgentRunnerDefinitions, remoteRunnerConnected,
  type RunnerStatusDeps,
} from '@propr/core';
import type { AgentRunnerDefinition, RunnerLoad } from '@propr/shared';

export const CONFIG_EVENT_CHANNEL = 'system:config:events';

/** The last load each runner reported, keyed by its enrolled runner id (or definition id). */
const latestLoads = new Map<string, RunnerLoad>();

export function recordRunnerLoad(runnerId: string, load: RunnerLoad): void {
  latestLoads.set(runnerId, load);
}

/** The runner's last load, when it is recent (two minutes). */
export function latestRunnerLoad(runnerId: string, now = Date.now()): RunnerLoad | null {
  const load = latestLoads.get(runnerId);
  if (!load) return null;
  if (now - new Date(load.sampledAt).getTime() > 120_000) {
    latestLoads.delete(runnerId);
    return null;
  }
  return load;
}

export interface RunnerOperationsOptions {
  database: Knex;
  /** Publishes the config reload other processes listen for; omitted in tests. */
  publishConfigUpdate?: () => Promise<void>;
  overrides?: Partial<RunnerStatusDeps>;
}

let shared: RunnerStatusService | undefined;

export function createRunnerOperations({ database, publishConfigUpdate, overrides = {} }: RunnerOperationsOptions): RunnerStatusService {
  return new RunnerStatusService({
    database,
    load: id => latestRunnerLoad(id),
    connected: id => remoteRunnerConnected(id),
    saveDefinitions: async (runners: AgentRunnerDefinition[]) => {
      const saved = await saveAgentRunnerDefinitions(runners);
      await loadAgentRunnerDefinitions();
      await publishConfigUpdate?.().catch(error => console.warn('[runners] Could not publish the runner definition change:', (error as Error).message));
      return saved;
    },
    ...overrides,
  });
}

/** One service per API process (its capacity cache and pressure tracking are shared by routes, MCP and the status snapshot). */
export function setSharedRunnerOperations(service: RunnerStatusService | undefined): void {
  shared = service;
}

export function sharedRunnerOperations(database: Knex): RunnerStatusService {
  return shared ??= createRunnerOperations({ database });
}
