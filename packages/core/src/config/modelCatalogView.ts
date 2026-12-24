import { AGENT_MODELS, AGENT_TYPES, ALL_MODELS, MODEL_INFO_MAP, type AgentType, type ModelCatalog, type ModelInfo } from '@propr/shared';

// An independent view: do not mutate the bundled definitions. In particular,
// AGENT_DEFAULTS and per-account supportedModels must not change on apply.
let overlay: ModelCatalog | undefined;
let byId = new Map<string, { type: AgentType; model: ModelInfo }>();
let ordered: readonly ModelInfo[] = ALL_MODELS;

export function activateCatalogView(catalog?: ModelCatalog): void {
    overlay = catalog;
    byId = new Map();
    if (catalog) for (const type of AGENT_TYPES) {
        for (const model of catalog.agents[type]) byId.set(model.id, { type, model });
    }
    // Shipped aliases win over bare ambiguous cross-provider nicknames,
    // regardless of the feed's display order. Qualified aliases are exact.
    ordered = catalog
        ? [...ALL_MODELS.map(m => byId.get(m.id)?.model ?? m), ...Array.from(byId.values(), x => x.model).filter(m => !Object.hasOwn(MODEL_INFO_MAP, m.id))]
        : ALL_MODELS;
}
export function catalogModels(type: AgentType): readonly ModelInfo[] { return overlay?.agents[type] ?? AGENT_MODELS[type]; }
export function catalogModel(id: string): ModelInfo | undefined { return byId.get(id)?.model ?? (Object.hasOwn(MODEL_INFO_MAP, id) ? MODEL_INFO_MAP[id] : undefined); }
export function catalogModelType(id: string): AgentType | undefined { return byId.get(id)?.type; }
export function catalogModelList(): readonly ModelInfo[] { return ordered; }
