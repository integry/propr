import { AGENT_TYPES } from "@propr/shared";

export interface AgentModelMatrixEntry {
  alias: string;
  supportedModels: string[];
  defaultModel?: string;
}

export interface SelectedAgentModelPair {
  agent_alias: string;
  model_name: string;
}

export interface AgentCatalogMatrixEntry extends AgentModelMatrixEntry {
  type: string;
  enabled: boolean;
}

export interface CheckoutModelMatrix {
  pairs: SelectedAgentModelPair[];
  supportedConfiguredCount: number;
  outsideScope: { alias: string; type: string; modelCount: number }[];
}

const checkoutAgentTypes: ReadonlySet<string> = new Set(AGENT_TYPES);

/** The live target can run a different build; its management catalog is not this checkout's launch contract. */
export function selectCheckoutModelMatrix(agents: readonly AgentCatalogMatrixEntry[], maxPairs: number): CheckoutModelMatrix {
  const enabled = agents.filter((agent) => agent.enabled);
  const supported = enabled.filter((agent) => checkoutAgentTypes.has(agent.type));
  const outsideScope = enabled.filter((agent) => !checkoutAgentTypes.has(agent.type))
    .map(({ alias, type, supportedModels }) => ({ alias, type, modelCount: supportedModels.length }));
  return {
    pairs: selectAgentModelPairs(supported, maxPairs),
    supportedConfiguredCount: supported.reduce((total, agent) => total + agent.supportedModels.length, 0),
    outsideScope,
  };
}

export function requireCheckoutModelPairs(matrix: CheckoutModelMatrix): SelectedAgentModelPair[] {
  if (matrix.pairs.length === 0) throw new Error("No enabled model for a coding agent type supported by this test checkout");
  return matrix.pairs;
}

export function checkoutModelMatrixSummary(matrix: CheckoutModelMatrix, maxPairs: number): string[] {
  return [
    `Selected ${matrix.pairs.length}/${matrix.supportedConfiguredCount} configured agent/model pairs supported by this checkout (limit=${maxPairs || "all"})`,
    ...matrix.outsideScope.map(({ alias, type, modelCount }) =>
      `Not exercised: ${JSON.stringify(alias)} (${JSON.stringify(type)}, ${modelCount} configured model(s)). This test checkout does not support that agent type.`),
  ];
}

export function parseModelPairLimit(raw: string | undefined, fallback = 8): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : fallback;
}

/** Select one model per agent first, then fill the remaining deterministic slots. */
export function selectAgentModelPairs(
  agents: AgentModelMatrixEntry[],
  maxPairs: number,
): SelectedAgentModelPair[] {
  const pairsByAgent = [...agents]
    .sort((left, right) => left.alias.localeCompare(right.alias))
    .map((agent) => {
      const models = [...new Set(agent.supportedModels)].sort();
      const representativeModel = agent.defaultModel && models.includes(agent.defaultModel)
        ? agent.defaultModel
        : models[0]!;
      return { alias: agent.alias, models, representativeModel };
    })
    .filter((agent) => agent.models.length > 0);
  const representatives = pairsByAgent.map((agent) => ({
    agent_alias: agent.alias,
    model_name: agent.representativeModel,
  }));
  const remaining = pairsByAgent.flatMap((agent) => agent.models
    .filter((model) => model !== agent.representativeModel)
    .map((model) => ({
      agent_alias: agent.alias,
      model_name: model,
    })));
  const ordered = [...representatives, ...remaining];
  return maxPairs === 0 ? ordered : ordered.slice(0, maxPairs);
}
