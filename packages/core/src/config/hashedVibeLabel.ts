import { buildAgentModelLlmLabel, buildDynamicLlmLabel, currentVibeModel, shortHash } from '@propr/shared';
import type { AgentRegistry } from '../agents/AgentRegistry.js';
import type { AgentConfig } from '../agents/types.js';
import { toProprOpenCodeModelId } from '../agents/impl/openCodeModelIds.js';
import type { LlmLabelResolution } from './modelAliases.js';
import { catalogModel, catalogModels } from './modelCatalogView.js';

const vibeHashLabelModels = () => [
    ...catalogModels('vibe'),
    { id: 'zai-glm-5-2', githubLabel: 'llm-vibe-glm52' },
].map(model => ({ ...model, hash: shortHash(model.id) }));

/** undefined: not a Vibe catalog hash; null: hashed label cannot be resolved safely. */
export async function resolveHashedVibeLabel(
    label: string,
    registry: AgentRegistry,
    resolveForeignLabel: (agents: { config: AgentConfig }[]) => LlmLabelResolution | null,
): Promise<LlmLabelResolution | null | undefined> {
    if (!label.includes('~')) return undefined;
    const hash = label.slice(label.lastIndexOf('-') + 1).toLowerCase();
    const catalog = vibeHashLabelModels().filter(model => model.hash === hash);
    if (!catalog.length) return undefined;

    // A truncated alias may itself be another account. Only accounts whose
    // generated label matches the full token can own this hash.
    const token = `llm-${label.toLowerCase()}`;
    const matches = (configs: AgentConfig[]) => configs.flatMap(config => {
        if (config.type === 'vibe') {
            return catalog
                .filter(model => buildAgentModelLlmLabel(config.type, config.alias, model).toLowerCase() === token)
                .map(model => ({ config, model: currentVibeModel(model.id) }));
        }
        // Custom models on other providers can generate exactly the same token.
        return config.supportedModels.filter(model => {
            const info = catalogModel(model);
            const modelLabel = info
                ? buildAgentModelLlmLabel(config.type, config.alias, info)
                : buildDynamicLlmLabel(config.alias, config.type === 'opencode' ? toProprOpenCodeModelId(model) : model);
            return modelLabel.toLowerCase() === token;
        }).map(model => ({ config, model }));
    });
    const agents = registry.getAllAgents();
    const live = matches(agents.map(agent => agent.config));
    // The live registry omits disabled accounts, which still count for ambiguity.
    const owners = matches(await registry.getAllConfigs());
    if (!owners.length && !live.length) {
        // A model hash isn't provider-specific. Preserve valid non-Vibe routes,
        // but never send an unresolved token to a shortened Vibe account or the default.
        return resolveForeignLabel(agents.filter(a => a.config.enabled && a.config.type !== 'vibe'));
    }
    if (owners.length !== 1 || live.length !== 1) return null;
    const [{ config, model }] = live;
    const [owner] = owners;
    if (owner.model !== model || owner.config.id !== config.id || owner.config.alias !== config.alias
        || !owner.config.enabled || !config.enabled
        || !owner.config.supportedModels.includes(model) || !config.supportedModels.includes(model)) {
        return null;
    }
    return { agentAlias: config.alias, model };
}
