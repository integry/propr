import {
  AgentConfigPathUnavailableError,
  effectiveAgentRuntimeName,
  FLY_MACHINES_AGENT_RUNTIME,
  OpenCodeModelProbeError,
  runRemoteOpenCodeModelProbe,
  SPRITES_AGENT_RUNTIME,
  type AgentConfig,
} from '@propr/core';
import { resolveAgentCredentialStores } from './agentCredentialStore.js';
import { localDockerAvailable } from './agentLoginRemote.js';

const REMOTE_DEADLINE_MS = 55_000;
const NO_RUNTIME = 'No local Docker daemon and no supported remote runtime are available to list OpenCode models. Configure Sprites or Fly Machines, or start Docker.';
const RUN_FAILED = 'OpenCode could not list models on the configured runtime. Check the agent login and runtime, then try again.';

type RemoteOpenCodeRuntime = typeof SPRITES_AGENT_RUNTIME | typeof FLY_MACHINES_AGENT_RUNTIME;

function isRemote(runtime: string): runtime is RemoteOpenCodeRuntime {
  return runtime === SPRITES_AGENT_RUNTIME || runtime === FLY_MACHINES_AGENT_RUNTIME;
}

// Docker's 125 is a launch/system failure, not the OpenCode process exit.
// Fall back only if the daemon could not be contacted, never on a catalog
// failure, a bad image, permission denial, or invalid agent settings.
function dockerUnreachable(error: unknown): boolean {
  const { code, stderr } = (error ?? {}) as { code?: string | number; stderr?: string };
  if (code === 'ENOENT') return true;
  const diagnostic = stderr ?? '';
  if (code !== 125 || /permission denied|access denied|unauthorized|x509:|tls:/i.test(diagnostic)) return false;
  return /cannot connect to the docker daemon|dial (?:unix|tcp) .*connect: (?:no such file|connection refused)/i.test(diagnostic);
}

function untilDeadline<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  const timeout = () => new OpenCodeModelProbeError('OpenCode model discovery timed out. Check runtime availability and try again.', 504);
  if (signal.aborted) {
    // The operation may still be unwinding; never leave its errors unobserved.
    void promise.catch(() => {});
    return Promise.reject(timeout());
  }
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(timeout());
    signal.addEventListener('abort', abort, { once: true });
    void promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

interface ModelDiscoveryDependencies {
  localModels(agent?: AgentConfig): Promise<string[]>;
  dockerAvailable?: typeof localDockerAvailable;
  resolveRuntime?: typeof effectiveAgentRuntimeName;
  resolveStores?: typeof resolveAgentCredentialStores;
  runRemote?: typeof runRemoteOpenCodeModelProbe;
  deadline?: () => AbortSignal;
}

export function createOpenCodeModelDiscovery({
  localModels,
  dockerAvailable = localDockerAvailable,
  resolveRuntime = effectiveAgentRuntimeName,
  resolveStores = resolveAgentCredentialStores,
  runRemote = runRemoteOpenCodeModelProbe,
  deadline = () => AbortSignal.timeout(REMOTE_DEADLINE_MS),
}: ModelDiscoveryDependencies) {
  // Remote probes can provision compute. Coalesce identical requests and
  // keep the slot until the runtime's cleanup finishes, even after an HTTP
  // timeout. Never cache results across changes to account credentials.
  let active: { agentId: string; runtime: RemoteOpenCodeRuntime; result: Promise<string[]>; signal: AbortSignal } | undefined;

  function remoteModels(agent: AgentConfig | undefined, runtime: RemoteOpenCodeRuntime): Promise<string[]> {
    if (!agent) {
      // Adding an agent is a draft with no canonical saved login. Do not
      // substitute another agent's store or provision compute for the draft.
      throw new OpenCodeModelProbeError('Save and sign in to this OpenCode agent before discovering its provider models.', 409);
    }
    if (active) {
      if (active.agentId === agent.id && active.runtime === runtime) return untilDeadline(active.result, active.signal);
      throw new OpenCodeModelProbeError('Another remote OpenCode model check is running. Try again shortly.', 409);
    }
    let stores: ReturnType<typeof resolveAgentCredentialStores>;
    try {
      stores = resolveStores(agent);
    } catch {
      throw new OpenCodeModelProbeError('The saved OpenCode credential store is not available here. Check the agent credential settings.', 409);
    }
    const signal = deadline();
    const result = Promise.resolve().then(() => runRemote({ ...agent, runtime }, stores, { signal }))
      .catch(error => {
        if (error instanceof OpenCodeModelProbeError) throw error;
        // A runtime error may contain provider stderr, secrets or an
        // internal machine address. Return only our bounded public reason.
        throw new OpenCodeModelProbeError(RUN_FAILED);
      })
      .finally(() => { active = undefined; });
    active = { agentId: agent.id, runtime, result, signal };
    return untilDeadline(result, signal);
  }

  return async function discover(agent?: AgentConfig, explicitlySelected = true): Promise<string[]> {
    let runtime: string | undefined;
    if (!dockerAvailable()) {
      runtime = await resolveRuntime(agent ?? null);
      if (isRemote(runtime)) return remoteModels(explicitlySelected ? agent : undefined, runtime);
    }
    try {
      return await localModels(agent);
    } catch (error) {
      // Without a detected Docker endpoint or a supported remote runtime, a
      // missing host mapping can stop the local fallback before Docker runs.
      if (runtime !== undefined && error instanceof AgentConfigPathUnavailableError) {
        throw new OpenCodeModelProbeError(
          'No local Docker endpoint was detected and the OpenCode credential path is unavailable. ' +
          'Check this agent’s credential path, then configure Docker for a native database login or select Sprites or Fly Machines for a file-based login.',
          409,
        );
      }
      if (!dockerUnreachable(error)) throw error;
      runtime ??= await resolveRuntime(agent ?? null);
      if (isRemote(runtime)) return remoteModels(explicitlySelected ? agent : undefined, runtime);
      throw new OpenCodeModelProbeError(NO_RUNTIME, 409);
    }
  };
}
