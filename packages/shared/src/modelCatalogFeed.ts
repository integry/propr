import { AGENT_MODELS, AGENT_TYPES, type AgentType, type ModelInfo } from './modelDefinitions.js';
import { isLegacyCatalogModel } from './modelCatalogLifecycle.js';

export interface CatalogModel extends ModelInfo { lifecycle: 'active' | 'legacy' }
export interface ModelCatalog {
  schemaVersion: 1;
  agents: Record<AgentType, CatalogModel[]>;
}
export interface ModelCatalogManifest {
  schemaVersion: 1;
  revision: string;
  changedAt: string;
  /** Up to 32 distinct preceding first-parent catalog digests, newest first. */
  previousRevisions?: string[];
}

const agentTypes = [...AGENT_TYPES].sort();

// Preserve the order of models within each agent. This is display order, never
// an instruction to select a default. Only these data fields may leave ProPR.
function project(model: CatalogModel): CatalogModel {
  return {
    id: model.id, name: model.name, shortName: model.shortName, shortAlias: model.shortAlias,
    githubLabel: model.githubLabel, contextWindow: model.contextWindow, maxTokens: model.maxTokens,
    openRouterId: model.openRouterId,
    ...(model.minAgentVersion === undefined ? {} : { minAgentVersion: model.minAgentVersion }),
    ...(model.cliEffort === undefined ? {} : { cliEffort: model.cliEffort }),
    lifecycle: model.lifecycle,
  };
}

function groupModels(forAgent: (agent: AgentType) => CatalogModel[]): ModelCatalog {
  const agents = {} as ModelCatalog['agents'];
  for (const agent of agentTypes) agents[agent] = forAgent(agent);
  return { schemaVersion: 1, agents };
}

export function bundledModelCatalog(): ModelCatalog {
  return groupModels(agent => AGENT_MODELS[agent].map(model => project({
    ...model, lifecycle: isLegacyCatalogModel(agent, model.id) ? 'legacy' : 'active',
  })));
}

/** Canonical UTF-8 bytes include a single trailing newline. Hash the raw bytes
 * when checking a downloaded blob; use this only to compute a bundled revision
 * or to publish. Never reserialize untrusted input before checking its digest. */
export function serializeModelCatalog(catalog: ModelCatalog): string {
  return JSON.stringify(groupModels(agent => catalog.agents[agent].map(project))) + '\n';
}
