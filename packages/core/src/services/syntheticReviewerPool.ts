import type { SyntheticAgentConfig, SyntheticUsageLimits } from '@propr/shared';
import type { AgentRegistry } from '../agents/AgentRegistry.js';
import { AliasSpecificAgentTankSnapshotProvider } from './syntheticUsageSnapshotProvider.js';
import { inspectSyntheticUsage } from './syntheticUsageHeadroom.js';

interface PoolCandidate {
    agentAlias: string;
    model: string;
    label: string;
    providerFamily: string;
    usageLimits?: SyntheticUsageLimits;
}

/**
 * Normalize a model ID / agent alias / agent type into a canonical provider
 * family so cross-provider reviewer selection avoids picking two models from
 * the same family (e.g., `claude` and `antigravity-claude-opus-5.5` share the
 * `claude` family, while `antigravity-gemini-4-neon` maps to `gemini`).
 */
export function inferProviderFamily(
    model: string | null | undefined,
    agentAlias?: string | null,
    agentType?: string | null,
): string {
    const m = (model ?? '').trim().toLowerCase();
    const alias = (agentAlias ?? '').trim().toLowerCase();
    const type = (agentType ?? '').trim().toLowerCase();

    if (/(?:^|[-_/:])claude(?:$|[-_/.:\d])|\b(opus|sonnet|haiku)\b/.test(m)) return 'claude';
    if (/(?:^|[-_/:])gemini(?:$|[-_/.:\d])/.test(m)) return 'gemini';
    if (/(?:^|[-_/:])(gpt|o[134]|codex)(?:$|[-_/.:\d])/.test(m)) return 'openai';
    if (/(?:^|[-_/:])(mistral|devstral|vibe)(?:$|[-_/.:\d])/.test(m)) return 'mistral';
    if (/(?:^|[-_/:])deepseek(?:$|[-_/.:\d])/.test(m)) return 'deepseek';
    if (/(?:^|[-_/:])qwen(?:$|[-_/.:\d])/.test(m)) return 'qwen';
    if (/(?:^|[-_/:])llama(?:$|[-_/.:\d])/.test(m)) return 'llama';

    if (type === 'claude') return 'claude';
    if (type === 'codex') return 'openai';
    if (type === 'vibe') return 'mistral';

    if (m.includes('/')) {
        const prefix = m.split('/', 1)[0];
        if (prefix) return prefix;
    }
    return type || alias || m || 'unknown';
}

/**
 * Expand a Synthetic pool identifier (`<syntheticAlias>:<modelId>` or
 * `<syntheticAlias>~<modelId>`) into its enabled physical members, sorted by
 * descending priority so higher-priority reviewers are considered first.
 */
export function expandSyntheticPoolCandidates(
    targetLabel: string,
    syntheticAgents: readonly SyntheticAgentConfig[],
    registry: Pick<AgentRegistry, 'getAgentByAlias'>,
): PoolCandidate[] | null {
    const trimmed = targetLabel.trim();
    const sepIndex = trimmed.indexOf(':') !== -1 ? trimmed.indexOf(':') : trimmed.indexOf('~');
    if (sepIndex <= 0 || sepIndex >= trimmed.length - 1) return null;

    const aliasPart = trimmed.slice(0, sepIndex).toLowerCase();
    const modelPart = trimmed.slice(sepIndex + 1).toLowerCase();

    const syntheticAgent = syntheticAgents.find(
        agent => agent.enabled !== false && agent.alias.toLowerCase() === aliasPart,
    );
    if (!syntheticAgent) return null;

    const syntheticModel = syntheticAgent.models.find(
        model => model.enabled !== false && model.id.toLowerCase() === modelPart,
    );
    if (!syntheticModel) return null;

    const enabledMembers = syntheticModel.members
        .filter(member => member.enabled !== false)
        .slice()
        .sort((a, b) => (b.priority ?? 0) - (a.priority ?? 0));

    const candidates: PoolCandidate[] = [];
    for (const member of enabledMembers) {
        const directAgent = registry.getAgentByAlias(member.directAgentAlias);
        if (!directAgent?.config.enabled) continue;
        const agentType = directAgent.config.type;
        candidates.push({
            agentAlias: member.directAgentAlias,
            ...(member.usageLimits && { usageLimits: member.usageLimits }),
            model: member.model,
            label: `${member.directAgentAlias}:${member.model}`,
            providerFamily: inferProviderFamily(member.model, member.directAgentAlias, agentType),
        });
    }

    return candidates;
}

/** Expanded members are routed as physical agents, so apply their pool limits before filling panel slots. */
export async function eligiblePanelCandidates<T extends PoolCandidate>(candidates: T[]): Promise<T[]> {
    if (!candidates.some(candidate => candidate.usageLimits)) return candidates;
    const provider = new AliasSpecificAgentTankSnapshotProvider();
    const eligible = await Promise.all(candidates.map(async candidate => {
        if (!candidate.usageLimits) return true;
        const usage = await inspectSyntheticUsage({
            directAgentAlias: candidate.agentAlias,
            usageLimits: candidate.usageLimits,
        }, provider);
        return 'headroom' in usage;
    }));
    const available = candidates.filter((_, index) => eligible[index]);
    // Never silently fall through to a direct default and bypass the same member's cap.
    if (!available.length) throw new Error('No eligible reviewers: usage caps reached or fresh usage unavailable');
    return available;
}
