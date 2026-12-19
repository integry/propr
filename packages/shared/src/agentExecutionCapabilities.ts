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
  /** Goals run on this runtime for at least one agent type ({@link goalAgentTypes}). */
  goals: boolean;
  /** The agent types whose goals the runtime runs. */
  goalAgentTypes?: readonly AgentType[];
  /**
   * How a running goal takes corrections: `live` into the running session
   * (Docker), or `boundary`, where every agent's corrections, pause, cancel and
   * model changes apply at the next step boundary (Sprites, Fly Machines).
   */
  goalSteering?: 'live' | 'boundary';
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
  /** Reasons a provider's portable existing-config path cannot be resolved by this runner. */
  existingConfigRefusals?: Partial<Record<AgentType, string>>;
}

/** What goals need from a runtime, for "Unavailable on …" notes. */
export const GOAL_RUNTIME_REQUIREMENT = 'Goals run on Docker, Sprites and Fly Machines.';

/** The note shown for goals on a runtime that steers them at boundaries. */
export function goalBoundarySteeringNote(runtime: string): string {
  return `Goals on ${runtimeLabel(runtime)} run in steps. Pause, input and model changes stop the running step at once; the goal then pauses, or resumes the same session with your message. Corrections apply at the next boundary, not live. A question from the agent ends its step, and your answer resumes it. Cancel stops it at once.`;
}

/** The note for a goal agent whose runtime runs goals, but not for its agent type. */
export function goalAgentRuntimeNote(runtime: AgentExecutionRuntimeCapability, agentType: string | undefined): string | undefined {
  if (!runtime.goals || !agentType || !runtime.goalAgentTypes || runtime.goalAgentTypes.includes(agentType as AgentType)) return undefined;
  return `This agent's goals are not available on ${runtimeLabel(runtime.runtime)}. Run them on Docker.`;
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
