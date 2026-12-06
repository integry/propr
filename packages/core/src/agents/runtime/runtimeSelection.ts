import type { AgentRunnerDefinition } from '@propr/shared';
import type { AgentConfig } from '../types.js';

export const AGENT_RUNTIME_ENV = 'PROPR_AGENT_RUNTIME';
export const DEFAULT_AGENT_RUNTIME = 'docker';
export const FLY_MACHINES_AGENT_RUNTIME = 'fly-machines';
export const SPRITES_AGENT_RUNTIME = 'sprites';

let defaultDockerRuntimeReplaced = false;

/**
 * Whether the `docker` runtime is still the built-in implementation. A
 * replacement registered under that name may declare other capabilities, so
 * callers that answer Docker without loading the registry must check this
 * first. Set by `registerAgentRuntime`; never cleared, as the replacement's
 * factory cannot be compared with the built-in one.
 */
export const builtInDockerRuntimeSelected = () => !defaultDockerRuntimeReplaced;
export function noteAgentRuntimeRegistered(kind: string): void {
    if (kind === DEFAULT_AGENT_RUNTIME) defaultDockerRuntimeReplaced = true;
}

/**
 * Operator-defined runners, loaded from the instance settings. Kept here
 * rather than in the registry so image preparation and Docker sweeps can map
 * a runner id to its kind without loading any runtime. Built-in runners are
 * not listed: their id is their kind.
 */
let operatorRunners = new Map<string, AgentRunnerDefinition>();
const runnerListeners = new Set<(previous: ReadonlyMap<string, AgentRunnerDefinition>) => void>();

/** Replace the operator-defined runners; listeners (the registry) retire instances whose definition changed. */
export function setAgentRunnerDefinitions(runners: readonly AgentRunnerDefinition[]): void {
    const previous = operatorRunners;
    operatorRunners = new Map(runners.map(runner => [runner.id, { ...runner, settings: { ...runner.settings } }]));
    for (const listener of runnerListeners) listener(previous);
}

export function operatorAgentRunners(): AgentRunnerDefinition[] {
    return [...operatorRunners.values()];
}

export function operatorAgentRunner(id: string): AgentRunnerDefinition | undefined {
    return operatorRunners.get(id);
}

/** Called after every `setAgentRunnerDefinitions` with the runners it replaced. */
export function onAgentRunnerDefinitionsChange(listener: (previous: ReadonlyMap<string, AgentRunnerDefinition>) => void): () => void {
    runnerListeners.add(listener);
    return () => runnerListeners.delete(listener);
}

/** The kind of the runner `id`: an operator runner's kind, else the id itself (built-in and registered runners). */
export function agentRunnerKind(id: string): string {
    return operatorRunners.get(id)?.kind ?? id;
}

/**
 * Which runner agents select (a runner id), without loading any runtime (image
 * preparation and Docker sweeps import this). Unknown names count as Docker
 * here, so Docker preparation continues until the launch itself refuses them.
 */
export function selectedAgentRuntimeName(config?: Pick<AgentConfig, 'runtime'> | null, environment: NodeJS.ProcessEnv = process.env): string {
    return (config?.runtime?.trim() || environment[AGENT_RUNTIME_ENV]?.trim() || DEFAULT_AGENT_RUNTIME).toLowerCase();
}

/** The runtime kind of the selected runner, for callers that branch on kind. */
export function selectedAgentRuntimeKind(config?: Pick<AgentConfig, 'runtime'> | null, environment: NodeJS.ProcessEnv = process.env): string {
    return agentRunnerKind(selectedAgentRuntimeName(config, environment));
}

/**
 * Whether any enabled agent (or, with none, the instance default) runs on
 * Docker. When none does, the worker skips agent image preparation, image
 * liveness checks and Docker-only sweeps: a Sprites-only worker has no Docker.
 */
export function dockerAgentRuntimeInUse(
    configs: ReadonlyArray<Pick<AgentConfig, 'runtime' | 'enabled'>> = [],
    environment: NodeJS.ProcessEnv = process.env,
): boolean {
    const enabled = configs.filter(config => config.enabled !== false);
    const selections = enabled.length > 0 ? enabled : [null];
    return selections.some(config => ![SPRITES_AGENT_RUNTIME, FLY_MACHINES_AGENT_RUNTIME].includes(selectedAgentRuntimeKind(config, environment)));
}
