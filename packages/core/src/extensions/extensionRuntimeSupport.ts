import { createHash } from 'node:crypto';
import { runtimeLabel, type ExtensionLibraryServer, type ExtensionSkippedItem, type ResolvedExtensionSet } from '@propr/shared';
import type { AgentConfig, AgentExtensionRequest } from '../agents/types.js';
import type { AgentRunConfigSelection, AgentRunMcpGrant } from '../agents/runtime/types.js';
import type { ProviderAgentRuntime } from '../agents/runtime/registry.js';
import {
  AgentRuntimeCapabilityError, EXTENSION_CLASSES, EXTENSION_CLASS_INFO, extensionClassRefusal, runtimeExtensionCapabilities, type AgentRuntimeExtensionClass, type ResolvedExtensionCapabilities,
} from '../agents/runtime/extensionCapabilities.js';
import { DEFAULT_AGENT_RUNTIME, builtInDockerRuntimeSelected, selectedAgentRuntimeNames } from '../agents/runtime/runtimeSelection.js';
import type { AgentNetworkMode } from '../network/networkPolicy.js';
import { configuredWorkspaceTransportRefusal } from '../git/workspaceTransportMode.js';
import { tryExtensionGatewayBaseUrl } from './extensionGateway.js';
import { ExtensionError } from './extensionErrors.js';

/** What the run's runtime can do with library items, resolved before any item is prepared. */
export interface ExtensionRuntimeSupport {
  kind: string;
  /** The runner the support was resolved for (the agent's preferred runner, or a placement candidate). */
  runner?: string;
  capabilities: ResolvedExtensionCapabilities;
  /**
   * Skill bundles and package servers are bind-mounted from the worker (Docker).
   * Without bind mounts, skill files are uploaded and npm packages are
   * installed inside the sandbox from the worker's verified install.
   */
  bindMounts: boolean;
  /**
   * The ProPR MCP URL the run reaches without a private network: the
   * extension gateway is derived from it so remote runs reach the gateway too.
   * On Sprites without a public URL this is the loopback SSH reverse forward
   * listener (`http://127.0.0.1:39080/api/mcp`).
   */
  mcpEndpoint?: string;
}

const DOCKER_SUPPORT: ExtensionRuntimeSupport = Object.freeze({
  kind: DEFAULT_AGENT_RUNTIME, runner: DEFAULT_AGENT_RUNTIME, capabilities: Object.freeze({ skills: true, remoteMcp: true, packageMcp: true, catalogMcp: true }), bindMounts: true,
});

/**
 * The runtime the agent configuration selects and what it applies. The
 * built-in Docker runtime is answered without loading any runtime module;
 * other runtimes, and a replacement registered as `docker`, are loaded lazily
 * and read for their declared capabilities, as `runAgent` does at launch, so
 * an auto-applied item the launch would refuse is dropped here instead.
 */
export async function extensionRuntimeSupport(config: Pick<AgentConfig, 'runtime'>, networkMode: AgentNetworkMode = 'open', environment: NodeJS.ProcessEnv = process.env): Promise<ExtensionRuntimeSupport> {
  const names = selectedAgentRuntimeNames(config, environment);
  if (names.length === 1 && names[0] === DEFAULT_AGENT_RUNTIME && builtInDockerRuntimeSelected()) return DOCKER_SUPPORT;
  const { getAgentRuntime, resolveAgentRunner } = await import('../agents/runtime/registry.js');
  // With a list, the preferred runner (see `extensionRuntimeSupports` for every listed one).
  const runner = resolveAgentRunner(config, environment).id;
  const runtime = getAgentRuntime({ runtime: runner }, environment);
  const capabilities = { ...runtimeExtensionCapabilities(runtime) };
  if (runtime.capabilities.supportsBindMounts && runtime.capabilities.supportsMcpPrivateNetwork) return { kind: runtime.kind, runner, capabilities, bindMounts: true };
  const { planAgentRunMcpTransport } = await import('../agents/runtime/agentRunMcpTransport.js');
  const plan = planAgentRunMcpTransport(runtime, environment, networkMode);
  // URL servers reach the gateway beside ProPR MCP: at the run's reachable URL, or,
  // on Sprites without one, through the per-run SSH reverse forward
  // (127.0.0.1:39080 -> PROPR_INTERNAL_API_URL), which carries /api/extensions/mcp
  // as well as /api/mcp. Without either, URL servers have no gateway to call.
  // The gateway sits beside ProPR MCP: an endpoint it cannot be derived from
  // (a proxy path not ending in /api/mcp) leaves URL servers unsupported too.
  const mcpEndpoint = plan.transport === 'reachable-url' || plan.transport === 'ssh-reverse-forward' || plan.transport === 'runner-forward' ? plan.url : undefined;
  if (!mcpEndpoint || !tryExtensionGatewayBaseUrl(environment, mcpEndpoint)) capabilities.remoteMcp = false;
  return { kind: runtime.kind, runner, capabilities, bindMounts: runtime.capabilities.supportsBindMounts, ...(mcpEndpoint ? { mcpEndpoint } : {}) };
}

/**
 * Why a listed runner cannot run this agent at all, whatever its library
 * items, or undefined: the placement refusals that are known before the run's
 * spec is built (a CLI version or agent type it does not provide, runtime
 * packages it cannot install, a restricted network it cannot enforce, the
 * run's already issued ProPR MCP grant whose transport it cannot carry, such
 * as a private-network grant on Fly Machines, or a workspace transport set by
 * `PROPR_WORKSPACE_TRANSPORT` that it cannot run). Preparing the
 * items for such a runner would bind the run to a runner placement refuses,
 * and with it refuse every later runner that applies the items differently.
 * A check that cannot be completed here (the package list unreadable, an
 * unknown transport name) is left to placement.
 */
async function executionRefusalOf(
  runtime: ProviderAgentRuntime, config: AgentRunConfigSelection,
  { networkMode, mcpGrant, environment }: { networkMode: AgentNetworkMode; mcpGrant?: AgentRunMcpGrant; environment: NodeJS.ProcessEnv },
  assertPackages: (runtime: ProviderAgentRuntime) => Promise<void>,
): Promise<string | undefined> {
  if (config.type) {
    const refusal = runtime.unsupportedAgentConfig?.(config, { profile: { agentType: config.type } });
    if (refusal) return refusal;
  }
  // Task runs (the only ones carrying items) leave the transport to dispatch, so the configured one binds placement.
  const transportRefusal = configuredWorkspaceTransportRefusal(runtime, environment);
  if (transportRefusal) return transportRefusal;
  const { assertMcpGrantSupported, restrictedNetworkRefusal } = await import('../agents/runtime/registry.js');
  if (networkMode === 'restricted') {
    await runtime.refreshNetworkCapability?.();
    const refusal = restrictedNetworkRefusal(runtime);
    if (refusal) return refusal;
  }
  try { assertMcpGrantSupported(runtime, { name: 'this run', mcpGrant }); }
  catch (error) { if (error instanceof AgentRuntimeCapabilityError) return error.message; throw error; }
  try { await assertPackages(runtime); }
  catch (error) { if (error instanceof AgentRuntimeCapabilityError) return error.message; }
  return undefined;
}

/**
 * Every enabled runner the agent lists that can run it, in order of
 * preference, with what it applies: extension preparation evaluates each
 * before placement, so a runner that cannot apply the run's items is skipped
 * instead of refusing the list. A runner whose support cannot be resolved, or
 * that cannot run the agent at all (see {@link executionRefusalOf}), is left
 * out (placement refuses it too, naming why); a lone runner, or a list none of
 * whose runners remain, gives what {@link extensionRuntimeSupport} gives.
 * `mcpGrant` is the run's ProPR MCP grant (planned for the first listed runner
 * that can reach MCP, before extensions are prepared): runners that cannot
 * carry it are left out, so the items are prepared for a runner placement keeps;
 * so are runners that cannot run the configured `PROPR_WORKSPACE_TRANSPORT`.
 */
export async function extensionRuntimeSupports(
  config: AgentRunConfigSelection, networkMode: AgentNetworkMode = 'open', environment: NodeJS.ProcessEnv = process.env, mcpGrant?: AgentRunMcpGrant,
): Promise<ExtensionRuntimeSupport[]> {
  if (selectedAgentRuntimeNames(config, environment).length === 1) return [await extensionRuntimeSupport(config, networkMode, environment)];
  const { assertRuntimePackagesSupported, getAgentRuntime, resolveAgentRunnerList } = await import('../agents/runtime/registry.js');
  const usable = resolveAgentRunnerList(config, environment).filter(entry => !entry.refusal);
  let packages: Promise<readonly string[]> | undefined;
  const assertPackages = (runtime: ProviderAgentRuntime) => assertRuntimePackagesSupported(runtime, { name: 'this run' }, async () => {
    packages ??= import('../agents/runtime/agentRuntimePackageProfile.js').then(profile => profile.loadConfiguredAgentRuntimePackages());
    return packages;
  });
  const supports: ExtensionRuntimeSupport[] = [];
  for (const { runner } of usable) {
    try {
      if (await executionRefusalOf(getAgentRuntime({ runtime: runner.id }, environment), config, { networkMode, mcpGrant, environment }, assertPackages)) continue;
      supports.push(await extensionRuntimeSupport({ runtime: runner.id }, networkMode, environment));
    } catch { /* placement refuses this runner on its own */ }
  }
  return supports.length ? supports : [await extensionRuntimeSupport(config, networkMode, environment)];
}

/**
 * What decides how a run's library items are filtered and prepared for a
 * runner: whether it applies each class the run's items use (`classes`; every
 * class when not given) and, per class, what the prepared launch bakes in for
 * it. Package servers are mounted (bind mounts) or replayed inside the sandbox
 * by the runtime kind; URL servers point at the gateway derived from the MCP
 * endpoint. Skill bundles are prepared both ways a compatible runner needs
 * (staged for a bind mount, uploaded otherwise) and operator catalog stdio
 * servers carry the same bridge everywhere, so neither binds the transport.
 * Runners with equal keys get the same prepared items; the runner id itself
 * is not part of it, nor are classes the run carries no item of.
 */
export function extensionRuntimeSupportKey(support: ExtensionRuntimeSupport, classes: readonly AgentRuntimeExtensionClass[] = EXTENSION_CLASSES): string {
  const used = EXTENSION_CLASSES.filter(extensionClass => classes.includes(extensionClass));
  const capabilities = used.map(extensionClass => `${extensionClass}=${support.capabilities[extensionClass]}`).join(',');
  const packages = used.includes('packageMcp') ? (support.bindMounts ? 'bind' : `remote:${support.kind}`) : '';
  const gateway = used.includes('remoteMcp') ? support.mcpEndpoint ?? '' : '';
  return `${capabilities};packages=${packages};gateway=${gateway}`;
}

/** The classes of a run's items, before any is dropped for its runner: each decides how the items are filtered. */
export async function extensionClassesOf(set: Pick<ResolvedExtensionSet, 'servers' | 'skills'>, classify: ServerClassifier): Promise<AgentRuntimeExtensionClass[]> {
  const classes = new Set<AgentRuntimeExtensionClass>();
  if (set.skills.length) classes.add('skills');
  for (const server of set.servers) {
    const extensionClass = await classify(server);
    if (extensionClass !== 'unavailable') classes.add(extensionClass);
  }
  return EXTENSION_CLASSES.filter(extensionClass => classes.has(extensionClass));
}

/**
 * URL servers (direct or operator catalog over HTTPS) need only network reach.
 * Package servers are installed next to the agent; operator catalog stdio
 * servers run an executable that must already be in the run's image.
 */
export type ServerClassifier = (server: ExtensionLibraryServer) => Promise<AgentRuntimeExtensionClass | 'unavailable'> | AgentRuntimeExtensionClass | 'unavailable';
export const serverExtensionClass = (server: ExtensionLibraryServer, catalogKind?: 'stdio' | 'https'): AgentRuntimeExtensionClass =>
  server.kind === 'package' ? 'packageMcp' : server.kind === 'catalog' && catalogKind === 'stdio' ? 'catalogMcp' : 'remoteMcp';

export interface ExtensionRuntimeDrop {
  runtime: string;
  servers: string[];
  skills: string[];
  message: string;
}

async function findUnsupportedServers(servers: readonly ExtensionLibraryServer[], support: ExtensionRuntimeSupport, allClassesSupported: boolean, classify: ServerClassifier) {
  const unsupportedServers = new Map<string, AgentRuntimeExtensionClass | 'pypi'>();
  for (const server of servers) {
    if (!support.bindMounts && server.kind === 'package' && server.ecosystem === 'pypi') {
      unsupportedServers.set(server.name, 'pypi');
      continue;
    }
    if (allClassesSupported) continue;
    const extensionClass = await classify(server);
    // An unavailable server (a catalog entry that no longer resolves) is not a runtime gap: it fails at launch as on Docker.
    if (extensionClass !== 'unavailable' && !support.capabilities[extensionClass]) unsupportedServers.set(server.name, extensionClass);
  }
  return unsupportedServers;
}

/**
 * The set without the items this runtime cannot apply. An explicitly added
 * item of such a class refuses the run with the capability error naming it;
 * an auto-applied one is dropped for this run, recorded as skipped, and named
 * in the returned note so the run's events and comment can say so.
 */
export async function applyRuntimeSupport(set: ResolvedExtensionSet, request: AgentExtensionRequest, support: ExtensionRuntimeSupport, classify: ServerClassifier): Promise<{ set: ResolvedExtensionSet; dropped?: ExtensionRuntimeDrop }> {
  const { capabilities, kind } = support;
  const allClassesSupported = EXTENSION_CLASSES.every(extensionClass => capabilities[extensionClass]);
  if (support.bindMounts && allClassesSupported) return { set };
  const runtime = { kind, capabilities: { extensions: capabilities } };
  const unsupportedServers = await findUnsupportedServers(set.servers, support, allClassesSupported, classify);
  const unsupportedSkills = capabilities.skills ? [] : set.skills;
  // Explicit items keep their strict behaviour: refused, never silently dropped.
  for (const extensionClass of ['remoteMcp', 'packageMcp', 'catalogMcp'] as const) {
    const explicit = [...unsupportedServers].filter(([name, c]) => c === extensionClass && request.servers.includes(name)).map(([name]) => name);
    if (explicit.length) throw extensionClassRefusal(runtime, extensionClass, explicit);
  }
  const explicitPypi = [...unsupportedServers].filter(([name, c]) => c === 'pypi' && request.servers.includes(name)).map(([name]) => `"${name}"`);
  const pypiRequirement = 'PyPI MCP servers need Docker with bind mounts.';
  if (explicitPypi.length) throw new ExtensionError(409, `Agent runtime "${runtimeLabel(kind)}" cannot run PyPI MCP servers (${explicitPypi.join(', ')}). ${pypiRequirement}`);
  const explicitSkills = unsupportedSkills.filter(skill => request.skills.includes(skill.bundleId)).map(skill => skill.bundle.name);
  if (explicitSkills.length) throw extensionClassRefusal(runtime, 'skills', explicitSkills);
  if (!unsupportedServers.size && !unsupportedSkills.length) return { set };
  const skipped: ExtensionSkippedItem[] = [
    ...[...unsupportedServers.keys()].map(name => ({ kind: 'server' as const, name, reason: 'agent_runtime_unsupported' as const, source: 'auto' as const })),
    ...unsupportedSkills.map(skill => ({ kind: 'skill' as const, name: skill.bundleId, label: skill.bundle.name, reason: 'agent_runtime_unsupported' as const, source: 'auto' as const })),
  ];
  const servers = [...unsupportedServers.keys()];
  const skills = unsupportedSkills.map(skill => skill.bundle.name);
  const unsupportedClasses = new Set([...unsupportedServers.values(), ...(unsupportedSkills.length ? ['skills' as const] : [])]);
  const classes = [...unsupportedClasses].map(c => c === 'pypi' ? 'PyPI MCP servers' : EXTENSION_CLASS_INFO[c].label);
  const names = [...servers.map(name => `MCP server "${name}"`), ...skills.map(name => `skill bundle "${name}"`)].join(', ');
  const hasPypi = unsupportedClasses.has('pypi');
  const runtimeName = hasPypi ? runtimeLabel(kind) : kind;
  return {
    set: { ...set, servers: set.servers.filter(s => !unsupportedServers.has(s.name)), skills: capabilities.skills ? set.skills : [], skipped: [...set.skipped, ...skipped] },
    dropped: { runtime: kind, servers, skills, message: `Agent runtime "${runtimeName}" cannot run ${classes.join(' or ')}, so this run launched without these auto-applied Extension Library items: ${names}.${hasPypi ? ` ${pypiRequirement}` : ''}` },
  };
}

/** One note for the items a remote run launched without: runtime gaps and package servers whose install cannot travel. */
export function mergeRuntimeDrops(runtime: string, ...drops: ({ servers: string[]; skills?: string[]; message: string } | undefined)[]): ExtensionRuntimeDrop | undefined {
  const present = drops.filter(drop => drop !== undefined);
  if (!present.length) return undefined;
  return { runtime, servers: present.flatMap(drop => drop.servers), skills: present.flatMap(drop => drop.skills ?? []), message: present.map(drop => drop.message).join(' ') };
}

/** The Markdown note a run's issue or pull request comment carries for dropped items. */
export const extensionRuntimeDropNotice = (dropped: ExtensionRuntimeDrop) =>
  `> [!NOTE]\n> ${dropped.message} Run the agent on the docker runtime to apply them.`;

/** One value for the items a run applies: equal servers and skill bundle contents give the same digest. */
export function extensionSetDigest(set: Pick<ResolvedExtensionSet, 'servers' | 'skills'>): string {
  const servers = set.servers.map(server => JSON.stringify(server)).sort();
  const skills = set.skills.map(skill => `${skill.bundleId}:${skill.bundle.digest}`).sort();
  return createHash('sha256').update(JSON.stringify({ servers, skills })).digest('hex').slice(0, 16);
}

/** Fields of the per-run log line: the extension digest and how many items of each class the run carries.
 * `gatewayUrl` (credential-free, never a secret) is the gateway base the run's URL servers are reached at. */
export function extensionApplicationLog(run: { taskId: string; runtime: string; revision: number; set: Pick<ResolvedExtensionSet, 'servers' | 'skills'>;
  requires: Record<AgentRuntimeExtensionClass, readonly string[]>; packageFields: Record<string, unknown>; gatewayUrl?: string }) {
  const { requires } = run;
  return { taskId: run.taskId, runtime: run.runtime, revision: run.revision, extensionDigest: extensionSetDigest(run.set), skills: requires.skills.length,
    urlServers: requires.remoteMcp.length, catalogStdioServers: requires.catalogMcp.length, ...run.packageFields, packageServers: requires.packageMcp.length,
    ...(run.gatewayUrl ? { gatewayUrl: run.gatewayUrl } : {}) };
}
