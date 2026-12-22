import { catalogModelList } from './modelCatalogView.js';
import { DOT_MODEL_ID, MODEL_INFO_MAP } from '@propr/shared';
import type { Agent } from '../agents/types.js';
import { loadAgents, type AgentConfig } from './configManagerAgents.js';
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
    // Catalog IDs/labels for other providers outrank a conflicting Dot alias
    // in the shared resolver. Do not make those normal routes depend on Dot's DB read.
    if (tokens.every(({ token }) => {
        const lower = token.toLowerCase();
        return catalogModelList().some(model => model.id !== DOT_MODEL_ID
            && (model.id.toLowerCase() === lower || model.githubLabel.toLowerCase() === `llm-${lower}`));
    })) return undefined;

    const { AgentRegistry } = await import('../agents/AgentRegistry.js');
    const registry = AgentRegistry.getInstance();
    await registry.ensureInitialized();

    let persisted: AgentConfig[];
    try {
        persisted = await loadAgents({ fresh: true, requireDotRegistrationRead: true });
    } catch {
        throw new ManualDotMergeRouteError();
    }
    // Route and detect ambiguity from persisted state, never the worker's
    // 30-second read cache or its asynchronously refreshed account objects.
    const stored = { getAllAgents: () => persisted.map(config => ({ config })), getAllConfigs: async () => persisted };
    const resolved = await Promise.all(tokens.map(({ token }) => resolveDotLabel(token, stored)));
    if (resolved.every(selection => selection === undefined)) {
        // A removed custom alias can still look like a Dot account in this
        // process. Do not reinterpret it as a request for the local default.
        const live = { getAllAgents: () => registry.getAllAgents(), getAllConfigs: async () => persisted };
        if ((await Promise.all(tokens.map(({ token }) => resolveDotLabel(token, live)))).every(selection => selection === undefined)) return undefined;
        throw new ManualDotMergeRouteError();
    }
    // Do not guess among multiple model labels, even if one still looks usable.
    // null specifically means an explicit Dot route that must not use the default.
    const selection = resolved[0];
    if (tokens.length !== 1 || !selection) throw new ManualDotMergeRouteError();
    const agent = registry.getAgentByAlias(selection.agentAlias);
    if (!agent?.config.enabled || agent.config.type !== 'dot' || !agent.config.supportedModels.includes(selection.model)) {
        throw new ManualDotMergeRouteError();
    }
    const enabled = persisted.filter(config => config.type === 'dot' && config.enabled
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
