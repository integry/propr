import { DOT_MODEL_ID, MODEL_INFO_MAP } from '@propr/shared';
import type { Agent } from '../agents/types.js';
import { hasValidTriggerLabel } from './configManager.js';
import { resolveDotLabel } from './dotModelLabelResolution.js';

export interface ManualDotMergeRoute {
    label: string;
    agentAlias: string;
    agentId: string;
    model: string;
}

export type ManualDotMergeSelection = { route: ManualDotMergeRoute; agent: Agent };

export class ManualDotMergeRouteError extends Error {
    constructor() {
        super('This pull request does not have one available Dot model for /merge. Check its model label and Dot agent settings, then request /merge again.');
        this.name = 'ManualDotMergeRouteError';
    }
}

/** Opt in only through a PR model label, not a title, command argument, or instance default. */
export async function resolveManualDotMergeRoute(labels: readonly string[]): Promise<ManualDotMergeSelection | undefined> {
    let pattern: RegExp;
    try {
        pattern = new RegExp(process.env.MODEL_LABEL_PATTERN || '^llm-(.+)$');
    } catch {
        pattern = /^llm-(.+)$/;
    }
    const tokens = [...new Set(labels)].flatMap(label => {
        const match = pattern.exec(label);
        return match?.[1] ? [{ label, token: match[1] }] : [];
    });
    if (tokens.length === 0) return undefined;

    const { AgentRegistry } = await import('../agents/AgentRegistry.js');
    const registry = AgentRegistry.getInstance();
    await registry.ensureInitialized();

    const resolved = await Promise.all(tokens.map(({ token }) => resolveDotLabel(token, registry)));
    if (resolved.every(selection => selection === undefined)) return undefined;
    // Do not guess among multiple model labels, even if one still looks usable.
    // null specifically means an explicit Dot route that must not use the default.
    const selection = resolved[0];
    if (tokens.length !== 1 || !selection) throw new ManualDotMergeRouteError();
    const agent = registry.getAgentByAlias(selection.agentAlias);
    if (!agent?.config.enabled || agent.config.type !== 'dot' || !agent.config.supportedModels.includes(selection.model)) {
        throw new ManualDotMergeRouteError();
    }
    const enabled = (await registry.getAllConfigs()).filter(config => config.type === 'dot' && config.enabled
        && config.supportedModels.includes(selection.model));
    const matching = enabled.filter(config => config.alias.toLowerCase() === selection.agentAlias.toLowerCase());
    if (matching.length !== 1 || matching[0].id !== agent.config.id) throw new ManualDotMergeRouteError();

    const token = tokens[0].token.toLowerCase();
    const generic = token === 'dot' || token === DOT_MODEL_ID || `llm-${token}` === MODEL_INFO_MAP[DOT_MODEL_ID].githubLabel;
    // A canonical label can use the named primary account, or the only available Dot.
    // With multiple custom accounts its first match depends on registry iteration order.
    if (generic && enabled.length > 1 && selection.agentAlias.toLowerCase() !== 'dot') {
        throw new ManualDotMergeRouteError();
    }
    return {
        route: { label: tokens[0].label, agentAlias: selection.agentAlias, agentId: agent.config.id, model: selection.model },
        agent,
    };
}

/** Re-read the PR labels and compare the exact admission pin. A retry may not pick a new account. */
export async function revalidateManualDotMergeRoute(labels: readonly string[], pin: ManualDotMergeRoute): Promise<ManualDotMergeSelection> {
    if (!await hasValidTriggerLabel([...labels])) throw new ManualDotMergeRouteError();
    const resolved = await resolveManualDotMergeRoute(labels);
    if (!resolved || resolved.route.label !== pin.label || resolved.route.agentId !== pin.agentId
        || resolved.route.agentAlias !== pin.agentAlias || resolved.route.model !== pin.model) {
        throw new ManualDotMergeRouteError();
    }
    return resolved;
}
