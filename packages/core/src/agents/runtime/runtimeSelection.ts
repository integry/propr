import type { AgentRunnerDefinition } from '@propr/shared';
import type { AgentConfig } from '../types.js';

export const AGENT_RUNTIME_ENV = 'PROPR_AGENT_RUNTIME';
export const DEFAULT_AGENT_RUNTIME = 'docker';
export const FLY_MACHINES_AGENT_RUNTIME = 'fly-machines';
export const SPRITES_AGENT_RUNTIME = 'sprites';

/**
 * Runner kinds whose agents run away from the worker's Docker daemon: hosted sandboxes (Sprites,
 * Fly Machines), enrolled runners (`remote`, `ephemeral`) and provider-backed machines (`plugin`).
 * Status, health hints and discovery treat these alike; keep the next kind in this one list.
 */
export const OFF_WORKER_RUNNER_KINDS: ReadonlySet<string> = new Set([SPRITES_AGENT_RUNTIME, FLY_MACHINES_AGENT_RUNTIME, 'remote', 'ephemeral', 'plugin']);

/** Whether runner kind `kind` runs agents away from the worker's Docker daemon. */
export const runsOffWorker = (kind: string | undefined): boolean => kind !== undefined && OFF_WORKER_RUNNER_KINDS.has(kind);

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

/** How long a run waits on its preferred runner before it may spill to the next listed one. */
export const AGENT_RUNNER_SPILL_SECONDS_ENV = 'PROPR_AGENT_RUNNER_SPILL_SECONDS';
export const DEFAULT_AGENT_RUNNER_SPILL_SECONDS = 60;

/**
 * Runner ids in order of preference, from one id, a comma-separated list
 * (`PROPR_AGENT_RUNTIME=docker,sprites`) or an array. Ids are trimmed and
 * lowercased; blanks and repeats are dropped (the first position wins).
 */
export function parseAgentRunnerList(value: string | readonly unknown[] | null | undefined): string[] {
    const entries = typeof value === 'string' ? value.split(',') : Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : [];
    return [...new Set(entries.map(entry => entry.trim().toLowerCase()).filter(Boolean))];
}

/** Whether the agent configuration names its own runner(s), rather than following PROPR_AGENT_RUNTIME. */
export function agentRuntimeConfigured(config?: Pick<AgentConfig, 'runtime'> | null): boolean {
    return parseAgentRunnerList(config?.runtime).length > 0;
}

/**
 * The runners agents select, in order of preference: the agent's own
 * `runtime`, else `PROPR_AGENT_RUNTIME`, else Docker. Loads no runtime.
 */
export function selectedAgentRuntimeNames(config?: Pick<AgentConfig, 'runtime'> | null, environment: NodeJS.ProcessEnv = process.env): string[] {
    const own = parseAgentRunnerList(config?.runtime);
    if (own.length > 0) return own;
    const instance = parseAgentRunnerList(environment[AGENT_RUNTIME_ENV]);
    return instance.length > 0 ? instance : [DEFAULT_AGENT_RUNTIME];
}

/**
 * Which runner agents prefer (a runner id), without loading any runtime (image
 * preparation and Docker sweeps import this). Unknown names count as Docker
 * here, so Docker preparation continues until the launch itself refuses them.
 * With a list, this is its first entry: placement may still spill a run to a
 * later one (see `planAgentRunPlacement`).
 */
export function selectedAgentRuntimeName(config?: Pick<AgentConfig, 'runtime'> | null, environment: NodeJS.ProcessEnv = process.env): string {
    return selectedAgentRuntimeNames(config, environment)[0];
}

/**
 * How long a run waits on its preferred runner before it may move to the next
 * listed runner, in milliseconds: `PROPR_AGENT_RUNNER_SPILL_SECONDS` (default
 * 60; 0 spills at once). A malformed value keeps the default.
 */
export function agentRunnerSpillAfterMs(environment: NodeJS.ProcessEnv = process.env): number {
    const raw = environment[AGENT_RUNNER_SPILL_SECONDS_ENV]?.trim();
    const seconds = raw ? Number(raw) : NaN;
    return (Number.isFinite(seconds) && seconds >= 0 ? seconds : DEFAULT_AGENT_RUNNER_SPILL_SECONDS) * 1000;
}

/** The runtime kind of the selected runner, for callers that branch on kind. */
export function selectedAgentRuntimeKind(config?: Pick<AgentConfig, 'runtime'> | null, environment: NodeJS.ProcessEnv = process.env): string {
    return agentRunnerKind(selectedAgentRuntimeName(config, environment));
}

/**
 * Whether any enabled agent (or, with none, the instance default) lists a
 * Docker runner: one that runs on the worker's Docker daemon (or the daemon its
 * settings name). When none does, the worker skips agent image preparation,
 * image liveness checks and Docker-only sweeps: a worker whose agents run on
 * Sprites, Fly Machines, remote, ephemeral or provider-backed runners may have
 * no Docker at all (a Fly-hosted instance). Those runners pull the agent image
 * by digest on their own machines.
 */
export function dockerAgentRuntimeInUse(
    configs: ReadonlyArray<Pick<AgentConfig, 'runtime' | 'enabled'>> = [],
    environment: NodeJS.ProcessEnv = process.env,
): boolean {
    const enabled = configs.filter(config => config.enabled !== false);
    const selections = enabled.length > 0 ? enabled : [null];
    return selections.some(config => selectedAgentRuntimeNames(config, environment)
        .some(id => agentRunnerKind(id) === 'docker'));
}
