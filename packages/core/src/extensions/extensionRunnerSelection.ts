import type { ResolvedExtensionSet } from '@propr/shared';
import type { AgentExtensionRequest } from '../agents/types.js';
import { AgentRuntimeCapabilityError, type AgentRuntimeExtensionClass } from '../agents/runtime/extensionCapabilities.js';
import { ExtensionError } from './extensionErrors.js';
import { preparePackageServers } from './packageLaunch.js';
import type { ExtensionPackageCache } from './packageCache.js';
import { prepareRemotePackageServers } from './remotePackageServers.js';
import { applyRuntimeSupport, extensionRuntimeSupportKey, type ExtensionRuntimeSupport, type ServerClassifier } from './extensionRuntimeSupport.js';

/** A listed runner that cannot apply the run's explicitly added items, and the refusal a launch on it alone would throw. */
export interface ExtensionRunnerRefusal { runner: string; error: Error }

/**
 * The run's items filtered and prepared for the first listed runner that can
 * apply them, and every listed runner that applies them the same way (the
 * runners the prepared launch can be placed on). Explicitly added items a
 * runner cannot apply refuse only that runner: the next listed runner is
 * evaluated, and the run fails only when every listed runner refuses (a
 * lone runner with its own refusal, unchanged).
 */
export async function selectExtensionRunner({ set, request, supports, classes, classify, packageCache }: {
  set: ResolvedExtensionSet; request: AgentExtensionRequest; supports: readonly ExtensionRuntimeSupport[];
  classes: readonly AgentRuntimeExtensionClass[]; classify: ServerClassifier; packageCache: ExtensionPackageCache;
}) {
  const refusals: ExtensionRunnerRefusal[] = [];
  for (const support of supports) {
    const runner = support.runner ?? support.kind;
    let runtimeFiltered: Awaited<ReturnType<typeof applyRuntimeSupport>>;
    try { runtimeFiltered = await applyRuntimeSupport(set, request, support, classify); }
    catch (error) {
      if (!(error instanceof AgentRuntimeCapabilityError || error instanceof ExtensionError)) throw error;
      refusals.push({ runner, error });
      continue;
    }
    // Package servers install once per integrity value and are verified before use; refused ones leave the set.
    const packages = await preparePackageServers(runtimeFiltered.set, request, packageCache);
    // Without bind mounts the sandbox replays each install from its lock files; ones that cannot travel follow the runtime rule.
    const remote = support.bindMounts ? undefined : await prepareRemotePackageServers(packages.set, request, { installed: packages.installed, cache: packageCache, runtime: support.kind });
    if (remote?.refused) {
      refusals.push({ runner, error: new ExtensionError(409, remote.refused.message) });
      continue;
    }
    const key = extensionRuntimeSupportKey(support, classes);
    const compatible = supports.filter(other => extensionRuntimeSupportKey(other, classes) === key);
    return { support, key, runtimeFiltered, packages, remote, compatible, refusals };
  }
  if (refusals.length === 1) throw refusals[0].error;
  const [first] = refusals;
  const message = `No listed agent runner can apply this run's Extension Library items: ${refusals.map(({ runner, error }) => `${runner}: ${error.message}`).join('; ')}`;
  if (first.error instanceof AgentRuntimeCapabilityError) throw new AgentRuntimeCapabilityError(message, first.error.runtime, first.error.capability);
  throw new ExtensionError(409, message);
}
