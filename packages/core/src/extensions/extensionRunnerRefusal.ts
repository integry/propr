import { agentRuntimeSupportsExtensions, type ExtensionLibraryServer } from '@propr/shared';
import type { AgentConfig } from '../agents/types.js';
import { AgentRuntimeCapabilityError } from '../agents/runtime/extensionCapabilities.js';
import { db } from '../db/connection.js';
import { currentAgentNetworkPolicy } from '../network/egressExecution.js';
import type { AgentNetworkMode } from '../network/networkPolicy.js';
import { ExtensionError } from './extensionErrors.js';
import { ExtensionLibraryStore } from './extensionProfileStore.js';
import { applyRuntimeSupport, extensionRuntimeSupport, serverExtensionClass } from './extensionRuntimeSupport.js';

/** The library items a run adds explicitly, as its launch requests them (`AgentTaskOptions.extensions`). */
export interface ExplicitExtensionItems {
  servers: readonly string[];
  skills: readonly string[];
  /** The run's repositories (the issue repository when the run names none). */
  repositories: readonly string[];
  allowWrite?: boolean;
}

/** What of the Extension Library the explicit items are resolved and classified with. */
export type ExplicitExtensionLibrary = Pick<ExtensionLibraryStore, 'currentSkills' | 'resolveLaunch' | 'catalog'>;

/**
 * Why a listed runner cannot apply the run's explicitly added library items,
 * or undefined: the refusal extension preparation (`selectExtensionRunner`)
 * would give for that runner's declared capabilities, known before the run
 * has a ProPR MCP grant. The grant's transport is planned for a runner that
 * can apply them, since preparation then keeps only runners that can carry
 * the grant. Auto-applied items are only dropped, never refused, so they do
 * not count. Undefined as a whole when nothing is added explicitly, the agent
 * cannot receive extensions (every runner refuses alike), or the items
 * cannot be resolved here (the launch refuses them on any runner).
 */
export async function explicitExtensionRunnerRefusal(
  config: Partial<Pick<AgentConfig, 'alias' | 'type' | 'cliVersionResolved'>>,
  items: ExplicitExtensionItems,
  { environment = process.env, networkMode = currentAgentNetworkPolicy()?.mode, store = new ExtensionLibraryStore(db) }: {
    environment?: NodeJS.ProcessEnv; networkMode?: AgentNetworkMode; store?: ExplicitExtensionLibrary;
  } = {},
): Promise<((runner: string) => Promise<string | undefined>) | undefined> {
  if (!items.servers.length && !items.skills.length) return undefined;
  if (!config.alias || !config.type || !agentRuntimeSupportsExtensions(config.type, config.cliVersionResolved)) return undefined;
  let request: { autoApply: false; servers: string[]; skills: string[] };
  let set: Awaited<ReturnType<ExtensionLibraryStore['resolveLaunch']>>['set'];
  try {
    // As the launch resolves them: skill ids a sync moved follow the library, and only the explicit items are kept.
    request = { autoApply: false, servers: [...items.servers], skills: await store.currentSkills([...items.skills]) };
    ({ set } = await store.resolveLaunch({
      agentAlias: config.alias, runtime: config.type, cliVersion: config.cliVersionResolved ?? null, repositories: [...items.repositories],
      allowWrite: items.allowWrite === true, autoApply: false, additional: { servers: request.servers, skills: request.skills },
    }, false));
  } catch { return undefined; }
  if (!set.servers.length && !set.skills.length) return undefined;
  const catalog = store.catalog;
  const classify = async (server: ExtensionLibraryServer) => {
    if (server.kind !== 'catalog') return serverExtensionClass(server);
    try { return serverExtensionClass(server, (await catalog.resolve(server.catalogId, server.digest, server.tools, server.capability)).kind); }
    catch { return 'unavailable' as const; }
  };
  return async runner => {
    try {
      await applyRuntimeSupport(set, request, await extensionRuntimeSupport({ runtime: runner }, networkMode, environment), classify);
      return undefined;
    } catch (error) {
      if (error instanceof AgentRuntimeCapabilityError || error instanceof ExtensionError) return error.message;
      // Support that cannot be resolved here is left to placement, which refuses the runner on its own.
      return undefined;
    }
  };
}
