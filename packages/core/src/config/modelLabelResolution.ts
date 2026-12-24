import { ANTIGRAVITY_COMPATIBILITY_ALIASES, antigravitySupportedModel } from '../agents/impl/antigravityModelIds.js';
import { AgentRegistry } from '../agents/AgentRegistry.js';
import { loadRoutableAgents } from './providerAccountGroups.js';
import { getConfigStrict } from './configStore.js';
import type { AgentConfig } from '../agents/types.js';
import { toProprOpenCodeModelId } from '../agents/impl/openCodeModelIds.js';
import { buildDynamicLlmLabel, GROUPABLE_ACCOUNT_PROVIDERS, OPENCODE_RETIRED_MODEL_ALIASES, PI_RETIRED_MODEL_ALIASES, claudeRetainedModelForLabel, currentClaudeModel, currentOpenCodeModel, currentPiModel, shortHash } from '@propr/shared';
import { resolveDotLabel } from './dotModelLabelResolution.js';
import { resolveHashedVibeLabel } from './hashedVibeLabel.js';
import { catalogModel, catalogModelList } from './modelCatalogView.js';
import { type AgentType } from './modelDefinitions.js';
import {
    MODEL_ALIASES,
    NoDefaultModelConfiguredError,
    findMatchingModel,
    knownVibeModel,
    resolveVibeAccountLabel,
    isUnavailableVibeModel,
    getAgentTypeFromModel,
    getDefaultModel,
    getModelShortName,
    getPreferredModelForAgent,
    resolveModelAlias,
    type LlmLabelResolution,
} from './modelAliases.js';

/**
 * Resolves a custom label to an agent and specific model.
 * Custom labels are now configured per-model, so this finds the exact agent+model combination.
 *
 * @param label - The full label from GitHub (e.g., "my-opus-bot", "custom-helper")
 * @returns The matching agent's alias and specific model, or null if no match
 */
async function resolveCustomLabel(label: string): Promise<LlmLabelResolution | null> {
    const registry = AgentRegistry.getInstance();
    await registry.ensureInitialized();

    const agents = registry.getAllAgents();
    const lowerLabel = label.toLowerCase();

    for (const agent of agents) {
        // Check modelCustomLabels for this agent
        if (agent.config.modelCustomLabels) {
            for (const [modelId, customLabel] of Object.entries(agent.config.modelCustomLabels)) {
                if (customLabel && customLabel.toLowerCase() === lowerLabel) {
                    return {
                        agentAlias: agent.config.alias,
                        model: resolveModelAlias(modelId)
                    };
                }
            }
        }
    }

    return null;
}

/**
 * Gets all custom labels configured across all models in all agents.
 *
 * @returns Array of custom labels
 */
async function getAllCustomLabels(): Promise<string[]> {
    const registry = AgentRegistry.getInstance();
    await registry.ensureInitialized();

    const agents = registry.getAllAgents();
    const customLabels: string[] = [];

    for (const agent of agents) {
        if (agent.config.enabled && agent.config.modelCustomLabels) {
            for (const customLabel of Object.values(agent.config.modelCustomLabels)) {
                if (customLabel) {
                    customLabels.push(customLabel);
                }
            }
        }
    }

    return customLabels;
}

/**
 * Resolves a full github label (e.g., "llm-gemini-g3-flash-preview") to an agent alias and model
 * by matching against modelDefinitions' githubLabel field.
 */
function findAgentByType(agentType: AgentType, agents: { config: AgentConfig }[]): { config: AgentConfig } | null {
    return agents.find(a => a.config.type === agentType && a.config.enabled) || agents.find(a => a.config.type === agentType) || null;
}

function resolveByGithubLabel(fullLabel: string, agents: { config: AgentConfig }[]): LlmLabelResolution | null {
    const compatibility = ANTIGRAVITY_COMPATIBILITY_ALIASES[fullLabel.replace(/^llm-/, '')];
    if (compatibility) {
        const agent = findAgentByType('antigravity', agents);
        return { agentAlias: agent?.config.alias || 'antigravity', model: compatibility };
    }
    const openCodeRoute = OPENCODE_RETIRED_MODEL_ALIASES[fullLabel.replace(/^llm-/, '')];
    if (openCodeRoute) {
        const agent = findAgentByType('opencode', agents);
        return { agentAlias: agent?.config.alias || 'opencode', model: openCodeRoute };
    }
    const piRoute = PI_RETIRED_MODEL_ALIASES[fullLabel.replace(/^llm-/, '')];
    if (piRoute) {
        const agent = findAgentByType('pi', agents);
        return { agentAlias: agent?.config.alias || 'pi', model: piRoute };
    }
    const retainedClaude = claudeRetainedModelForLabel(fullLabel);
    if (retainedClaude) {
        const agent = findAgentByType('claude', agents);
        return { agentAlias: agent?.config.alias || 'claude', model: currentClaudeModel(retainedClaude) };
    }
    for (const modelInfo of catalogModelList()) {
        if (modelInfo.githubLabel.toLowerCase() === fullLabel) {
            const agentType = getAgentTypeFromModel(modelInfo.id);
            const agent = findAgentByType(agentType, agents);
            return { agentAlias: agent?.config.alias || agentType, model: modelInfo.id };
        }
    }
    return null;
}

function resolveBySupportedModelId(label: string, agents: { config: AgentConfig }[]): LlmLabelResolution | null {
    function findSupportedModel(modelId: string, candidates: { config: AgentConfig }[]): LlmLabelResolution | null {
        const lowerId = modelId.toLowerCase();
        let disabledMatch: LlmLabelResolution | null = null;

        for (const { config } of candidates) {
            const model = config.supportedModels.find(m => m.toLowerCase() === lowerId);
            if (model) {
                const match = { agentAlias: config.alias, model };
                if (config.enabled) return match;
                disabledMatch ??= match;
            }
        }
        return disabledMatch;
    }

    return findSupportedModel(label, agents)
        ?? findSupportedModel(toProprOpenCodeModelId(label), agents.filter(agent => agent.config.type === 'opencode'));
}

function resolveByAgentTypePrefix(label: string, agents: { config: AgentConfig }[], requireModelMatch = false): LlmLabelResolution | null {
    const lowerLabel = label.toLowerCase();
    // Dot is resolved before this legacy prefix fallback so it cannot
    // displace an exact alias or select an unavailable account.
    const agentTypes: AgentType[] = ['claude', 'codex', 'antigravity', 'opencode', 'vibe', 'pi', 'grok'];

    for (const agentType of agentTypes) {
        if (!lowerLabel.startsWith(`${agentType}-`)) {
            continue;
        }

        const modelPart = label.substring(agentType.length + 1);
        const agent = findAgentByType(agentType, agents);
        const matchedModel = agent ? findMatchingModel(modelPart, agent.config, requireModelMatch) : null;
        const resolvedModel = matchedModel || resolveModelAlias(`${agentType}-${modelPart}`);

        if (getAgentTypeFromModel(resolvedModel) === agentType) {
            return { agentAlias: agent?.config.alias || agentType, model: resolvedModel };
        }
    }

    return null;
}

function resolveExplicitAgentModelLabel(
    label: string,
    agents: { config: AgentConfig }[],
    requireSelectedVibeModel: boolean,
): LlmLabelResolution | null {
    // Try ~ separator first (dynamic labels), then : (settings UI values)
    let sepIdx = label.indexOf('~');
    if (sepIdx <= 0 || sepIdx >= label.length - 1) sepIdx = label.indexOf(':');
    if (sepIdx <= 0 || sepIdx >= label.length - 1) return null;

    const explicitAlias = label.substring(0, sepIdx);
    const explicitModel = label.substring(sepIdx + 1);

    // Exact alias match first, then unambiguous prefix match for truncated aliases in dynamic labels
    let agent = agents.find(a => a.config.alias.toLowerCase() === explicitAlias.toLowerCase());
    if (!agent && explicitAlias.length >= 3) {
        const candidates = agents.filter(a =>
            a.config.alias.toLowerCase().startsWith(explicitAlias.toLowerCase())
        );
        if (candidates.length === 1) {
            agent = candidates[0];
        }
    }
    if (requireSelectedVibeModel && agent?.config.type === 'vibe') {
        const requested = knownVibeModel(explicitModel);
        if (requested) return { agentAlias: agent.config.alias, model: requested };
    }
    return agent ? resolveExplicitModelOnAgent(agent, explicitModel) : null;
}

function resolveExplicitModelOnAgent(agent: { config: AgentConfig }, explicitModel: string): LlmLabelResolution | null {
    if (!explicitModel) return null;
    const resolvedModel = resolveModelAlias(explicitModel);
    const candidateModels = agent.config.type === 'opencode'
        ? [resolvedModel, toProprOpenCodeModelId(resolvedModel), currentOpenCodeModel(toProprOpenCodeModelId(resolvedModel))]
        : agent.config.type === 'pi' ? [resolvedModel, currentPiModel(resolvedModel)] : [resolvedModel];
    const supportedModel = agent.config.supportedModels.find(m =>
        candidateModels.some(candidate => m.toLowerCase() === candidate.toLowerCase())
    );
    if (agent.config.type === 'antigravity' && antigravitySupportedModel(agent.config, resolvedModel)) {
        return { agentAlias: agent.config.alias, model: resolvedModel };
    }
    if (supportedModel) {
        return { agentAlias: agent.config.alias, model: supportedModel };
    }

    const hashMatch = resolveByHashedModelLabel(explicitModel, agent.config);
    if (hashMatch) {
        return { agentAlias: agent.config.alias, model: hashMatch };
    }

    return null;
}

function resolveByHashedModelLabel(hashedLabel: string, config: AgentConfig): string | null {
    const dashIdx = hashedLabel.lastIndexOf('-');
    if (dashIdx <= 0) return null;
    const labelHash = hashedLabel.substring(dashIdx + 1).toLowerCase();
    const visiblePrefix = hashedLabel.substring(0, dashIdx).toLowerCase();
    for (const model of config.supportedModels) {
        if (shortHash(model) !== labelHash) continue;
        // Verify visible model prefix matches to reduce collision risk
        if (visiblePrefix) {
            const normalizedModel = model.replace(/[^a-zA-Z0-9_.-]/g, '-').toLowerCase();
            if (!normalizedModel.startsWith(visiblePrefix)) continue;
        }
        return model;
    }
    return null;
}

function resolveAgentAliasLabel(lowerLabel: string, agents: { config: AgentConfig }[]): LlmLabelResolution | null {
    for (const agent of agents) {
        if (agent.config.alias.toLowerCase() === lowerLabel) {
            return {
                agentAlias: agent.config.alias,
                model: agent.config.defaultModel || getPreferredModelForAgent(agent.config) || agent.config.supportedModels[0]
            };
        }
    }

    return null;
}

function resolveAgentPrefixedLabel(
    label: string,
    lowerLabel: string,
    agents: { config: AgentConfig }[],
    requireModelMatch = false,
): LlmLabelResolution | null {
    // A longer configured alias owns its suffix (e.g. "work-pro" before "work").
    const candidates = requireModelMatch ? [...agents].sort((a, b) => b.config.alias.length - a.config.alias.length) : agents;
    for (const agent of candidates) {
        const aliasLower = agent.config.alias.toLowerCase();
        if (lowerLabel.startsWith(aliasLower + '-')) {
            const modelPart = label.substring(aliasLower.length + 1); // e.g., "pro" from "gemini-pro"
            const matchedModel = findMatchingModel(modelPart, agent.config, requireModelMatch);
            // Keep an unmatched label unresolved for the caller's supported-model check;
            // do not try a different account or its default model.
            if (requireModelMatch && !matchedModel) return { agentAlias: agent.config.alias, model: label };
            if (!matchedModel && agent.config.type === 'opencode') {
                continue;
            }
            return {
                agentAlias: agent.config.alias,
                model: matchedModel || agent.config.defaultModel || getPreferredModelForAgent(agent.config) || agent.config.supportedModels[0]
            };
        }
    }

    return null;
}

function resolveStaticModelAliasLabel(lowerLabel: string, agents: { config: AgentConfig }[]): LlmLabelResolution | null {
    const model = MODEL_ALIASES[lowerLabel];
    if (!model) return null;

    const agentType = getAgentTypeFromModel(model);
    const agent = findAgentByType(agentType, agents);
    return { agentAlias: agent?.config.alias || agentType, model };
}

function resolveKnownModelAliasLabel(label: string, agents: { config: AgentConfig }[]): LlmLabelResolution | null {
    const resolvedModel = resolveModelAlias(label);
    if (resolvedModel === label) return null;

    const agentType = getAgentTypeFromModel(resolvedModel);
    const agent = findAgentByType(agentType, agents);
    return { agentAlias: agent?.config.alias || agentType, model: resolvedModel };
}

export class UnknownAgentAliasError extends Error {
    constructor(readonly alias: string) {
        super(`No agent with alias \`${alias.replaceAll('`', '')}\` is configured; add one in Settings → Agents (or \`create_agent_configuration\`).`);
        this.name = 'UnknownAgentAliasError';
    }
}

function resolveAccountGroupSelector(label: string, registry: AgentRegistry): LlmLabelResolution | undefined {
    // Never let a stored automatic-account selector fall through to the generic default
    // account after rotation is disabled or its exact chosen model is removed.
    const groupPin = new RegExp(`^(accounts-(?:${GROUPABLE_ACCOUNT_PROVIDERS.join('|')}))(?:(:|~|-)(.*))?$`, 'i').exec(label);
    // A longer, pre-existing physical alias can own a hyphenated label of its own.
    const physicalPrefix = groupPin?.[2] === '-' && registry.getAllAgents().some(({ config }) =>
        config.alias.length > groupPin[1].length && (label === config.alias || label.startsWith(config.alias + '-')));
    if (!groupPin || physicalPrefix) return;
    const account = registry.getAgentByAlias(groupPin[1].toLowerCase());
    if (!account?.config.enabled) throw new UnknownAgentAliasError(groupPin[1]);
    const exact = groupPin[2] === '~' || groupPin[2] === ':' ? account.config.supportedModels.find(model =>
        model === groupPin[3] || (groupPin[2] === '~' && buildDynamicLlmLabel(account.config.alias, model).slice(4) === label)) : undefined;
    const match = exact ? { agentAlias: account.config.alias, model: exact }
        : groupPin[2] === '-' ? resolveAgentPrefixedLabel(label, label.toLowerCase(), [account], true)
        : !groupPin[2] ? { agentAlias: account.config.alias, model: account.config.defaultModel ?? '' }
        : account.config.id !== `provider-accounts/${groupPin[1].toLowerCase().slice('accounts-'.length)}` ? resolveExplicitModelOnAgent(account, groupPin[3]) : null;
    if (!match || !account.config.supportedModels.includes(match.model)) throw new ReviewModelResolutionError([label]);
    return match;
}

/**
 * Resolves an LLM label (e.g., "gemini-pro", "claude-opus", "codex") to an agent alias and model.
 *
 * Dot routes must match an enabled Dot account with the model selected.
 * Strict account pins (alias:model) resolve only on the named account. Otherwise:
 * 1. Check if label is an exact configured model ID, including prefixed dynamic OpenCode IDs like "opencode-openai/gpt-5.5"
 * 2. Check explicit "agentAlias:modelId" format (used by settings UI for pr_review_model)
 * 3. Check if label matches a githubLabel from modelDefinitions (exact match for labels like "gemini-g3-flash-preview")
 * 4. Check if label matches an agent alias directly (e.g., "gemini" -> gemini agent with default model)
 * 5. Check if label starts with an agent alias (e.g., "gemini-pro" -> gemini agent, find matching model)
 * 6. Check static MODEL_ALIASES for backwards compatibility (e.g., "opus" -> claude agent)
 * 7. Fall back to default agent with the label as the model name
 *
 * @param label - The LLM label without the "llm-" prefix (e.g., "gemini-pro", "claude-opus", "opus")
 * @param options - Require configured agents for issue labels or exact model IDs/aliases for pinned roles.
 * @returns Object with agentAlias and model
 */
async function resolveLlmLabel(label: string, options: {
    requireConfiguredAgent?: boolean;
    requireModelMatch?: boolean;
    /** Explicit slash reviews must not dispatch a known Vibe model the account did not select. */
    requireSelectedVibeModel?: boolean;
} = {}): Promise<LlmLabelResolution> {
    const needsConfiguredAgent = options.requireConfiguredAgent
        && (await getConfigStrict<AgentConfig[]>('agents', [])).length === 0
        && (await loadRoutableAgents()).length === 0;
    const unknownAgent = () => new UnknownAgentAliasError(label.split(':', 1)[0]);
    // Stock Dot is projected after a worker connects; it need not have a
    // persisted agent row. Keep the existing guard before initializing the
    // environment's fallback agent for explicit, non-Dot issue labels.
    if (needsConfiguredAgent && !/^dot(?:$|[-:~])/i.test(label)) throw unknownAgent();
    const registry = AgentRegistry.getInstance();
    await registry.ensureInitialized();
    const group = resolveAccountGroupSelector(label, registry);
    if (group) return group;
    const dot = await resolveDotLabel(label, registry);
    if (dot === null) throw new ReviewModelResolutionError([label]);
    if (dot) return dot;
    if (needsConfiguredAgent) throw unknownAgent();

    // A strict alias:model pin names one account, even when OpenCode would
    // also recognize the entire label as a bare model route. A colon after
    // a provider path (provider/model:free) is part of the model ID instead.
    const pin = options.requireModelMatch && /^([^:/~]+):/.exec(label);
    if (pin) {
        const agentAlias = pin[1];
        const agent = registry.getAgentByAlias(agentAlias);
        const match = agent && resolveExplicitModelOnAgent(agent, label.slice(pin[0].length));
        // No match: keep the requested account and fail the caller's model check.
        return match ?? { agentAlias, model: '' };
    }

    const hashedVibe = await resolveHashedVibeLabel(label, registry, agents => resolveExplicitAgentModelLabel(label, agents, false));
    if (hashedVibe === null) throw new ReviewModelResolutionError([label]);
    if (hashedVibe) return hashedVibe;
    const resolved = resolveRegistryLabel(label, registry, options.requireModelMatch, options.requireSelectedVibeModel);
    if (options.requireSelectedVibeModel && isUnavailableVibeModel(resolved, registry)) {
        throw new ReviewModelResolutionError([label]);
    }
    return resolved;
}

function resolveRegistryLabel(
    label: string,
    registry: AgentRegistry,
    requireModelMatch = false,
    requireSelectedVibeModel = false,
): LlmLabelResolution {
    const agents = registry.getAllAgents().filter(agent => !('syntheticConfig' in agent && agent.syntheticConfig && typeof agent.syntheticConfig === 'object' && 'providerAccountType' in agent.syntheticConfig));
    const exactMatch = resolveBySupportedModelId(label, agents)
        ?? resolveExplicitAgentModelLabel(label, agents, requireSelectedVibeModel);
    if (exactMatch) return exactMatch;

    // Unresolved dynamic labels must not fall through to alias matching.
    if (!label.includes('~')) {
        const lowerLabel = label.toLowerCase();
        // Built-in GitHub labels take precedence over Vibe account labels.
        const match = resolveByGithubLabel(`llm-${lowerLabel}`, agents)
            ?? resolveVibeAccountLabel(lowerLabel, agents)
            ?? resolveByAgentTypePrefix(label, agents, requireModelMatch)
            ?? resolveAgentAliasLabel(lowerLabel, agents)
            ?? resolveAgentPrefixedLabel(label, lowerLabel, agents, requireModelMatch)
            ?? resolveStaticModelAliasLabel(lowerLabel, agents)
            ?? resolveKnownModelAliasLabel(label, agents);
        if (match) return match;
    }

    const defaultAgent = registry.getDefaultAgent();
    return { agentAlias: defaultAgent?.config.alias || 'default', model: label };
}

/**
 * A single concrete review assignment: agent/model pair with display label.
 */
export interface ReviewAssignment {
    /** Agent alias (e.g., "claude", "gemini", "codex") */
    agentAlias: string;
    /** Resolved model ID (e.g., "claude-opus-4-6", "gemini-3-pro-preview") */
    model: string;
    /** Display-friendly label for review comments (e.g., "Claude Opus 4.6", "Gemini Pro") */
    displayLabel: string;
}

/**
 * Error thrown when a requested review model cannot be resolved to an enabled agent/model pair.
 */
export class ReviewModelResolutionError extends Error {
    /** The token(s) that could not be resolved */
    unresolvedTokens: string[];

    constructor(unresolvedTokens: string[]) {
        const tokenList = unresolvedTokens.map(t => `"${t}"`).join(', ');
        super(`Unable to resolve review model(s): ${tokenList}. No matching enabled agent/model found.`);
        this.name = 'ReviewModelResolutionError';
        this.unresolvedTokens = unresolvedTokens;
    }
}

function getRoutedOpenCodeModelName(modelId: string): string | null {
    const lowerModel = modelId.toLowerCase();
    if (!lowerModel.startsWith('opencode:')) return null;

    const routedModel = lowerModel.substring('opencode:'.length);
    return routedModel.substring(routedModel.lastIndexOf('/') + 1);
}

function isOpenCodeModelId(modelId: string): boolean {
    const lowerModel = modelId.toLowerCase();
    return lowerModel.startsWith('opencode-') || lowerModel.startsWith('opencode/') || lowerModel.startsWith('opencode-go/') || lowerModel.startsWith('opencode:');
}

function getReviewDisplayLabel(modelId: string): string {
    const modelInfo = catalogModel(modelId);
    if (modelInfo) return modelInfo.name;

    const routedOpenCodeModelName = getRoutedOpenCodeModelName(modelId);
    if (!routedOpenCodeModelName) return getModelShortName(modelId);

    const routedModelInfo = catalogModelList().find(model => {
        const lowerModelId = model.id.toLowerCase();
        return isOpenCodeModelId(model.id) && lowerModelId.substring(lowerModelId.lastIndexOf('/') + 1) === routedOpenCodeModelName;
    });
    return routedModelInfo?.name || routedOpenCodeModelName;
}

/**
 * Resolves an array of `/review` model arguments into concrete, deduplicated review assignments.
 *
 * Each requested label is resolved via `resolveLlmLabel`. The results are deduplicated by
 * agent+model pair, and validated against the agent registry to ensure the resolved agent
 * is actually enabled with the resolved model in its supported list.
 *
 * @param requestedLabels - Normalized model labels (llm- prefix already stripped)
 * @returns Array of unique ReviewAssignment objects
 * @throws ReviewModelResolutionError if any label cannot be resolved to a valid enabled agent/model
 */
async function resolveReviewModels(requestedLabels: string[]): Promise<ReviewAssignment[]> {
    if (!requestedLabels || requestedLabels.length === 0) {
        // Default to the default model when /review is called with no arguments
        const defaultModel = getDefaultModel();
        if (!defaultModel) {
            throw new NoDefaultModelConfiguredError();
        }
        const registry = AgentRegistry.getInstance();
        await registry.ensureInitialized();
        const defaultAgent = registry.getDefaultAgent();
        if (!defaultAgent) {
            throw new NoDefaultModelConfiguredError();
        }
        return [{ agentAlias: defaultAgent.config.alias, model: defaultModel, displayLabel: getReviewDisplayLabel(defaultModel) }];
    }

    const registry = AgentRegistry.getInstance();
    await registry.ensureInitialized();

    const seen = new Map<string, ReviewAssignment>(); // key: "agentAlias:model"
    const unresolvedTokens: string[] = [];

    for (const label of requestedLabels) {
        const resolution = await resolveLlmLabel(label);

        // Validate that the resolved agent exists and is enabled
        const agent = registry.getAgentByAlias(resolution.agentAlias);
        if (!agent || !agent.config.enabled) {
            unresolvedTokens.push(label);
            continue;
        }

        // Check that the resolved model is in the agent's supported models
        // (resolveLlmLabel step 5 fallback can produce arbitrary model strings)
        const modelSupported = antigravitySupportedModel(agent.config, resolution.model);
        if (!modelSupported) {
            unresolvedTokens.push(label);
            continue;
        }

        const dedupeKey = `${resolution.agentAlias}:${resolution.model}`.toLowerCase();
        if (!seen.has(dedupeKey)) {
            seen.set(dedupeKey, { agentAlias: resolution.agentAlias, model: resolution.model, displayLabel: getReviewDisplayLabel(resolution.model) });
        }
    }

    if (unresolvedTokens.length > 0) {
        throw new ReviewModelResolutionError(unresolvedTokens);
    }

    return Array.from(seen.values());
}

export {
    getAllCustomLabels,
    resolveCustomLabel,
    resolveLlmLabel,
    resolveReviewModels,
};
