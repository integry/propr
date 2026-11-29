import type { AgentType } from './modelDefinitions.js';

export const AGENT_EXECUTION_RUNTIME_LABELS: Readonly<Record<string, string>> = {
  docker: 'Docker', sprites: 'Sprites', 'fly-machines': 'Fly Machines',
};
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
  reattach: boolean;
  workspaceTransports: readonly ('bind' | 'clone')[];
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

export const RUNTIME_CAPABILITY_DOCS = 'https://docs.propr.dev/docs/architecture/agent-runtime';
export const FLY_SETUP_DOCS = 'https://docs.propr.dev/docs/tutorials/setup-fly';
export const FLY_BETA_FEEDBACK = 'https://github.com/integry/propr/issues';
export const FLY_BETA_MESSAGE = 'Fly.io support is in beta, including Fly deployment and the Sprites and Fly Machines runtimes.';
