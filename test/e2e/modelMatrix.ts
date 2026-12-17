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

export type ModelMatrixScope = "live-catalog" | "stock-checkout";

export interface LiveModelMatrix {
  scope: ModelMatrixScope;
  pairs: SelectedAgentModelPair[];
  inScopeConfiguredCount: number;
  outsideScope: { alias: string; type: string; modelCount: number }[];
}

const checkoutAgentTypes: ReadonlySet<string> = new Set(AGENT_TYPES);

export function parseModelMatrixScope(raw: string | undefined): ModelMatrixScope {
  if (!raw || raw === "live-catalog") return "live-catalog";
  if (raw === "stock-checkout") return raw;
  throw new Error("PROPR_E2E_MODEL_MATRIX_SCOPE must be live-catalog or stock-checkout");
}

/** Direct runs validate the target catalog; scheduled stock nightlies exercise only the checkout's types. */
export function selectLiveModelMatrix(
  agents: readonly AgentCatalogMatrixEntry[], maxPairs: number, scope: ModelMatrixScope = "live-catalog",
): LiveModelMatrix {
  const enabled = agents.filter((agent) => agent.enabled);
  const inScope = enabled.filter((agent) => scope === "live-catalog" || checkoutAgentTypes.has(agent.type));
  const outsideScope = scope === "stock-checkout" ? enabled.filter((agent) => !checkoutAgentTypes.has(agent.type))
    .map(({ alias, type, supportedModels }) => ({ alias, type, modelCount: supportedModels.length })) : [];
  return {
    scope,
    pairs: selectAgentModelPairs(inScope, maxPairs),
    inScopeConfiguredCount: inScope.reduce((total, agent) => total + agent.supportedModels.length, 0),
    outsideScope,
  };
}

export function requireModelMatrixPairs(matrix: LiveModelMatrix): SelectedAgentModelPair[] {
  if (matrix.pairs.length === 0) throw new Error(`No enabled model eligible under the ${matrix.scope} model matrix policy`);
  return matrix.pairs;
}

/** Show terminal controls and bidi/line formatting visibly, without letting them affect nearby output. */
export function escapeModelMatrixControls(value: string): string {
  return value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, (character) => `\\u{${character.codePointAt(0)!.toString(16)}}`);
}

export function modelMatrixSummary(matrix: LiveModelMatrix, maxPairs: number): string[] {
  return [
    `Selected ${matrix.pairs.length}/${matrix.inScopeConfiguredCount} configured agent/model pairs (scope=${matrix.scope}; limit=${maxPairs || "all"})`,
    ...matrix.outsideScope.map(({ alias, type, modelCount }) =>
      escapeModelMatrixControls(`Not exercised by the scheduled checkout policy: ${JSON.stringify(alias)} (${JSON.stringify(type)}, ${modelCount} configured model(s)).`)),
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
