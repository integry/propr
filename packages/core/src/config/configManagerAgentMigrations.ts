import { ANTIGRAVITY_MODEL_LABELS, getAntigravityCompatibilityRoute } from '../agents/impl/antigravityModelIds.js';
/**
 * Forward migrations applied to saved agent configs on load.
 *
 * These grow with every CLI and model catalog update, so they live apart from
 * the agent config store itself.
 */
import {
    AGENT_DEFAULTS,
    claude56MinimumVersion, configuredClaudeCliVersion,
    meetsClaudeCliMinimum,
    OPENCODE_MODELS,
    OPENCODE_RETIRED_MODEL_ROUTES,
    currentPiModel,
    currentVibeModel
} from '@propr/shared';
import { catalogModel } from './modelCatalogView.js';
import logger from '../utils/logger.js';
import { AGENT_DEFAULT_VERSIONS } from '../agents/version/types.js';
import { toProprOpenCodeModelId } from '../agents/impl/openCodeModelIds.js';
import type { AgentConfig } from './configManagerAgents.js';

const DEFAULT_CLI_VERSIONS: Record<AgentConfig['type'], string> = {
    claude: AGENT_DEFAULT_VERSIONS.claude,
    codex: AGENT_DEFAULT_VERSIONS.codex,
    antigravity: AGENT_DEFAULT_VERSIONS.antigravity,
    opencode: AGENT_DEFAULT_VERSIONS.opencode,
    vibe: AGENT_DEFAULT_VERSIONS.vibe,
    grok: AGENT_DEFAULT_VERSIONS.grok,
    pi: AGENT_DEFAULT_VERSIONS.pi,
    dot: ''
};

const CURRENT_DEFAULT_MODELS: Partial<Record<AgentConfig['type'], string[]>> = {
    claude: AGENT_DEFAULTS.claude.defaultModels,
    codex: AGENT_DEFAULTS.codex.defaultModels,
    antigravity: AGENT_DEFAULTS.antigravity.defaultModels,
    opencode: AGENT_DEFAULTS.opencode.defaultModels,
    grok: AGENT_DEFAULTS.grok.defaultModels,
    vibe: AGENT_DEFAULTS.vibe.defaultModels
    // Pi has none: its models are per provider, and the operator keeps only
    // those their credentials can reach.
};
const OPENCODE_CURRENT_MODELS = OPENCODE_MODELS.map(model => model.id);
const RETIRED_OPENCODE_DEFAULT_MODELS = new Set(Object.keys(OPENCODE_RETIRED_MODEL_ROUTES));
const RETIRED_VIBE_MODELS = new Set(['devstral-small', 'devstral-small-latest', 'devstral-2', 'devstral-2512']);
const MANAGED_AGENT_IMAGE_PREFIX = 'propr/agent:';

function migrateCliVersion(agent: AgentConfig): boolean {
    if (agent.cliVersionType) {
        return false;
    }

    agent.cliVersionType = 'default';
    agent.cliVersionResolved = DEFAULT_CLI_VERSIONS[agent.type];
    logger.info({ agentAlias: agent.alias, type: agent.type }, 'Migrated agent to default CLI version');
    return true;
}

function eligibleCatalogModels(agent: AgentConfig): string[] | undefined {
    const catalog = CURRENT_DEFAULT_MODELS[agent.type];
    if (agent.type !== 'claude' || !catalog || agent.cliVersionType === 'default') return catalog;
    const version = configuredClaudeCliVersion(agent);
    // Keep an old or unresolved custom pin's prior catalog/default. Do not mark the new
    // models as offered: upgrading the pin can then offer them through the normal migration.
    const eligible = catalog.filter(model => {
        const minimum = claude56MinimumVersion(model);
        return !minimum || meetsClaudeCliMinimum(version, minimum) === true;
    });
    if (eligible.length === catalog.length) return catalog;
    return ['claude-opus-5-5', ...eligible.filter(id => id !== 'claude-opus-5-5')];
}

function applyDefaultAgentFields(agent: AgentConfig, catalog?: string[]): boolean {
    const defaults = AGENT_DEFAULTS[agent.type];
    let migrated = false;

    if (!defaults) {
        return false;
    }

    if (!agent.configPath) {
        agent.configPath = defaults.configPath;
        migrated = true;
        logger.info({ agentAlias: agent.alias, configPath: agent.configPath }, 'Added missing agent config path');
    }

    if (!agent.dockerImage || (agent.dockerImage !== defaults.dockerImage && !agent.dockerImage.startsWith(MANAGED_AGENT_IMAGE_PREFIX))) {
        agent.dockerImage = defaults.dockerImage;
        migrated = true;
        logger.info({ agentAlias: agent.alias, dockerImage: agent.dockerImage }, 'Normalized agent Docker image');
    }

    // Pi accounts start with no models and choose them after saving credentials.
    if (!agent.supportedModels || (agent.type === 'opencode' && agent.supportedModels.length === 0)) {
        agent.supportedModels = agent.type === 'pi' ? [] : [...(catalog ?? defaults.defaultModels)];
        migrated = true;
        logger.info({ agentAlias: agent.alias, supportedModels: agent.supportedModels }, 'Added default agent models');
    }

    if (!agent.defaultModel && agent.supportedModels.length > 0) {
        agent.defaultModel = agent.supportedModels[0];
        migrated = true;
        logger.info({ agentAlias: agent.alias, defaultModel: agent.defaultModel }, 'Added default agent model');
    }

    return migrated;
}

function offerNewCatalogModels(agent: AgentConfig, catalog: string[]): boolean {
    // Older configs don't record why a model is missing. Treat their saved selection
    // as intentional; only a subsequent catalog change may expand it.
    const offered = Array.isArray(agent.offeredCatalogModels) ? agent.offeredCatalogModels : undefined;
    const unseen = catalog.filter(model => !offered?.includes(model));
    if (offered && unseen.length === 0) return false;
    // Keep retired IDs in the history: a rollback/re-upgrade must not re-offer them.
    agent.offeredCatalogModels = [...(offered ?? []), ...unseen];
    if (offered && agent.supportedModels.length) {
        const additions = unseen.filter(model => !agent.supportedModels.includes(model));
        agent.supportedModels = [...additions, ...agent.supportedModels];
    }
    return true;
}

function updateCodexDefaults(agent: AgentConfig): boolean {
    let migrated = false;

    if (agent.type !== 'codex') {
        return false;
    }

    if (agent.supportedModels.includes(AGENT_DEFAULTS.codex.defaultModels[0])
        && (!agent.defaultModel || ['gpt-5.6-sol', 'gpt-5.5', 'gpt-5.4'].includes(agent.defaultModel))) {
        agent.defaultModel = AGENT_DEFAULTS.codex.defaultModels[0];
        migrated = true;
        logger.info({ agentAlias: agent.alias, defaultModel: agent.defaultModel }, 'Updated Codex default model');
    }

    return migrated;
}

/** Earlier default Claude models (canonical "opus" targets) that migrate to the current default. */
const PREVIOUS_CLAUDE_DEFAULT_MODELS: ReadonlySet<string> = new Set(['claude-opus-5', 'claude-opus-5-5']);

/**
 * Moves Claude agents still pinned to a previous canonical "opus" model onto
 * the current default Claude model. Deliberate picks in other tiers (Fable,
 * Sonnet, Haiku) are left untouched.
 */
function updateClaudeDefaults(agent: AgentConfig, firstOffer: boolean): boolean {
    if (!firstOffer) {
        return false;
    }

    if (agent.defaultModel && !PREVIOUS_CLAUDE_DEFAULT_MODELS.has(agent.defaultModel)) {
        return false;
    }

    const defaultModel = AGENT_DEFAULTS.claude.defaultModels[0];
    if (agent.defaultModel === defaultModel || !agent.supportedModels.includes(defaultModel)) {
        return false;
    }

    agent.defaultModel = defaultModel;
    logger.info({ agentAlias: agent.alias, defaultModel }, 'Updated Claude default model');
    return true;
}

function updateDefaultCliVersion(agent: AgentConfig): boolean {
    if (agent.cliVersionType !== 'default') return false;
    const defaultVersion = AGENT_DEFAULT_VERSIONS[agent.type];
    let migrated = false;
    if (agent.cliVersionResolved !== defaultVersion) {
        agent.cliVersionResolved = defaultVersion;
        migrated = true;
    }
    if (agent.cliVersion !== undefined) {
        delete agent.cliVersion;
        migrated = true;
    }
    if (migrated) {
        logger.info({ agentAlias: agent.alias, type: agent.type, cliVersion: defaultVersion }, 'Updated default agent CLI version');
    }
    return migrated;
}

function migrateAntigravityModels(agent: AgentConfig): boolean {
    let migrated = false;
    const models = new Set([...agent.supportedModels, ...(agent.defaultModel ? [agent.defaultModel] : []),
        ...Object.keys(agent.modelReasoningLevels ?? {})]);
    const ordered = [...models].sort((a, b) => Number(b === agent.defaultModel) - Number(a === agent.defaultModel));
    for (const oldModel of ordered) {
        const route = getAntigravityCompatibilityRoute(oldModel);
        if (!route) continue;
        if (route.model !== oldModel) {
            logger.info({ agentAlias: agent.alias, requestedModel: oldModel, effectiveModel: route.model },
                'Migrated saved Antigravity model selection');
        }
        const effort = agent.modelReasoningLevels?.[oldModel] ?? route.effort;
        if (effort) {
            agent.modelReasoningLevels ??= {};
            agent.modelReasoningLevels[route.model] ??= effort;
        }
        if (agent.modelReasoningLevels) delete agent.modelReasoningLevels[oldModel];
        migrated = true;
    }
    // Keep custom-label keys: each old ID carries its own effort and is a durable route.
    agent.supportedModels = [...new Set(agent.supportedModels.map(id => getAntigravityCompatibilityRoute(id)?.model ?? id))];
    if (agent.defaultModel) agent.defaultModel = getAntigravityCompatibilityRoute(agent.defaultModel)?.model ?? agent.defaultModel;
    return migrated;
}

function updateAntigravityDefaults(agent: AgentConfig): boolean {
    if (agent.type !== 'antigravity') {
        return false;
    }

    let migrated = migrateAntigravityModels(agent);

    if (!agent.configPath || /(?:^|\/)\.antigravity\/?$/.test(agent.configPath)) {
        agent.configPath = agent.configPath
            ? agent.configPath.replace(/\.antigravity\/?$/, '.gemini')
            : '~/.gemini';
        migrated = true;
    }

    if (agent.cliVersionType === 'default' && agent.cliVersion !== undefined) {
        delete agent.cliVersion;
        migrated = true;
    } else if (agent.cliVersionType && agent.cliVersionType !== 'default' && agent.cliVersion !== 'latest') {
        agent.cliVersion = 'latest';
        migrated = true;
    }

    if (agent.cliVersionResolved !== AGENT_DEFAULT_VERSIONS.antigravity) {
        agent.cliVersionResolved = AGENT_DEFAULT_VERSIONS.antigravity;
        migrated = true;
    }

    if (migrated) {
        logger.info({ agentAlias: agent.alias, cliVersion: agent.cliVersionResolved }, 'Updated Antigravity CLI version to latest');
    }

    return migrated;
}

function normalizeOpenCodeModelIds(agent: AgentConfig): boolean {
    if (agent.type !== 'opencode' || !agent.supportedModels) {
        return false;
    }

    const normalizedModels = [...new Set(agent.supportedModels.map(toProprOpenCodeModelId))];
    const normalizedDefaultModel = agent.defaultModel ? toProprOpenCodeModelId(agent.defaultModel) : agent.defaultModel;
    const migrated = normalizedModels.length !== agent.supportedModels.length ||
        normalizedModels.some((model, index) => model !== agent.supportedModels[index]) ||
        normalizedDefaultModel !== agent.defaultModel;

    if (!migrated) {
        return false;
    }

    agent.supportedModels = normalizedModels;
    agent.defaultModel = normalizedDefaultModel;
    logger.info({ agentAlias: agent.alias, supportedModels: agent.supportedModels, defaultModel: agent.defaultModel }, 'Normalized OpenCode model IDs');
    return true;
}

function updateOpenCodeDefaultModels(agent: AgentConfig): boolean {
    if (agent.type !== 'opencode' || !agent.supportedModels) {
        return false;
    }

    const retiredModels = agent.supportedModels.filter(model => RETIRED_OPENCODE_DEFAULT_MODELS.has(model));
    const retainedModels = agent.supportedModels.filter(model => !RETIRED_OPENCODE_DEFAULT_MODELS.has(model));
    const missingModels = OPENCODE_CURRENT_MODELS.filter(model => !retainedModels.includes(model));
    const nextModels = [...missingModels, ...retainedModels];
    let migrated = retiredModels.length > 0 || missingModels.length > 0;

    if (migrated) {
        agent.supportedModels = nextModels;
    }

    if (!agent.defaultModel || RETIRED_OPENCODE_DEFAULT_MODELS.has(agent.defaultModel)) {
        // A retired default runs on the free model OpenCode now serves in its place.
        const successor = agent.defaultModel ? OPENCODE_RETIRED_MODEL_ROUTES[agent.defaultModel] : undefined;
        agent.defaultModel = successor && nextModels.includes(successor) ? successor : nextModels[0];
        migrated = true;
    }

    if (migrated) {
        logger.info(
            { agentAlias: agent.alias, addedModels: missingModels, removedModels: retiredModels, defaultModel: agent.defaultModel },
            'Updated built-in OpenCode models'
        );
    }

    return migrated;
}

// A Pi preset that a newer one replaces as the canonical label target. The old
// one still runs, so it stays selected; the new one is offered once next to it.
const PI_SUPERSEDED_MODELS: Record<string, string> = {
    'pi-openai-codex/gpt-6.2-astra': 'pi-openai-codex/gpt-6.3-astra',
};

/**
 * Offers a Pi agent that selected a superseded preset its successor, once.
 * The successor needs the same provider login, and the canonical label now
 * targets it. Removing it afterwards sticks.
 */
function offerPiSuccessorModels(agent: AgentConfig): boolean {
    if (agent.type !== 'pi' || !agent.supportedModels?.length) {
        return false;
    }
    const offered = Array.isArray(agent.offeredCatalogModels) ? agent.offeredCatalogModels : [];
    const added: string[] = [];
    for (const [predecessor, successor] of Object.entries(PI_SUPERSEDED_MODELS)) {
        const index = agent.supportedModels.findIndex(model => model.toLowerCase() === predecessor);
        if (index < 0 || offered.includes(successor)) continue;
        if (!agent.supportedModels.some(model => model.toLowerCase() === successor)) {
            agent.supportedModels = [...agent.supportedModels.slice(0, index), successor, ...agent.supportedModels.slice(index)];
        }
        added.push(successor);
    }
    if (added.length === 0) return false;
    agent.offeredCatalogModels = [...offered, ...added];
    logger.info({ agentAlias: agent.alias, offeredModels: added }, 'Offered successor Pi models');
    return true;
}

// Preserve per-model settings when replacing retired Pi and Vibe presets.
function replaceRetiredModels(agent: AgentConfig): boolean {
    if ((agent.type !== 'pi' && agent.type !== 'vibe') || !agent.supportedModels) {
        return false;
    }

    const successorFor = agent.type === 'pi' ? currentPiModel : currentVibeModel;
    const replaced = agent.supportedModels.filter(model => successorFor(model) !== model);
    const defaultSuccessor = agent.defaultModel ? successorFor(agent.defaultModel) : undefined;
    if (replaced.length === 0 && defaultSuccessor === agent.defaultModel) {
        return false;
    }

    agent.supportedModels = [...new Set(agent.supportedModels.map(successorFor))];
    if (agent.defaultModel) agent.defaultModel = defaultSuccessor;
    for (const key of ['modelCustomLabels', 'modelReasoningLevels'] as const) {
        const settings = agent[key] as Record<string, string> | undefined;
        if (!settings) continue;
        for (const model of Object.keys(settings)) {
            const successor = successorFor(model);
            // A setting the successor already has wins; the old key still routes.
            if (successor === model || Object.hasOwn(settings, successor)) continue;
            settings[successor] = settings[model];
            delete settings[model];
        }
    }
    logger.info({ agentAlias: agent.alias, agentType: agent.type, replacedModels: replaced, defaultModel: agent.defaultModel }, 'Replaced retired models');
    return true;
}

function removeDeprecatedModels(agent: AgentConfig, previouslyOfferedVibeSuccessor: boolean, preserveUnlisted: boolean): boolean {
    if (!agent.supportedModels) {
        return false;
    }

    // OpenCode and Pi route any provider/model the CLI knows, so a model
    // outside the curated catalog is not retired.
    if (agent.type === 'opencode' || agent.type === 'pi') {
        return false;
    }

    // Vibe supports local and custom provider aliases. Retire only the known
    // removed hosted defaults, preserving user-defined models and their defaults.
    const isRetired = (model: string) => agent.type === 'vibe'
        ? RETIRED_VIBE_MODELS.has(model)
        : !preserveUnlisted && !catalogModel(model) && !(agent.type === 'antigravity' && Object.hasOwn(ANTIGRAVITY_MODEL_LABELS, model));
    const validModels = agent.supportedModels.filter(m => !isRetired(m));
    const removedModels = agent.supportedModels.filter(isRetired);
    if (removedModels.length === 0) {
        return false;
    }

    agent.supportedModels = validModels;
    if (!agent.defaultModel || !validModels.includes(agent.defaultModel)) {
        const vibeSuccessor = AGENT_DEFAULTS.vibe.defaultModels[0];
        if (agent.type === 'vibe' && validModels.length === 0 && !previouslyOfferedVibeSuccessor) {
            validModels.push(vibeSuccessor);
        }
        agent.defaultModel = agent.type === 'vibe' && validModels.includes(vibeSuccessor) ? vibeSuccessor : validModels[0];
    }
    logger.info({ agentAlias: agent.alias, removedModels, defaultModel: agent.defaultModel }, 'Removed deprecated models from agent');
    return true;
}

function isFirstClaudeDefaultOffer(agent: AgentConfig, eligible?: string[]): boolean {
    // Without offer history, baseline the saved selection rather than guessing it was an old default.
    return agent.type === 'claude' && !!eligible?.includes(AGENT_DEFAULTS.claude.defaultModels[0])
        && Array.isArray(agent.offeredCatalogModels)
        && !agent.offeredCatalogModels.includes(AGENT_DEFAULTS.claude.defaultModels[0]);
}

function hasOfferedVibeSuccessor(agent: AgentConfig): boolean {
    return agent.type === 'vibe' &&
        Array.isArray(agent.offeredCatalogModels) &&
        agent.offeredCatalogModels.includes(AGENT_DEFAULTS.vibe.defaultModels[0]);
}

/**
 * Migrates agent configurations to include CLI version fields and new models.
 */
export function migrateAgentConfig(agent: AgentConfig, preserveUnlisted = false): boolean {
    return agent.type !== 'dot' && migrateLocalAgentConfig(agent, preserveUnlisted);
}

function migrateLocalAgentConfig(agent: AgentConfig, preserveUnlisted: boolean): boolean {
    let migrated = false;
    migrated = migrateCliVersion(agent) || migrated;
    const currentDefaultModels = eligibleCatalogModels(agent);
    migrated = applyDefaultAgentFields(agent, currentDefaultModels) || migrated;
    // Capture history before the catalog migrator records this release’s offers.
    const previouslyOfferedVibeSuccessor = hasOfferedVibeSuccessor(agent);
    const firstClaudeDefaultOffer = isFirstClaudeDefaultOffer(agent, currentDefaultModels);
    if (agent.type !== 'opencode' && currentDefaultModels) {
        migrated = offerNewCatalogModels(agent, currentDefaultModels) || migrated;
    }

    migrated = updateCodexDefaults(agent) || migrated;
    migrated = updateClaudeDefaults(agent, firstClaudeDefaultOffer) || migrated;
    migrated = updateDefaultCliVersion(agent) || migrated;
    migrated = updateAntigravityDefaults(agent) || migrated;
    migrated = normalizeOpenCodeModelIds(agent) || migrated;
    migrated = updateOpenCodeDefaultModels(agent) || migrated;
    migrated = replaceRetiredModels(agent) || migrated;
    migrated = offerPiSuccessorModels(agent) || migrated;
    migrated = removeDeprecatedModels(agent, previouslyOfferedVibeSuccessor, preserveUnlisted) || migrated;
    if (currentDefaultModels && agent.type !== 'opencode' && agent.defaultModel !== undefined &&
        !agent.supportedModels.includes(agent.defaultModel)) {
        agent.defaultModel = agent.supportedModels[0];
        migrated = true;
    }
    return migrated;
}
