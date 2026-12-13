import type { SyntheticAgentConfig, SyntheticUsageLimits } from '@propr/shared';
import { AliasSpecificAgentTankSnapshotProvider, inspectSyntheticUsage, type AgentRegistry } from '@propr/core';
import type { Logger } from 'pino';
import type { ReviewAssignment } from './prReviewRunner.js';

export interface ReviewAuthorIdentity {
    agentAlias?: string;
    model?: string;
    providerFamily?: string;
}

export interface ReviewPanelCandidate extends ReviewAssignment {
    providerFamily: string;
    usageLimits?: SyntheticUsageLimits;
}

export interface SelectReviewPanelInput {
    candidates: readonly ReviewPanelCandidate[];
    panelSize: number;
    excludeAuthor: boolean;
    author?: ReviewAuthorIdentity | null;
}

const PROPR_AGENT_TRAILER_RE = /^\s*ProPR-Agent:\s*([^\s/]+)(?:\/([^\s]+))?\s*$/im;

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
 * Extract the authoring agent/model from a `ProPR-Agent: <alias>/<model>`
 * commit trailer when present.
 */
export function parseAuthorFromCommitMessage(commitMessage: string | null | undefined): ReviewAuthorIdentity | null {
    if (!commitMessage) return null;
    const match = PROPR_AGENT_TRAILER_RE.exec(commitMessage);
    if (!match) return null;
    const first = match[1]?.trim();
    const second = match[2]?.trim();
    const agentAlias = second ? first : undefined;
    const model = second || first;
    // `proprAgentTrailer` writes `unknown` when neither alias nor model was known;
    // that carries no author, so the task and label fallbacks must still run.
    if (!model || model.toLowerCase() === 'unknown') return null;
    return {
        ...(agentAlias ? { agentAlias } : {}),
        model,
        providerFamily: inferProviderFamily(model, agentAlias),
    };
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
): ReviewPanelCandidate[] | null {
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

    const candidates: ReviewPanelCandidate[] = [];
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
export async function eligiblePanelCandidates(candidates: ReviewPanelCandidate[]): Promise<ReviewPanelCandidate[]> {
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

function candidateKey(c: Pick<ReviewAssignment, 'agentAlias' | 'model'>): string {
    return `${c.agentAlias.toLowerCase()}\u0000${c.model.toLowerCase()}`;
}

function isSameAuthorModel(candidate: ReviewPanelCandidate, author: ReviewAuthorIdentity): boolean {
    if (!author.model) return false;
    const sameModel = candidate.model.toLowerCase() === author.model.toLowerCase();
    if (!sameModel) return false;
    if (!author.agentAlias) return true;
    return candidate.agentAlias.toLowerCase() === author.agentAlias.toLowerCase();
}

function isSameAuthorProvider(candidate: ReviewPanelCandidate, author: ReviewAuthorIdentity): boolean {
    if (isSameAuthorModel(candidate, author)) return true;
    if (!author.providerFamily || author.providerFamily === 'unknown') return false;
    return candidate.providerFamily === author.providerFamily;
}

/**
 * Pick up to `panelSize` distinct reviewers from `candidates`.
 *
 * When `excludeAuthor` is enabled and the PR's authoring agent/provider is known:
 * 1. First prefer candidates from different provider families than the author,
 *    selecting at most one reviewer per provider family on the initial sweep so
 *    a 2- or 3-reviewer panel maximizes cross-provider diversity.
 * 2. Then allow additional non-author-family candidates (if a provider has
 *    multiple distinct models) to reach `panelSize`.
 * 3. Then allow same-provider-family candidates with a different model ID.
 * 4. Only if zero candidates were selected (e.g., a 1-model instance) fall back
 *    to the first candidate so reviews never fail to dispatch.
 */
export function selectReviewPanelMembers(input: SelectReviewPanelInput): ReviewAssignment[] {
    const { candidates, panelSize, excludeAuthor, author } = input;
    const targetCount = Math.max(1, Math.floor(panelSize));

    const unique: ReviewPanelCandidate[] = [];
    const seen = new Set<string>();
    for (const candidate of candidates) {
        const key = candidateKey(candidate);
        if (seen.has(key)) continue;
        seen.add(key);
        unique.push(candidate);
    }
    if (unique.length === 0) return [];

    const chosen: ReviewPanelCandidate[] = [];
    const chosenKeys = new Set<string>();
    const chosenFamilies = new Set<string>();

    const pick = (candidate: ReviewPanelCandidate): boolean => {
        if (chosen.length >= targetCount) return false;
        const key = candidateKey(candidate);
        if (chosenKeys.has(key)) return false;
        chosenKeys.add(key);
        chosenFamilies.add(candidate.providerFamily);
        chosen.push(candidate);
        return true;
    };

    const filterAuthor = Boolean(excludeAuthor && author && (author.model || author.providerFamily));
    const fillMatching = (predicate: (candidate: ReviewPanelCandidate) => boolean): void => {
        for (const candidate of unique) {
            if (chosen.length >= targetCount) break;
            if (!predicate(candidate)) continue;
            pick(candidate);
        }
    };

    // Pass 1: distinct provider families, excluding the author's provider family when enabled.
    fillMatching(c => (!filterAuthor || !author || !isSameAuthorProvider(c, author)) && !chosenFamilies.has(c.providerFamily));

    // Pass 2: remaining candidates outside the author's provider family (if panelSize exceeds distinct families).
    fillMatching(c => !filterAuthor || !author || !isSameAuthorProvider(c, author));

    // Pass 3: candidates in the author's family that are at least a different model.
    if (filterAuthor && author) {
        fillMatching(c => !isSameAuthorModel(c, author));
    }

    // Pass 4: never return an empty assignment list when candidates exist.
    if (chosen.length === 0) {
        pick(unique[0]);
    }

    return chosen.map(({ agentAlias, model, label }) => ({ agentAlias, model, label }));
}

export function logPanelSelection(
    correlatedLogger: Logger,
    details: {
        panelSize: number;
        excludeAuthor: boolean;
        author: ReviewAuthorIdentity | null;
        selected: readonly ReviewAssignment[];
    },
): void {
    correlatedLogger.info(
        {
            reviewPanelSize: details.panelSize,
            excludeAuthor: details.excludeAuthor,
            authorModel: details.author?.model,
            authorProviderFamily: details.author?.providerFamily,
            selectedReviewers: details.selected.map(a => `${a.agentAlias}:${a.model}`),
        },
        'Resolved multi-agent Ultrafix review panel',
    );
}
