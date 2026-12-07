import { AsyncLocalStorage } from 'node:async_hooks';
import { startsContainer, type AgentRunLaunch } from '../agents/runtime/agentRunLaunch.js';
import type { ExtensionLaunchRequirements } from '../agents/runtime/extensionCapabilities.js';
import type { RemotePackageInstall } from './remotePackageServers.js';

/** One validated skill bundle file, relative to {@link EXTENSION_SKILLS_ROOT}. */
export interface ExtensionSkillFile { path: string; content: Buffer }
/** Where library skill bundles are readable in every runtime: `<root>/<bundle id>/SKILL.md`. */
export const EXTENSION_SKILLS_ROOT = '/opt/propr/extensions';

interface LaunchContext {
  taskId: string; secrets: string[];
  /** Docker CLI mount arguments (skill staging and package mounts). */
  mounts: string[];
  beforeLaunch: (window?: object, validateResources?: boolean) => Promise<void>;
  /** Item names by class; a runtime refuses only the classes it cannot apply. Absent means every class. */
  requires?: ExtensionLaunchRequirements;
  /** Validated skill bundle files, for runtimes that upload them instead of bind-mounting the staging directory. */
  skillFiles?: readonly ExtensionSkillFile[];
  /** The extension gateway URL the run's URL MCP servers point at, so a restricted runtime can allow its host. */
  gatewayUrl?: string;
  /** Package servers a runtime without bind mounts installs inside the sandbox before the agent starts. */
  packageInstall?: RemotePackageInstall;
}
export const launchContext = new AsyncLocalStorage<LaunchContext>();
export const currentExtensionLaunch = () => launchContext.getStore();
export function extensionLaunchForRun(command: string, args: string[], options: { taskId?: string; costCapExempt?: boolean; extensionAgentLaunch?: boolean; agentRun?: AgentRunLaunch }) {
  const context = currentExtensionLaunch();
  return context && startsContainer(command, args, options) && options.extensionAgentLaunch === true && options.taskId === context.taskId && !options.costCapExempt ? context : undefined;
}

/**
 * The runner a run's Extension Library items were filtered for (auto-applied
 * items of classes it cannot apply dropped, the rest prepared for it), and a
 * key of what that runner applies. Placement refuses a listed runner whose key
 * differs, so a run is never filtered for one runner and launched on another.
 */
export interface ExtensionRuntimeFilter { taskId: string; runner: string; key: string; networkMode?: 'open' | 'restricted' }
export const extensionRuntimeFilterContext = new AsyncLocalStorage<ExtensionRuntimeFilter>();
/** The filter of the run being launched: only the agent launch of the task it was resolved for. */
export function extensionRuntimeFilterForRun(options: { taskId?: string; costCapExempt?: boolean; extensionAgentLaunch?: boolean }): ExtensionRuntimeFilter | undefined {
  const filter = extensionRuntimeFilterContext.getStore();
  return filter && options.extensionAgentLaunch === true && options.taskId === filter.taskId && !options.costCapExempt ? filter : undefined;
}
