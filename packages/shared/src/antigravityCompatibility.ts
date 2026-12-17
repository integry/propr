import { currentVibeModel, ANTIGRAVITY_MODELS, ANTIGRAVITY_RETAINED_MODELS, MODEL_INFO_MAP, type ModelInfo } from './modelDefinitions.js';
import { currentOpenCodeModel } from './openCodeCompatibility.js';
import { currentPiModel } from './piCompatibility.js';
import { getDiscoveredModelInfo } from './piModelDiscovery.js';
import { getReasoningLevelsForAgentType, type ModelReasoningLevel } from './reasoningLevels.js';

// Compatibility routes are deliberately absent from the selectable catalog.
export const ANTIGRAVITY_COMPATIBILITY_ROUTES: Record<string, { model: string; effort?: ModelReasoningLevel }> = Object.create(null);
export const ANTIGRAVITY_COMPATIBILITY_ALIASES: Record<string, string> = Object.create(null);
for (const model of ANTIGRAVITY_MODELS) {
    for (const effort of getReasoningLevelsForAgentType('antigravity', model.id)) {
        const id = `${model.id}-${effort}`;
        ANTIGRAVITY_COMPATIBILITY_ROUTES[id] = { model: model.id, effort };
        ANTIGRAVITY_COMPATIBILITY_ALIASES[`antigravity-${model.shortAlias}-${effort}`] = id;
    }
}
// Antigravity no longer serves Gemini 3.6, 3.7 or 3.8 Flash, Gemini 4 Argon or
// Gemini 3.1 Pro. Saved selections, aliases and labels run on Gemini 4 Hydrogen,
// which offers every effort these models had. Labels keep the old IDs so the
// runtime can report the reroute and preserve effort.
const HYDROGEN = 'antigravity-gemini-4-hydrogen';
const RETIRED_GEMINI: ReadonlyArray<readonly [string, string, readonly ModelReasoningLevel[]]> = [
    ...ANTIGRAVITY_RETAINED_MODELS.map(model => [model.id, `antigravity-${model.shortAlias}`,
        getReasoningLevelsForAgentType('antigravity', model.id)] as const),
    ['antigravity-gemini-3.1-pro', 'antigravity-pro', ['low', 'high']],
];
for (const [id, alias, efforts] of RETIRED_GEMINI) {
    ANTIGRAVITY_COMPATIBILITY_ROUTES[id] = { model: HYDROGEN };
    ANTIGRAVITY_COMPATIBILITY_ALIASES[alias] = id;
    for (const effort of efforts) {
        const saved = `${id}-${effort}`;
        ANTIGRAVITY_COMPATIBILITY_ROUTES[saved] = { model: HYDROGEN, effort };
        ANTIGRAVITY_COMPATIBILITY_ALIASES[`${alias}-${effort}`] = saved;
    }
}
for (const family of ['opus', 'sonnet']) {
    const id = `antigravity-claude-${family}-4.6-thinking`;
    ANTIGRAVITY_COMPATIBILITY_ROUTES[id] = { model: `antigravity-claude-${family}-5.5`, effort: 'high' };
    ANTIGRAVITY_COMPATIBILITY_ALIASES[`antigravity-${family}46-thinking`] = id;
}

// Retired aliases (antigravity-flash38, antigravity-argon-high, ...) also name saved selections.
const RETIRED_ALIAS = new RegExp(`^(?:${RETIRED_GEMINI.map(([, alias]) => alias).join('|')})(?:-|$)`);

export function getAntigravityCompatibilityRoute(id: string) {
    const clean = id.toLowerCase().replace(/^antigravity:/, '');
    const saved = RETIRED_ALIAS.test(clean) ? ANTIGRAVITY_COMPATIBILITY_ALIASES[clean] ?? clean : clean;
    return ANTIGRAVITY_COMPATIBILITY_ROUTES[saved];
}

function savedModelBase(type: string, id: string): string {
    if (type === 'antigravity') return getAntigravityCompatibilityRoute(id)?.model ?? id;
    if (type === 'vibe') return currentVibeModel(id);
    if (type === 'pi') return currentPiModel(id);
    return type === 'opencode' ? currentOpenCodeModel(id) : id;
}

/** Antigravity, OpenCode, Pi and Vibe also accept saved IDs of retired models routed to one the agent supports. */
export function antigravitySupportedModel(config: { type: string; supportedModels: string[] }, id: string): boolean {
    const base = savedModelBase(config.type, id);
    return config.supportedModels.some(model => model.toLowerCase() === base.toLowerCase());
}

/** Exact for other agents; Antigravity, OpenCode, Pi and Vibe also accept saved routes to a model they support. */
export function agentSupportsSavedModel(config: { type: string; supportedModels: string[] }, id: string): boolean {
    return config.supportedModels.includes(id)
        || ((config.type === 'antigravity' || config.type === 'opencode' || config.type === 'pi' || config.type === 'vibe') && antigravitySupportedModel(config, id));
}

/** A saved Antigravity base ID the CLI retired resolves to the model it now runs on; effort routes stay as saved. */
export function currentAntigravityModel(id: string): string {
    const route = getAntigravityCompatibilityRoute(id);
    return route && !route.effort ? route.model : id;
}

/** Resolve metadata for current models and saved Antigravity or Vibe execution routes. */
export function getModelInfoWithAntigravityCompatibility(id: string): ModelInfo | undefined {
    const model = getAntigravityCompatibilityRoute(id)?.model ?? currentVibeModel(id);
    // Discovered Pi models (context window and limits from Pi) only fill catalog gaps.
    return MODEL_INFO_MAP[model] ?? ANTIGRAVITY_RETAINED_MODELS.find(candidate => candidate.id === model) ?? getDiscoveredModelInfo(model);
}
