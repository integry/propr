import { catalogModelList } from './modelCatalogView.js';
import { DOT_MODEL_ID, MODEL_INFO_MAP, buildAgentModelLlmLabel } from '@propr/shared';
import type { AgentConfig } from '../agents/types.js';
import type { LlmLabelResolution } from './modelAliases.js';

const modelInfo = MODEL_INFO_MAP[DOT_MODEL_ID];

/** Resolve against either a registry or a caller's strict configuration snapshot. */
type DotLabelRegistry = {
    getAllAgents(): Array<{ config: AgentConfig }>;
    getAllConfigs(): Promise<AgentConfig[]>;
};

function aliasOwner(configs: AgentConfig[], lower: string, pin: RegExpExecArray | null): AgentConfig | undefined {
    return configs.filter(({ alias }) => {
        alias = alias.toLowerCase();
        if (pin) return alias === pin[1];
        return lower === alias || lower.startsWith(alias + '-');
    }).sort((a, b) => b.alias.length - a.alias.length)[0];
}

function generatedLabel(config: AgentConfig): string {
    return buildAgentModelLlmLabel('dot', config.alias, modelInfo).toLowerCase();
}

function selectedModel(config?: AgentConfig): LlmLabelResolution | null {
    if (!config?.enabled || config.type !== 'dot' || !config.supportedModels.includes(DOT_MODEL_ID)) return null;
    return { agentAlias: config.alias, model: DOT_MODEL_ID };
}

async function persistedDotOwner(
    registry: DotLabelRegistry, lower: string, pin: RegExpExecArray | null, owner?: AgentConfig,
): Promise<boolean> {
    // The live registry omits disabled and unavailable accounts. Check for an
    // exact persisted alias before a shorter live alias can claim its suffix.
    const githubLabel = `llm-${lower}`;
    if (owner?.alias.toLowerCase() === lower) return false;
    if (!pin && !/^[a-z0-9-]+$/.test(lower)) return false;
    const stored = await registry.getAllConfigs();
    const storedOwner = aliasOwner(stored, lower, pin);
    if (storedOwner?.type === 'dot' && (pin || storedOwner.alias.toLowerCase() === lower
        || lower.endsWith(`-${modelInfo.shortAlias}`))) return true;
    return stored.some(config => config.type === 'dot' && generatedLabel(config) === githubLabel);
}

async function ambiguousGeneratedPin(registry: DotLabelRegistry, githubLabel: string, match: AgentConfig): Promise<boolean> {
    // A long generated pin can truncate two aliases to the same prefix.
    // Count disabled accounts as owners, not only currently selectable ones.
    return (await registry.getAllConfigs()).some(config => config.type === 'dot' && generatedLabel(config) === githubLabel
        && (config.alias !== match.alias || config.id !== match.id || !selectedModel(config)));
}

async function resolveGeneratedPin(
    registry: DotLabelRegistry, githubLabel: string, pin: RegExpExecArray | null, eligible: AgentConfig[],
): Promise<LlmLabelResolution | null | undefined> {
    const generated = eligible.filter(config => generatedLabel(config) === githubLabel);
    if (generated.length > 1) return null;
    if (!generated.length) return undefined;
    if (pin?.[3] !== DOT_MODEL_ID && await ambiguousGeneratedPin(registry, githubLabel, generated[0])) return null;
    return selectedModel(generated[0]);
}

function isUnresolvedDotNamespace(lower: string, pin: RegExpExecArray | null, owner?: AgentConfig): boolean {
    if (pin) return (pin[1] === 'dot' && !owner) || pin[3].startsWith('dot-');
    return lower.startsWith('dot-') && (!owner || owner.alias.toLowerCase() === 'dot');
}

function resolveDotAccountLabel(owner: AgentConfig, lower: string, pin: RegExpExecArray | null) {
    if (!pin && lower === owner.alias.toLowerCase()) return selectedModel(owner);
    const requested = pin ? pin[3] : lower.slice(owner.alias.length + 1);
    return requested === DOT_MODEL_ID || requested === modelInfo.shortAlias ? selectedModel(owner) : null;
}

/**
 * undefined: not a Dot label; null: explicit Dot label without an eligible route.
 * Canonical labels may select another Dot account with the requested model;
 * an alias-specific label may not fall back to another account or provider.
 */
export async function resolveDotLabel(label: string, registry: DotLabelRegistry): Promise<LlmLabelResolution | null | undefined> {
    const lower = label.toLowerCase();
    const githubLabel = `llm-${lower}`;
    const pin = /^([^:/~]+)([:~])(.*)$/.exec(lower);
    const configs = registry.getAllAgents().map(agent => agent.config);
    const eligible = configs.filter(config => selectedModel(config) !== null);
    const canonical = () => selectedModel(eligible.find(config => config.alias.toLowerCase() === 'dot') ?? eligible[0]);
    if (lower === DOT_MODEL_ID || githubLabel === modelInfo.githubLabel) return canonical();
    // Preserve the usual meaning of other agents' exact model IDs and
    // catalog labels, even if a Dot account was given a conflicting alias.
    if (catalogModelList().some(model => model.id.toLowerCase() === lower || model.githubLabel.toLowerCase() === githubLabel)) return undefined;

    const exact = configs.filter(config => config.alias.toLowerCase() === (pin ? pin[1] : lower));
    if (exact.length > 1 && exact.some(config => config.type === 'dot')) return null;
    if (!pin && exact.length) return exact[0].type === 'dot' ? selectedModel(exact[0]) : undefined;

    const generated = await resolveGeneratedPin(registry, githubLabel, pin, eligible);
    if (generated !== undefined) return generated;

    const owner = aliasOwner(configs, lower, pin);
    if (owner?.type === 'dot') {
        const match = resolveDotAccountLabel(owner, lower, pin);
        // Keep old alias-astra labels usable if unambiguous. A dormant exact
        // account still owns its bare label and cannot be displaced by a prefix.
        if (match && !pin && (await registry.getAllConfigs()).some(config => config.alias.toLowerCase() === lower)) return null;
        return match;
    }
    if (lower === 'dot' && !owner) return canonical();
    if (isUnresolvedDotNamespace(lower, pin, owner) || await persistedDotOwner(registry, lower, pin, owner)) return null;
    return undefined;
}
