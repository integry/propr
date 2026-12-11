import type { AgentType } from './modelDefinitions.js';

export const AGENT_EXECUTION_RUNTIME_LABELS: Readonly<Record<string, string>> = {
  docker: 'Docker', sprites: 'Sprites', 'fly-machines': 'Fly Machines', remote: 'Remote runner',
};
export const runtimeLabel = (runtime: string) => AGENT_EXECUTION_RUNTIME_LABELS[runtime] ?? runtime;
export const runtimeNames = (runtimes: readonly string[]) => runtimes.map(runtimeLabel).join(', ');
export const isBetaAgentRuntime = (runtime: string) => runtime === 'sprites' || runtime === 'fly-machines';

export interface AgentExecutionRuntimeCapability {
  runtime: string;
  bindMounts: boolean;
  goals: boolean;
  playgroundWithoutRepository: boolean;
  restrictedNetwork: 'proxy' | 'dns-allowlist' | 'supported' | 'refused';
  runtimePackages: boolean;
  mcpPrivateNetwork: boolean;
  mcpReachableUrl: boolean;
  mcpReverseForward: boolean;
  /** ProPR MCP reaches the run over a forward on a remote runner's connection. */
  mcpRunnerForward?: boolean;
  mcpUnavailable?: string;
  reattach: boolean;
  workspaceTransports: readonly ('bind' | 'clone' | 'none')[];
  extensions: { skills: boolean; remoteMcp: boolean; packageMcp: boolean; catalogMcp: boolean };
  agentTypes: readonly AgentType[];
  cliVersion: 'selectable' | 'pinned' | 'image';
}

export interface AgentExecutionCapabilities {
  defaultRuntime: string;
  activeRuntimes: string[];
  runtimes: AgentExecutionRuntimeCapability[];
  agents: { id: string; alias: string; runtime: string; typeSupported?: boolean; cliVersionRefusal?: string; pinnedCliVersion?: string }[];
  flyBeta: boolean;
  flyBetaDismissed: boolean;
}

export function runtimeForAgent(data: AgentExecutionCapabilities | undefined, agentId: string | undefined) {
  const name = data?.agents.find(agent => agent.id === agentId)?.runtime;
  return data?.runtimes.find(runtime => runtime.runtime === name);
}

export const RUNTIME_CAPABILITY_DOCS = 'https://docs.propr.dev/docs/architecture/agent-runtime';
export const FLY_SETUP_DOCS = 'https://docs.propr.dev/docs/tutorials/setup-fly';
export const FLY_BETA_FEEDBACK = 'https://github.com/integry/propr/issues';
export const FLY_BETA_MESSAGE = 'Fly.io support is in beta, including Fly deployment and the Sprites and Fly Machines runtimes.';
