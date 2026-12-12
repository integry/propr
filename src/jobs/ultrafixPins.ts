import { currentClaudeModel, currentOpenCodeModel, currentPiModel, getAntigravityCompatibilityRoute, getModelInfoWithAntigravityCompatibility, type UltrafixAgentPin, type UltrafixPins } from '@propr/shared';
import { AgentRegistry, getConfigStrict, resolveLlmLabel, toPiCliModel, toProprPiModelId } from '@propr/core';
import type { Agent } from '@propr/core';
import type { Logger } from 'pino';

export class UnavailableUltrafixPin extends Error { override name = 'UnavailableUltrafixPin'; }

function concreteModel(provider: string, model: string): string {
    if (provider === 'antigravity') return getAntigravityCompatibilityRoute(model)?.model ?? model;
    if (provider === 'claude') return currentClaudeModel(model);
    if (provider === 'opencode') return currentOpenCodeModel(model);
    if (provider === 'pi') return currentPiModel(model);
    return model;
}

function unavailable(reason: string): never { throw new UnavailableUltrafixPin(`Pinned agent unavailable: ${reason}`); }

/** Never resolve a saved pin through label aliases, registry defaults, or synthetic membership. */
export function requirePhysicalPin(pin: UltrafixAgentPin, registry: Pick<AgentRegistry, 'getAgentByAlias'>): Agent {
    const agent = registry.getAgentByAlias(pin.agentAlias);
    if (!agent || !agent.config.enabled || 'syntheticConfig' in agent || agent.config.id !== pin.agentId
        || agent.config.type !== pin.provider || concreteModel(pin.provider, pin.model) !== pin.model || !agent.config.supportedModels.includes(pin.model)) {
        return unavailable(`${pin.agentAlias}:${pin.model}`);
    }
    return agent;
}

export async function resolveLoopPins(reviewModel: string, fixModel: string | null, log: Logger): Promise<UltrafixPins> {
    const registry = AgentRegistry.getInstance();
    await registry.ensureInitialized();
    const pin = async (label: string | null): Promise<UltrafixAgentPin> => {
        let target;
        if (label && label !== 'default') target = await resolveLlmLabel(label, { requireModelMatch: true });
        else {
            const { default_agent_alias: configured } = await getConfigStrict<{ default_agent_alias?: string }>('settings', {});
            const defaultAgent = configured ? registry.getAgentByAlias(configured) : registry.getDefaultAgent();
            if (!defaultAgent?.config.enabled || !defaultAgent.config.defaultModel) return unavailable(configured || 'default');
            target = { agentAlias: defaultAgent.config.alias, model: defaultAgent.config.defaultModel };
        }
        let agent = registry.getAgentByAlias(target.agentAlias);
        let model = agent && concreteModel(agent.config.type, target.model);
        if (!model || !agent?.config.enabled || !agent.config.supportedModels.includes(model)) return unavailable(label || 'default');
        if ('syntheticConfig' in agent) {
            // Choose a physical member once. Never retain the pool as the execution target.
            const selection = await registry.beginRoutingSession({ requestedAgentAlias: target.agentAlias, requestedModel: model }).select();
            agent = registry.getAgentByAlias(selection.physicalAgentAlias);
            model = agent ? concreteModel(agent.config.type, selection.physicalModel) : selection.physicalModel;
        }
        if (!agent) return unavailable(label || 'default');
        const result = { agentAlias: agent.config.alias, agentId: agent.config.id, provider: agent.config.type, model };
        requirePhysicalPin(result, registry);
        return result;
    };
    const [reviewer, fixer] = await Promise.all([pin(reviewModel), pin(fixModel)]);
    assertIndependentModels(reviewer, fixer);
    log.debug({ reviewer, fixer }, 'Pinned independent Ultrafix roles');
    return { reviewer, fixer };
}

/** Known wrappers and differently named accounts can serve the same underlying model. */
export function assertIndependentModels(reviewer: UltrafixAgentPin, fixer: UltrafixAgentPin): void {
    const identity = (pin: UltrafixAgentPin) => {
        // Pi sends a thinking suffix as --thinking, not as part of --model. Keep the saved pin intact.
        const model = pin.provider === 'pi' ? toProprPiModelId(toPiCliModel(pin.model).model) : pin.model;
        const name = getModelInfoWithAntigravityCompatibility(model)?.openRouterId || model;
        return name.toLowerCase().split('/').at(-1)?.replace(/^(?:antigravity|opencode|pi)-/, '').replace(/[.]/g, '-');
    };
    if (identity(reviewer) === identity(fixer)) throw new Error('Strict independent review requires different reviewer and fixer models');
}

export async function validateStrictStep(meta: { pins?: UltrafixPins }): Promise<void> {
    if (!meta.pins) return unavailable('missing loop pins');
    const registry = AgentRegistry.getInstance();
    await registry.ensureInitialized();
    requirePhysicalPin(meta.pins.reviewer, registry);
    requirePhysicalPin(meta.pins.fixer, registry);
}

export function requirePinnedReviewRoute(pin: UltrafixAgentPin, routes: ReadonlyArray<{
    status: string; assignment?: { physicalAgentAlias?: string; physicalModel?: string };
}>): void {
    const route = routes[0];
    if (routes.length !== 1 || route?.status !== 'routed' || route.assignment?.physicalAgentAlias !== pin.agentAlias
        || route.assignment.physicalModel !== pin.model) unavailable(`${pin.agentAlias}:${pin.model}`);
}
