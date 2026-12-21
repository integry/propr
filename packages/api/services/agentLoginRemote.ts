import { existsSync } from 'node:fs';
import {
  disabledAgentRunnerRefusal,
  effectiveAgentRunner,
  effectiveAgentRuntimeEnvironment,
  redactSecrets,
  RemoteLoginCapacityError,
  RemoteLoginCleanupError,
  FLY_MACHINES_AGENT_RUNTIME,
  FlyMachinesRuntime,
  PLUGIN_PROVIDER_AGENT_RUNTIME,
  REMOTE_AGENT_RUNTIME,
  getAgentRunnerRuntime,
  resolveAgentRunnerList,
  selectedAgentRunner,
  selectedAgentRuntimeName,
  REMOTE_LOGIN_HOME,
  SPRITES_AGENT_RUNTIME,
  SpritesRuntime,
  instanceSpriteCredentials,
  type AgentConfig,
  type RemoteLoginProcess,
  type RemoteLoginRequest,
} from '@propr/core';
import { AGENT_RUNNER_ID_PATTERN, OPENCODE_LOGIN_COMPACT_ENV, getAgentLoginDescriptor, type AgentLoginDescriptor } from '@propr/shared';
import { loginCredentialPaths, storeReturnedLoginFiles, type ReturnedLoginFile } from './agentCredentialStore.js';

/**
 * Interactive logins on a remote agent runtime: used when the agent runs on
 * Sprites or Fly Machines and this instance has no local Docker daemon to
 * run the login container in (a Fly-launched instance, for example).
 */
export interface RemoteLoginBackend {
  runtime: typeof SPRITES_AGENT_RUNTIME | typeof FLY_MACHINES_AGENT_RUNTIME | typeof REMOTE_AGENT_RUNTIME | typeof PLUGIN_PROVIDER_AGENT_RUNTIME;
  /** Where the login runs, for the terminal ("Fly Machines", "runner flym2"). */
  label?: string;
  start(request: RemoteLoginRequest): Promise<RemoteLoginProcess>;
}

/** A runner runtime that can run a login as a run (an enrolled runner, or a provider-backed runner's machine). */
interface RunnerLoginRuntime {
  startLogin(request: RemoteLoginRequest, options?: { image?: string }): Promise<RemoteLoginProcess>;
}

/** No runtime of the agent can run an interactive login here: no local Docker, and no runner that can. */
export class NoLoginRuntimeError extends Error {
  readonly name = 'NoLoginRuntimeError';
}

const RUNNER_LOGIN_KINDS: ReadonlySet<string> = new Set([REMOTE_AGENT_RUNTIME, PLUGIN_PROVIDER_AGENT_RUNTIME]);

/** The runtime of runner `id` when it can run a login; tests substitute it. */
export type RunnerLoginRuntimeLookup = (id: string) => RunnerLoginRuntime | undefined;

const defaultRunnerLoginRuntime: RunnerLoginRuntimeLookup = id => {
  const runtime = getAgentRunnerRuntime(id) as Partial<RunnerLoginRuntime> | undefined;
  return runtime && typeof runtime.startLogin === 'function' ? runtime as RunnerLoginRuntime : undefined;
};

// Resolver errors become public session JSON. Never interpolate provider diagnostics here.
function publicRunnerRefusal({ id, enabled }: { id: string; enabled: boolean }): string {
  const name = AGENT_RUNNER_ID_PATTERN.test(id) ? `Agent runner "${id}"` : 'An agent runner';
  return enabled ? `${name} is unavailable` : `${name} is disabled`;
}

/**
 * The first runner the agent lists that can host a login as a run: enabled, and an enrolled
 * runner or a provider-backed runner. Undefined when the agent lists none; when every such
 * runner refuses now, `NoLoginRuntimeError` with their reasons.
 */
export function runnerLoginBackend(
  agent: AgentConfig, environment: NodeJS.ProcessEnv, lookup: RunnerLoginRuntimeLookup = defaultRunnerLoginRuntime,
  list: typeof resolveAgentRunnerList = resolveAgentRunnerList,
): RemoteLoginBackend | undefined {
  let listed: ReturnType<typeof resolveAgentRunnerList>;
  try { listed = list(agent, environment); } catch { return undefined; }
  const candidates = listed.filter(item => RUNNER_LOGIN_KINDS.has(item.runner.kind));
  const entry = candidates.find(item => !item.refusal);
  if (!entry) {
    if (candidates.length) {
      const refusals = candidates.slice(0, 3).map(item => publicRunnerRefusal(item.runner));
      if (candidates.length > 3) refusals.push('additional runners are unavailable');
      throw new NoLoginRuntimeError(`This instance has no local Docker to run the ${agent.type} login in, and no runner the agent lists can run it now: `
        + `${refusals.join('; ')}. Try again once the runner is available, or use "Paste a key or token" instead.`);
    }
    return undefined;
  }
  const { id, kind } = entry.runner;
  return {
    runtime: kind as RemoteLoginBackend['runtime'],
    label: `runner ${id}`,
    start: async request => {
      const runtime = lookup(id);
      if (!runtime) throw new Error(`Agent runner "${id}" cannot run a login in this process`);
      return runtime.startLogin(request, { image: agent.dockerImage || undefined });
    },
  };
}

export type RemoteLoginResolver = (agent: AgentConfig) => Promise<RemoteLoginBackend | undefined>;

/** OpenCode's data store inside the agent home (the Docker login mounts it at the same path). */
const OPENCODE_DATA_DIR = `${REMOTE_LOGIN_HOME}/.local/share/opencode`;

/** A local Docker daemon the login container can use: DOCKER_HOST, or the default socket. */
export function localDockerAvailable(environment: NodeJS.ProcessEnv = process.env, exists: (path: string) => boolean = existsSync): boolean {
  if (environment.DOCKER_HOST?.trim()) return true;
  return exists('/var/run/docker.sock');
}

type RemoteLoginRuntime = SpritesRuntime | FlyMachinesRuntime;

export interface RemoteLoginResolverOptions {
  /** Builds a runner's login runtime from the runner's own environment (tests substitute fakes). */
  createRuntime?: (kind: typeof SPRITES_AGENT_RUNTIME | typeof FLY_MACHINES_AGENT_RUNTIME, environment: NodeJS.ProcessEnv, credentials?: typeof instanceSpriteCredentials) => RemoteLoginRuntime;
  /** The login on one of the agent's runners, when it lists one that can run it. */
  runnerLogin?: (agent: AgentConfig, environment: NodeJS.ProcessEnv) => RemoteLoginBackend | undefined;
}

const createRemoteLoginRuntime = (kind: typeof SPRITES_AGENT_RUNTIME | typeof FLY_MACHINES_AGENT_RUNTIME, environment: NodeJS.ProcessEnv, credentials?: typeof instanceSpriteCredentials): RemoteLoginRuntime =>
  kind === SPRITES_AGENT_RUNTIME ? new SpritesRuntime(undefined, environment, undefined, { credentials }) : new FlyMachinesRuntime(undefined, environment);

const closeRemoteLoginRuntime = (runtime: RemoteLoginRuntime): Promise<void> =>
  Promise.resolve((runtime as { close?: () => Promise<void> }).close?.()).catch(() => undefined);

/**
 * Picks the agent's remote runtime when there is no usable local Docker. With
 * Docker available the login keeps running in a local container, which writes
 * the same credential store.
 *
 * The login runs on the runner the agent selects, configured from that
 * runner's settings over `environment`: one runtime per runner id, rebuilt
 * (for later logins) when the runner's definition changes, so two runners of one kind (e.g. two
 * Sprites accounts) never share a login runtime. A disabled runner refuses
 * the login, also when it was disabled after the backend was resolved.
 */
export function createDefaultRemoteLoginResolver(
  environment: NodeJS.ProcessEnv = process.env,
  dockerAvailable: () => boolean = () => localDockerAvailable(environment),
  { createRuntime = createRemoteLoginRuntime, runnerLogin = runnerLoginBackend }: RemoteLoginResolverOptions = {},
): { resolve: RemoteLoginResolver; close(): Promise<void> } {
  const runtimes = new Map<string, { definitionKey: string; runtime: RemoteLoginRuntime }>();
  // Superseded runtimes may still carry a login in progress; they close with the resolver.
  const superseded: RemoteLoginRuntime[] = [];
  const runtimeFor = (runner: Awaited<ReturnType<typeof effectiveAgentRunner>>, kind: typeof SPRITES_AGENT_RUNTIME | typeof FLY_MACHINES_AGENT_RUNTIME): RemoteLoginRuntime => {
    const cached = runtimes.get(runner.id);
    if (cached?.definitionKey === runner.definitionKey) return cached.runtime;
    if (cached) superseded.push(cached.runtime);
    const runtime = createRuntime(kind, runner.environment, runner.id === SPRITES_AGENT_RUNTIME ? instanceSpriteCredentials : undefined);
    runtimes.set(runner.id, { definitionKey: runner.definitionKey, runtime });
    return runtime;
  };
  return {
    async resolve(agent) {
      if (dockerAvailable()) return undefined;
      // The preferred kind and eligible runner list must use the same default in split API/worker deployments.
      const selection = await effectiveAgentRuntimeEnvironment(environment);
      const runner = selectedAgentRunner(selectedAgentRuntimeName(agent, selection), environment);
      const runtime = runner.kind;
      if (runtime !== SPRITES_AGENT_RUNTIME && runtime !== FLY_MACHINES_AGENT_RUNTIME) {
        const onRunner = runnerLogin(agent, selection);
        if (onRunner) return onRunner;
        throw new NoLoginRuntimeError(`This instance has no local Docker to run the ${agent.type} login in, and the agent lists no runner that can run it `
          + '(an enrolled runner, a provider-backed runner, Sprites or Fly Machines). Add one to the agent, or use "Paste a key or token" instead.');
      }
      const refusal = disabledAgentRunnerRefusal(runner);
      if (refusal) throw new Error(refusal);
      // Resolved when the login starts, so a definition changed since `resolve` is not used stale.
      return {
        runtime,
        start: async request => {
          const current = await effectiveAgentRunner(agent, environment);
          request.signal?.throwIfAborted();
          if (current.kind !== runtime) throw new Error(`Agent runner "${current.id}" no longer runs on ${runtime}`);
          // Disabled since `resolve`: refused before any Sprite or Machine is provisioned.
          const disabled = disabledAgentRunnerRefusal(current);
          if (disabled) throw new Error(disabled);
          return runtimeFor(current, runtime).startLogin(request);
        },
      };
    },
    async close() {
      const all = [...runtimes.values()].map(entry => entry.runtime).concat(superseded.splice(0));
      runtimes.clear();
      await Promise.all(all.map(closeRemoteLoginRuntime));
    },
  };
}

/** Where each login file of the manifest lives on the remote runtime. */
export function remoteLoginFileLocations(agent: AgentConfig, descriptor: AgentLoginDescriptor) {
  return loginCredentialPaths(agent).map(entry => ({
    ...entry,
    remotePath: `${entry.store === 'data' ? OPENCODE_DATA_DIR : descriptor.containerConfigPath}/${entry.path}`,
  }));
}

/** Directories the login CLI writes to: its config directory and, for OpenCode, its data directory. */
export function remoteLoginDirectories(agent: AgentConfig, descriptor: AgentLoginDescriptor): string[] {
  return [descriptor.containerConfigPath, ...(loginCredentialPaths(agent).some(entry => entry.store === 'data') ? [OPENCODE_DATA_DIR] : [])];
}

/** {@link collectRemoteLoginFiles} with the agent type's login descriptor. */
export function collectRemoteLoginForAgent(agent: AgentConfig, process: RemoteLoginProcess, signal?: AbortSignal): Promise<number> {
  const descriptor = getAgentLoginDescriptor(agent.type);
  if (!descriptor) return Promise.reject(new Error(`${agent.type} does not support interactive login`));
  return collectRemoteLoginFiles(agent, descriptor, process, { signal });
}

export interface CollectRemoteLoginOptions {
  /** The session's cancellation: no file is stored once it aborts, even one already waiting for the store lock. */
  signal?: AbortSignal;
  store?: typeof storeReturnedLoginFiles;
}

/** Copy the login files the manifest declares from the runtime into the agent's credential store. */
export async function collectRemoteLoginFiles(
  agent: AgentConfig,
  descriptor: AgentLoginDescriptor,
  process: Pick<RemoteLoginProcess, 'readFile'>,
  { signal, store = storeReturnedLoginFiles }: CollectRemoteLoginOptions = {},
): Promise<number> {
  const files: ReturnedLoginFile[] = [];
  for (const location of remoteLoginFileLocations(agent, descriptor)) {
    signal?.throwIfAborted();
    const content = await process.readFile(location.remotePath);
    if (content && (content.length > 0 || location.path === 'opencode.db')) files.push({ store: location.store, path: location.path, content });
  }
  signal?.throwIfAborted();
  if (files.length === 0) return 0;
  return store(agent, files, signal);
}

type TerminalStatus = 'succeeded' | 'failed';

export interface RemoteLoginSessionHooks {
  agent: AgentConfig;
  descriptor: AgentLoginDescriptor;
  backend: RemoteLoginBackend;
  signal: AbortSignal;
  output(chunk: string): void;
  processOutput(chunk: string): void;
  /** Whether the session already ended (cancelled, timed out). */
  terminal(): boolean;
  attach(process: RemoteLoginProcess): void;
  /** A cancelled startup can still return a process or an outstanding cleanup. */
  dispose(process: RemoteLoginProcess): Promise<void>;
  pending(retry: () => Promise<void>): void;
  finish(status: TerminalStatus, exitCode?: number, error?: string): void;
  /** Stores the login files; must store nothing once `signal` aborts. */
  collect(process: RemoteLoginProcess, signal: AbortSignal): Promise<number>;
}

/**
 * Drives one login session on a remote runtime. The runtime is prepared in
 * the background (a new Sprite takes minutes), so the session stays in
 * `starting` while the browser keeps polling; output and input then flow
 * through the runtime. The login files are stored before the session reports
 * success, and the Sprite or Machine is destroyed in every outcome.
 */
export async function runRemoteLoginSession(hooks: RemoteLoginSessionHooks): Promise<void> {
  const { agent, descriptor, backend } = hooks;
  const runtimeLabel = backend.label ?? (backend.runtime === SPRITES_AGENT_RUNTIME ? 'Sprites' : 'Fly Machines');
  hooks.output(`No local Docker daemon: running the ${agent.type} login on ${runtimeLabel}.\n`);
  let remote: RemoteLoginProcess;
  try {
    remote = await backend.start({
      agentType: agent.type,
      command: descriptor.command,
      // A remote login's home is disposable: OpenCode 2's login database is compacted to fit a login file.
      environment: agent.type === 'opencode' ? { ...descriptor.environment, [OPENCODE_LOGIN_COMPACT_ENV]: '1' } : descriptor.environment,
      directories: remoteLoginDirectories(agent, descriptor),
      signal: hooks.signal,
      onProgress: message => hooks.output(`${message}\n`),
    });
  } catch (error) {
    if (error instanceof RemoteLoginCleanupError) hooks.pending(error.retry);
    if (hooks.terminal()) return;
    const message = redactSecrets((error as Error).message || 'Could not start the remote login');
    hooks.output(`${message}\n`);
    hooks.finish('failed', undefined, error instanceof RemoteLoginCapacityError ? message : `Could not start the login on ${runtimeLabel}: ${message}`);
    return;
  }
  if (hooks.terminal()) {
    remote.kill();
    await hooks.dispose(remote);
    return;
  }
  hooks.attach(remote);
  hooks.output(`Connected to ${remote.location}.\n`);
  remote.onOutput(chunk => hooks.processOutput(chunk));
  try {
    // A runtime may not emit an exit event after it has been closed. Cancellation
    // must also wake the waiter so the manager can retire the session.
    const cancelled = Promise.withResolvers<void>();
    const onCancel = () => cancelled.resolve();
    hooks.signal.addEventListener('abort', onCancel, { once: true });
    const code = await Promise.race([remote.exited, cancelled.promise])
      .finally(() => hooks.signal.removeEventListener('abort', onCancel));
    if (code === undefined) return;
    if (hooks.terminal()) return;
    if (code !== 0) {
      hooks.finish('failed', code, `Agent login exited with code ${code}`);
      return;
    }
    const stored = await hooks.collect(remote, hooks.signal).catch((error: Error) => {
      // Cancelled or timed out while collecting: the session already reports that outcome.
      if (hooks.terminal()) return undefined;
      const message = redactSecrets(error.message);
      hooks.output(`${message}\n`);
      hooks.finish('failed', 0, `Could not save the login: ${message}`);
      return undefined;
    });
    if (stored === undefined || hooks.terminal()) return;
    if (stored === 0) {
      hooks.finish('failed', 0, 'Could not save the login: the login finished but wrote no credential files');
      return;
    }
    hooks.output(`Saved ${stored} credential file${stored === 1 ? '' : 's'} to this agent's credential store.\n`);
    hooks.finish('succeeded', 0);
  } catch (error) {
    if (!hooks.terminal()) {
      hooks.output(`${redactSecrets((error as Error).message)}\n`);
      hooks.finish('failed', undefined, 'Lost the connection to the remote login');
    }
  }
}
