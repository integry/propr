import { ANTIGRAVITY_COMPATIBILITY_ALIASES, getAntigravityCompatibilityRoute, antigravitySupportedModel } from '../agents/impl/antigravityModelIds.js';
import { currentVibeModel, OPENCODE_RETIRED_MODEL_ALIASES, OPENCODE_RETIRED_MODEL_ROUTES, PI_RETIRED_MODEL_ALIASES, PI_RETIRED_MODEL_ROUTES, claudeRetainedModelForLabel, currentClaudeModel, getModelInfoWithAntigravityCompatibility } from '@propr/shared';
import { AgentRegistry } from '../agents/AgentRegistry.js';
import type { AgentConfig } from '../agents/types.js';
import { toProprOpenCodeModelId, toOpenCodeGoOpenRouterId } from '../agents/impl/openCodeModelIds.js';
import { isPiModelId, toPiCliModel, toPiOpenRouterId, PI_MODEL_PREFIX } from '../agents/impl/piModelIds.js';
import { MODEL_SHORT_NAMES, MODEL_INFO_MAP, ALL_MODELS, AGENT_MODELS, type AgentType } from './modelDefinitions.js';

export type ModelAlias = string;
export type ModelId = string;

// Re-export MODEL_SHORT_NAMES from modelDefinitions for backwards compatibility
export { MODEL_SHORT_NAMES };

/**
 * Gets the short display name for a model ID.
 * Used for PR titles and other display purposes.
 * Sources short names from modelDefinitions.ts (single source of truth).
 */
export function getModelShortName(modelId: string | undefined): string {
    if (!modelId) return 'AI';
    const modelInfo = getModelInfoWithAntigravityCompatibility(modelId);
    if (modelInfo?.shortName) return modelInfo.shortName;
    const piModel = piUnderlyingModel(modelId);
    if (piModel && MODEL_INFO_MAP[`${PI_MODEL_PREFIX}${piModel}`]) return MODEL_INFO_MAP[`${PI_MODEL_PREFIX}${piModel}`].shortName;
    // Pi model refs may end in a `:<variant>` (e.g. OpenRouter `:free`), so their leaf is the model name.
    const normalized = piModel ? stripPiModelVariant(piModel) : modelId.substring(modelId.lastIndexOf(':') + 1);
    const leaf = normalized.substring(normalized.lastIndexOf('/') + 1);
    return leaf
        .split(/[-_.]+/)
        .filter(Boolean)
        .map(part => {
            const lower = part.toLowerCase();
            if (/^gpt$/.test(lower)) return 'GPT';
            if (/^ai$/.test(lower)) return 'AI';
            return lower.charAt(0).toUpperCase() + lower.slice(1);
        })
        .join(' ') || 'AI';
}

/** The `provider/model` behind a ProPR Pi model id, without a thinking suffix. */
/** Drops a trailing `:<variant>` from the last path segment of a Pi model ref. */
function stripPiModelVariant(model: string): string {
    const colon = model.indexOf(':', model.lastIndexOf('/') + 1);
    return colon < 0 ? model : model.slice(0, colon);
}

function piUnderlyingModel(modelId: string): string | undefined {
    if (!isPiModelId(modelId)) return undefined;
    try { return toPiCliModel(modelId).model; } catch { return undefined; }
}

/**
 * Gets the full display name for a model ID.
 * Used for PR comments and detailed displays where the full name is preferred.
 * E.g., "Claude Opus 4.5" instead of "Claude Opus"
 */
export function getModelName(modelId: string | undefined): string {
    if (!modelId) return 'AI';
    const modelInfo = getModelInfoWithAntigravityCompatibility(modelId);
    const piModel = piUnderlyingModel(modelId);
    return modelInfo?.name || (piModel && MODEL_INFO_MAP[`${PI_MODEL_PREFIX}${piModel}`]?.name) || getModelShortName(modelId);
}

/**
 * Result of resolving an LLM label to agent and model.
 */
export interface LlmLabelResolution {
    agentAlias: string;
    model: string;
}

/**
 * Static model aliases for backwards compatibility.
 * These map short names to full Claude model IDs.
 * Default aliases (fable, opus, sonnet, haiku) point to the latest versions for each tier.
 * Use opus45/sonnet45 aliases for older Claude Code versions.
 */
const MODEL_ALIASES: Record<ModelAlias, ModelId> = {
    // Fable aliases (top tier, above Opus)
    'fable': 'claude-fable-5-2',
    'claude-fable': 'claude-fable-5-2',

    'fable52': 'claude-fable-5-2',
    'fable-5-2': 'claude-fable-5-2',
    'claude-fable-5-2': 'claude-fable-5-2',

    // Explicit Fable 5.1 aliases (legacy)
    'fable51': 'claude-fable-5-1',
    'fable-5-1': 'claude-fable-5-1',
    'claude-fable-5-1': 'claude-fable-5-1',

    // Explicit Fable 5 aliases
    'fable5': 'claude-fable-5',
    'fable-5': 'claude-fable-5',
    'claude-fable-5': 'claude-fable-5',

    // Default aliases point to latest tier models
    'opus': 'claude-opus-5-6',
    'claude-opus': 'claude-opus-5-6',

    // Explicit 5.6 aliases
    'opus56': 'claude-opus-5-6',
    'opus-5-6': 'claude-opus-5-6',
    'claude-opus-5-6': 'claude-opus-5-6',

    // Explicit 5.5 aliases (legacy)
    'opus55': 'claude-opus-5-5',
    'opus-5-5': 'claude-opus-5-5',
    'claude-opus-5-5': 'claude-opus-5-5',

    // Explicit 5 aliases
    'opus5': 'claude-opus-5',
    'opus-5': 'claude-opus-5',
    'claude-opus-5': 'claude-opus-5',

    // Explicit 4.8 aliases
    'opus48': 'claude-opus-4-8',
    'opus-4-8': 'claude-opus-4-8',
    'claude-opus-4-8': 'claude-opus-4-8',

    'sonnet': 'claude-sonnet-5-6',
    'claude-sonnet': 'claude-sonnet-5-6',

    'sonnet56': 'claude-sonnet-5-6',
    'sonnet-5-6': 'claude-sonnet-5-6',
    'claude-sonnet-5-6': 'claude-sonnet-5-6',

    // Explicit Sonnet 5.5 aliases (legacy)
    'sonnet55': 'claude-sonnet-5-5',
    'sonnet-5-5': 'claude-sonnet-5-5',
    'claude-sonnet-5-5': 'claude-sonnet-5-5',

    'sonnet5': 'claude-sonnet-5',
    'sonnet-5': 'claude-sonnet-5',
    'claude-sonnet-5': 'claude-sonnet-5',

    // Explicit 4.7 aliases
    'opus47': 'claude-opus-4-7',
    'opus-4-7': 'claude-opus-4-7',
    'claude-opus-4-7': 'claude-opus-4-7',

    // Explicit 4.6 aliases
    'opus46': 'claude-opus-4-6',
    'opus-4-6': 'claude-opus-4-6',
    'claude-opus-4-6': 'claude-opus-4-6',

    'sonnet46': 'claude-sonnet-4-6',
    'sonnet-4-6': 'claude-sonnet-4-6',
    'claude-sonnet-4-6': 'claude-sonnet-4-6',

    // Explicit 4.5 aliases (for older Claude Code versions). Sonnet 4.5 is
    // deprecated; from its 2026-11-30 retirement it runs on Sonnet 5.5.
    'opus45': 'claude-opus-4-5-20251101',
    'opus-4-5': 'claude-opus-4-5-20251101',
    'claude-opus-4-5': 'claude-opus-4-5-20251101',

    'sonnet45': 'claude-sonnet-4-5-20250929',
    'sonnet-4-5': 'claude-sonnet-4-5-20250929',
    'claude-sonnet-4-5': 'claude-sonnet-4-5-20250929',

    // Haiku aliases: the plain alias points to the latest Haiku
    'haiku': 'claude-haiku-5-5',
    'claude-haiku': 'claude-haiku-5-5',

    'haiku55': 'claude-haiku-5-5',
    'haiku-5-5': 'claude-haiku-5-5',
    'claude-haiku-5-5': 'claude-haiku-5-5',

    'haiku45': 'claude-haiku-4-5-20251001',
    'haiku-4-5': 'claude-haiku-4-5-20251001',
    'claude-haiku-4-5': 'claude-haiku-4-5-20251001'
};

/**
 * Gets the OpenRouter model ID for pricing lookups.
 * Uses the openRouterId field from ModelInfo (modelDefinitions.ts).
 */
function getOpenRouterId(internalModelId: ModelId): string {
    const modelInfo = getModelInfoWithAntigravityCompatibility(internalModelId);
    if (modelInfo?.openRouterId) return modelInfo.openRouterId;
    // Native opencode-go/* models aren't in the curated catalog; derive their
    // OpenRouter slug so pricing/cost still resolves.
    const openCodeGoId = toOpenCodeGoOpenRouterId(internalModelId);
    if (openCodeGoId) return openCodeGoId;
    // A Pi model with a thinking suffix prices as its catalog entry; one routed
    // through OpenRouter carries its OpenRouter slug.
    const piModel = piUnderlyingModel(internalModelId);
    const piInfo = piModel ? MODEL_INFO_MAP[`${PI_MODEL_PREFIX}${piModel}`] : undefined;
    if (piInfo?.openRouterId) return piInfo.openRouterId;
    const piOpenRouterId = toPiOpenRouterId(internalModelId);
    if (piOpenRouterId) return piOpenRouterId;
    // An agent can be configured with an alias ("fable", "fable51", "opus55"),
    // and that raw string is what gets recorded against a run. Resolve it so
    // cost uses the model's own published rates instead of falling through to
    // OpenRouter's generic pricing for an ID it does not know.
    if (internalModelId) {
        const alias = resolveModelAlias(internalModelId);
        const aliasedInfo = getModelInfoWithAntigravityCompatibility(alias);
        if (aliasedInfo?.openRouterId) return aliasedInfo.openRouterId;
    }
    return internalModelId;
}

function isOpenCodeModelId(modelId: string): boolean {
    const lowerModel = modelId.toLowerCase();
    return lowerModel.startsWith('opencode-') || lowerModel.startsWith('opencode/') || lowerModel.startsWith('opencode-go/') || lowerModel.startsWith('opencode:');
}

function isOpenCodeKimiModel(modelId: string): boolean {
    return isOpenCodeModelId(modelId) && modelId.toLowerCase().includes('kimi-k2.6');
}

function isOpenCodeFreeModel(modelId: string): boolean {
    const lowerModel = modelId.toLowerCase();
    return lowerModel.startsWith('opencode-') && !lowerModel.includes('/') && (lowerModel.includes('free') || lowerModel === 'opencode-big-pickle');
}

/**
 * Error thrown when no default model is configured.
 * Users must configure at least one AI agent with a default model.
 */
export class NoDefaultModelConfiguredError extends Error {
    constructor() {
        super(
            'No default AI model configured. Please go to the AI Agents screen and set up at least one AI agent with a default model.'
        );
        this.name = 'NoDefaultModelConfiguredError';
    }
}

function resolveModelAlias(modelNameOrAlias?: string | null): ModelId {
    if (!modelNameOrAlias) {
        const defaultModel = getDefaultModel();
        if (!defaultModel) {
            throw new NoDefaultModelConfiguredError();
        }
        return defaultModel;
    }

    const lowerCaseModel = modelNameOrAlias.toLowerCase();
    if (ANTIGRAVITY_COMPATIBILITY_ALIASES[lowerCaseModel]) return ANTIGRAVITY_COMPATIBILITY_ALIASES[lowerCaseModel];
    if (getAntigravityCompatibilityRoute(lowerCaseModel)) return lowerCaseModel;
    const vibeRoute = currentVibeModel(lowerCaseModel);
    if (vibeRoute !== lowerCaseModel) return vibeRoute;
    const openCodeRoute = OPENCODE_RETIRED_MODEL_ROUTES[lowerCaseModel] ?? OPENCODE_RETIRED_MODEL_ALIASES[lowerCaseModel]
        ?? OPENCODE_RETIRED_MODEL_ALIASES[`opencode-${lowerCaseModel}`];
    if (openCodeRoute) return openCodeRoute;
    // A retired Pi preset (`pi-devstral2`, or its saved ID) runs on its successor.
    const piRoute = PI_RETIRED_MODEL_ROUTES[lowerCaseModel] ?? PI_RETIRED_MODEL_ALIASES[lowerCaseModel];
    if (piRoute) return piRoute;
    // `claude-sonnet45` (a retired Claude model's label) runs on its successor.
    const retainedClaude = claudeRetainedModelForLabel(lowerCaseModel);
    if (retainedClaude) return currentClaudeModel(retainedClaude);

    // 1. Check static MODEL_ALIASES (backwards compatibility for Claude aliases)
    if (MODEL_ALIASES[lowerCaseModel]) {
        return MODEL_ALIASES[lowerCaseModel];
    }

    // 2. Check if it's an exact model ID in MODEL_INFO_MAP
    if (MODEL_INFO_MAP[modelNameOrAlias]) {
        return modelNameOrAlias;
    }

    // 3. Check if it matches a shortAlias in MODEL_INFO_MAP (e.g., "mistral" -> "mistral-medium-3.5")
    for (const modelInfo of ALL_MODELS) {
        if (modelInfo.shortAlias.toLowerCase() === lowerCaseModel) {
            return modelInfo.id;
        }
    }

    // 4. Check if it matches an "agentType-shortAlias" pattern (e.g., "vibe-mistral" -> "mistral-medium-3.5")
    // This handles labels like "llm-vibe-mistral" where the prefix indicates agent type
    const dashIdx = lowerCaseModel.indexOf('-');
    if (dashIdx > 0) {
        const possibleAgentType = lowerCaseModel.substring(0, dashIdx);
        const possibleAlias = lowerCaseModel.substring(dashIdx + 1);
        const candidateModels = possibleAgentType in AGENT_MODELS
            ? AGENT_MODELS[possibleAgentType as AgentType]
            : ALL_MODELS;
        for (const modelInfo of candidateModels) {
            if (modelInfo.shortAlias.toLowerCase() === possibleAlias) {
                return modelInfo.id;
            }
        }
    }

    return modelNameOrAlias;
}

/**
 * Selects the preferred default model for an agent type when no explicit default is set.
 * Preference rules:
 * - Claude: prefer Opus, then Sonnet (skip Haiku)
 * - Antigravity: prefer Pro models, then Opus-class models
 * - Codex (OpenAI): prefer GPT (skip mini/spark variants)
 * - OpenCode: prefer built-in free models, then the configured Kimi default
 */
function getPreferredModelForAgent(config: AgentConfig): string | null {
    const models = config.supportedModels;
    if (!models || models.length === 0) return null;

    const lowerModels = models.map(m => m.toLowerCase());

    switch (config.type) {
        case 'claude': {
            // Prefer Opus, then Sonnet
            const opus = models.find((_m, i) => lowerModels[i].includes('opus'));
            if (opus) return opus;
            const sonnet = models.find((_m, i) => lowerModels[i].includes('sonnet'));
            if (sonnet) return sonnet;
            break;
        }
        case 'antigravity': {
            // Prefer Pro (not Flash)
            const pro = models.find((_m, i) => lowerModels[i].includes('pro'));
            if (pro) return pro;
            const opus = models.find((_m, i) => lowerModels[i].includes('opus'));
            if (opus) return opus;
            break;
        }
        case 'codex': {
            // Prefer GPT (not mini, not spark)
            const gpt = models.find((_m, i) =>
                lowerModels[i].startsWith('gpt') &&
                !lowerModels[i].includes('mini') &&
                !lowerModels[i].includes('spark')
            );
            if (gpt) return gpt;
            break;
        }
        case 'opencode': {
            const free = models.find(isOpenCodeFreeModel);
            if (free) return free;
            const kimi = models.find(isOpenCodeKimiModel);
            if (kimi) return kimi;
            break;
        }
    }

    // Ultimate fallback: first supported model
    return models[0];
}

function getDefaultModel(): ModelId | null {
    // Try the configured default agent's model from settings
    try {
        const registry = AgentRegistry.getInstance();
        const defaultAgent = registry.getDefaultAgent();
        if (defaultAgent) {
            // Use the agent's explicit default model if set
            if (defaultAgent.config.defaultModel) {
                return defaultAgent.config.defaultModel;
            }
            // Otherwise auto-select the preferred model for this agent type
            const preferred = getPreferredModelForAgent(defaultAgent.config);
            if (preferred) {
                return preferred;
            }
        }
    } catch {
        // Registry not initialized yet
    }

    // No default model configured - return null for clear failure
    return null;
}

/**
 * Determines the agent type from a model ID.
 * E.g., "antigravity-gemini-3-flash-preview" -> "antigravity", "claude-opus-4-5-20251101" -> "claude"
 */
function getAgentTypeFromModel(modelId: string): AgentType {
    const lowerModel = modelId.toLowerCase();
    if (isOpenCodeModelId(lowerModel)) return 'opencode';
    if (lowerModel.startsWith('grok-')) return 'grok';
    if (lowerModel.startsWith('dot-')) return 'dot';
    if (isPiModelId(lowerModel)) return 'pi';
    if (lowerModel.startsWith('antigravity')) return 'antigravity';
    if (lowerModel.startsWith('claude')) return 'claude';
    if (lowerModel.startsWith('zai-glm-') || lowerModel.startsWith('mistral') || lowerModel.startsWith('devstral') || lowerModel.includes('vibe')) return 'vibe';
    if (lowerModel.startsWith('gpt') || lowerModel.includes('codex')) return 'codex';
    return 'claude'; // Default fallback
}

/**
 * Finds a matching model from agent's supported models based on a short name.
 * E.g., "pro" matches "gemini-2.5-pro", "opus" matches "claude-opus-4-5-20251101"
 * Also matches shortAlias from modelDefinitions (e.g., "g3-flash-preview" matches "gemini-3-flash-preview")
 */
function findAntigravityCompatibilityModel(lowerShort: string, config: AgentConfig): string | null {
    const candidate = lowerShort.startsWith('antigravity-') ? lowerShort : `antigravity-${lowerShort}`;
    const compatibility = resolveModelAlias(candidate);
    // Retired aliases (e.g. "pro") may resolve straight to a current base model.
    const isCompatibility = getAntigravityCompatibilityRoute(compatibility) || ANTIGRAVITY_COMPATIBILITY_ALIASES[candidate];
    return isCompatibility && antigravitySupportedModel(config, compatibility) ? compatibility : null;
}

export function knownVibeModel(suffix: string): string | undefined {
    const key = suffix.toLowerCase();
    const current = currentVibeModel(key);
    if (current !== key) return current;
    return AGENT_MODELS.vibe.find(model => model.id === key || model.shortAlias === key)?.id;
}

export function resolveVibeAccountLabel(lowerLabel: string, agents: { config: AgentConfig }[]): LlmLabelResolution | null {
    // Like a built-in GitHub label, a known Vibe account label pins the
    // requested model even if deselected. Let the caller reject it rather
    // than falling through to a shorter prefix or the account default.
    for (const { config } of agents) {
        if (config.type !== 'vibe' || !lowerLabel.startsWith(config.alias.toLowerCase() + '-')) continue;
        const model = knownVibeModel(lowerLabel.slice(config.alias.length + 1));
        if (!model) continue;
        // An exact account name or a more specific account still owns its label.
        const moreSpecific = agents.some(({ config: other }) =>
            other.alias.length > config.alias.length && (other.alias.toLowerCase() === lowerLabel
                || lowerLabel.startsWith(other.alias.toLowerCase() + '-')));
        if (!moreSpecific) return { agentAlias: config.alias, model };
    }
    return null;
}

export function isUnavailableVibeModel({ agentAlias, model }: LlmLabelResolution, registry: AgentRegistry): boolean {
    if (!model || !knownVibeModel(model)) return false;
    const agent = registry.getAgentByAlias(agentAlias);
    if (!agent) return agentAlias === 'vibe';
    return agent.config.type === 'vibe' && (!agent.config.enabled || !antigravitySupportedModel(agent.config, model));
}

function findMatchingModel(shortName: string, config: AgentConfig, exactOnly = false): string | null {
    const lowerShort = shortName.toLowerCase();
    if (config.type === 'vibe') {
        // A rolling alias must not partially match an older, still selected release.
        const requested = knownVibeModel(lowerShort);
        if (requested) return config.supportedModels.find(model => model.toLowerCase() === requested) ?? null;
    }
    if (config.type === 'antigravity') {
        const compatibility = findAntigravityCompatibilityModel(lowerShort, config);
        if (compatibility) return compatibility;
    }

    // Try exact match against model ID first
    for (const model of config.supportedModels) {
        if (model.toLowerCase() === lowerShort) {
            return model;
        }
    }

    if (config.type === 'opencode') {
        const proprOpenCodeModel = toProprOpenCodeModelId(shortName).toLowerCase();
        for (const model of config.supportedModels) {
            if (model.toLowerCase() === proprOpenCodeModel) {
                return model;
            }
        }
    }

    // Prefer the canonical model behind a bare tier alias (e.g. "fable" -> Fable 5.2)
    // over older releases whose IDs also contain the alias.
    const canonical = MODEL_ALIASES[lowerShort];
    if (canonical) {
        const canonicalModel = config.supportedModels.find(model => model.toLowerCase() === canonical);
        if (canonicalModel) return canonicalModel;
    }

    // Try exact match against shortAlias from modelDefinitions
    // This handles cases like "g3-flash-preview" matching model "gemini-3-flash-preview"
    for (const model of config.supportedModels) {
        const modelInfo = MODEL_INFO_MAP[model];
        if (modelInfo && modelInfo.shortAlias.toLowerCase() === lowerShort) {
            return model;
        }
    }

    if (exactOnly) return null;

    // Partial model IDs take precedence over partial short aliases.
    return config.supportedModels.find(model => model.toLowerCase().includes(lowerShort))
        ?? config.supportedModels.find(model => MODEL_INFO_MAP[model]?.shortAlias.toLowerCase().includes(lowerShort))
        ?? null;
}

export {
    MODEL_ALIASES,
    resolveModelAlias,
    getDefaultModel,
    getPreferredModelForAgent,
    getOpenRouterId,
    getAgentTypeFromModel,
    findMatchingModel,
};

export {
    getAllCustomLabels,
    resolveCustomLabel,
    resolveLlmLabel,
    UnknownAgentAliasError,
    resolveReviewModels,
    ReviewModelResolutionError,
    type ReviewAssignment,
} from './modelLabelResolution.js';
