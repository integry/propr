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
 * The environment a runner's runtime reads its configuration from. Built-in
 * runners (and runners without settings) read the process environment, as
 * before runners existed; an operator runner's settings override it key by
 * key, e.g. `{ "PROPR_SPRITES_TOKEN": "..." }` for a second Sprites account.
 */
export function agentRunnerEnvironment(runner: Pick<AgentRunnerDefinition, 'settings'>, environment: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
    const entries = Object.entries(runner.settings ?? {});
    if (entries.length === 0) return environment;
    return { ...environment, ...Object.fromEntries(entries.map(([key, value]) => [key, String(value)])) };
}

/**
 * The selected runner `id` as API callers outside the registry need it: its
 * kind, the environment its runtime is configured from (the runner's settings
 * over `environment`), and a key that changes whenever its definition does.
 * Built-in and registered runners have no stored definition: their kind is
 * their id and they read `environment` unchanged.
 */
export interface SelectedAgentRunner { id: string; kind: string; environment: NodeJS.ProcessEnv; definitionKey: string; enabled: boolean }

export function selectedAgentRunner(id: string, environment: NodeJS.ProcessEnv = process.env): SelectedAgentRunner {
    const runner = operatorRunners.get(id);
    return {
        id,
        kind: runner?.kind ?? id,
        environment: runner ? agentRunnerEnvironment(runner, environment) : environment,
        definitionKey: runner ? JSON.stringify(runner) : id,
        enabled: runner?.enabled ?? true,
    };
}

/** Why a runner refuses new launches (it is disabled), or undefined. The same refusal the registry gives at launch. */
export function disabledAgentRunnerRefusal(runner: Pick<SelectedAgentRunner, 'id' | 'enabled'>): string | undefined {
    return runner.enabled ? undefined : `Agent runner "${runner.id}" is disabled`;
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
