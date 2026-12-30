import {
    AgentRegistry,
    db,
    loadPrReviewModel,
    loadPrReviewUsePanel,
    loadSyntheticAgents,
    loadUltrafixReviewPanelSettings,
    resolveLlmLabel,
    retryConfigs,
    withRetry,
    type getAuthenticatedOctokit,
} from '@propr/core';
import type { UltrafixPins } from '@propr/shared';
import type { Logger } from 'pino';
import { resolveDefaultAgentAndModel } from './prCommentAgentUtils.js';
import type { ReviewAssignment } from './prReviewRunner.js';
import {
    eligiblePanelCandidates,
    expandSyntheticPoolCandidates,
    inferProviderFamily,
    logPanelSelection,
    parseAuthorFromCommitMessage,
    selectReviewPanelMembers,
    type ReviewAuthorIdentity,
    type ReviewPanelCandidate,
} from './reviewPanelSelection.js';

export interface UltrafixReviewPanelContext {
    /** Optional `/ultrafix reviewers=<N>` override for this loop. */
    panelSizeOverride?: number;
    onPanelSize?: (size: number) => void;
    /** Explicit author identity override (used by tests or callers with commit/task metadata). */
    author?: ReviewAuthorIdentity | null;
    /** Repository owner/name and PR number for looking up the latest authoring task when `author` is omitted. */
    repoOwner?: string;
    repoName?: string;
    pullRequestNumber?: number;
    /** Optional head commit message carrying a `ProPR-Agent:` trailer. */
    headCommitMessage?: string | null;
    /**
     * Reads the PR head commit message on demand. Called only when author
     * exclusion is about to run for an active panel and `headCommitMessage`
     * was not supplied, so single-reviewer cycles make no extra GitHub call.
     */
    loadHeadCommitMessage?: () => Promise<string | null | undefined>;
}

export interface ResolveReviewAssignmentsOptions {
    pins?: UltrafixPins;
    /** Let admission reject an unresolved inherited label instead of silently using the default. */
    onInheritedModelError?: (error: unknown) => Promise<void>;
    ultrafixPanel?: UltrafixReviewPanelContext;
    /** Enables panel selection for plain `/review` when `pr_review_use_panel` is true. */
    reviewPanel?: UltrafixReviewPanelContext;
}

/**
 * Builds panel options for plain and Ultrafix review jobs. The `ProPR-Agent:` trailer
 * on the head commit is the first author source; it is read lazily, only when a
 * panel actually excludes the author.
 */
export function buildReviewPanelOptions(params: {
    octokit: Awaited<ReturnType<typeof getAuthenticatedOctokit>>;
    repoOwner: string;
    repoName: string;
    pullRequestNumber: number;
    headSha: string | null | undefined;
    onPanelSize?: (size: number) => void;
    ultrafixMeta?: { reviewPanelSize?: number; pins?: UltrafixPins };
    correlationId?: string;
    onInheritedModelError?: ResolveReviewAssignmentsOptions['onInheritedModelError'];
}): ResolveReviewAssignmentsOptions {
    const { octokit, repoOwner, repoName, pullRequestNumber, headSha, ultrafixMeta, correlationId, onInheritedModelError } = params;
    const panel: UltrafixReviewPanelContext = {
        onPanelSize: params.onPanelSize, repoOwner, repoName, pullRequestNumber,
        loadHeadCommitMessage: async () => {
            if (!headSha) return null;
            const commit = await withRetry(
                () => octokit.request('GET /repos/{owner}/{repo}/git/commits/{commit_sha}', { owner: repoOwner, repo: repoName, commit_sha: headSha }),
                { ...retryConfigs.githubApi, correlationId }, 'get_review_panel_head_commit',
            );
            return (commit as { data?: { message?: string } }).data?.message ?? null;
        },
    };
    return ultrafixMeta
        ? { onInheritedModelError, ...(ultrafixMeta.pins && { pins: ultrafixMeta.pins }), ultrafixPanel: { ...panel, onPanelSize: params.onPanelSize, panelSizeOverride: ultrafixMeta.reviewPanelSize } }
        : { onInheritedModelError, reviewPanel: panel };
}

async function resolveAuthorFromLatestTask(
    target: { repoOwner: string; repoName: string; pullRequestNumber: number },
    registry: AgentRegistry,
    correlatedLogger: Logger,
): Promise<ReviewAuthorIdentity | null> {
    try {
        const repository = `${target.repoOwner}/${target.repoName}`;
        const row = await db('tasks')
            .select('task_id', 'model_name')
            .where({ repository, pr_number: target.pullRequestNumber })
            .whereNot('task_id', 'like', '%-ultrafix-review-%')
            .whereNot('task_type', 'merge_conflict')
            .orderBy('created_at', 'desc')
            .first() as { task_id?: string; model_name?: string | null } | undefined;

        if (!row?.task_id) return null;

        const historyRows = await db('task_history')
            .select('metadata')
            .where({ task_id: row.task_id })
            .whereNotNull('metadata')
            .orderBy('timestamp', 'desc')
            .limit(10) as Array<{ metadata?: string | null }>;

        for (const hist of historyRows) {
            if (!hist.metadata) continue;
            try {
                const parsed = JSON.parse(hist.metadata) as {
                    executionRouting?: { agentAlias?: string; model?: string };
                    model?: string;
                };
                const routedModel = parsed.executionRouting?.model || parsed.model;
                const routedAlias = parsed.executionRouting?.agentAlias;
                if (routedModel) {
                    const agentType = routedAlias ? registry.getAgentByAlias(routedAlias)?.config.type : undefined;
                    return {
                        ...(routedAlias ? { agentAlias: routedAlias } : {}),
                        model: routedModel,
                        providerFamily: inferProviderFamily(routedModel, routedAlias, agentType),
                    };
                }
            } catch {
                // Ignore malformed historical metadata rows.
            }
        }

        if (row.model_name) {
            return {
                model: row.model_name,
                providerFamily: inferProviderFamily(row.model_name),
            };
        }
    } catch (err) {
        correlatedLogger.debug({ error: (err as Error).message }, 'Could not look up latest authoring task for review panel');
    }
    return null;
}

async function resolvePrAuthorIdentity(
    ctx: UltrafixReviewPanelContext,
    llm: string | null | undefined,
    registry: AgentRegistry,
    correlatedLogger: Logger,
): Promise<ReviewAuthorIdentity | null> {
    if (ctx.author !== undefined) return ctx.author;

    let headCommitMessage = ctx.headCommitMessage;
    if (headCommitMessage === undefined && ctx.loadHeadCommitMessage) {
        try {
            headCommitMessage = await ctx.loadHeadCommitMessage();
        } catch (err) {
            correlatedLogger.warn({ error: (err as Error).message }, 'Could not read PR head commit message for review panel author detection');
        }
    }
    const fromTrailer = parseAuthorFromCommitMessage(headCommitMessage);
    if (fromTrailer) return fromTrailer;

    if (ctx.repoOwner && ctx.repoName && typeof ctx.pullRequestNumber === 'number') {
        const fromTask = await resolveAuthorFromLatestTask(
            { repoOwner: ctx.repoOwner, repoName: ctx.repoName, pullRequestNumber: ctx.pullRequestNumber },
            registry,
            correlatedLogger,
        );
        if (fromTask) return fromTask;
    }

    if (llm) {
        try {
            const resolved = await resolveLlmLabel(llm);
            const agentType = registry.getAgentByAlias(resolved.agentAlias)?.config.type;
            return {
                agentAlias: resolved.agentAlias,
                model: resolved.model,
                providerFamily: inferProviderFamily(resolved.model, resolved.agentAlias, agentType),
            };
        } catch {
            return {
                model: llm,
                providerFamily: inferProviderFamily(llm),
            };
        }
    }

    return null;
}

async function resolveCandidatesFromModelList(
    modelLabels: readonly string[],
    syntheticAgents: Awaited<ReturnType<typeof loadSyntheticAgents>>,
    registry: AgentRegistry,
    correlatedLogger: Logger,
): Promise<ReviewPanelCandidate[]> {
    const candidates: ReviewPanelCandidate[] = [];
    for (const modelLabel of modelLabels) {
        const expanded = expandSyntheticPoolCandidates(modelLabel, syntheticAgents, registry);
        if (expanded) {
            candidates.push(...expanded);
            continue;
        }
        try {
            const resolution = await resolveLlmLabel(modelLabel);
            const agentType = registry.getAgentByAlias(resolution.agentAlias)?.config.type;
            candidates.push({
                agentAlias: resolution.agentAlias,
                model: resolution.model,
                label: modelLabel,
                providerFamily: inferProviderFamily(resolution.model, resolution.agentAlias, agentType),
            });
        } catch (err) {
            correlatedLogger.warn({ modelLabel, error: (err as Error).message }, 'Failed to resolve review panel model, skipping');
        }
    }
    return candidates;
}

async function resolvePanelCandidates(
    { models, requestedModels, plainReview }: { models: readonly string[]; requestedModels: string[] | undefined; plainReview: boolean },
    registry: AgentRegistry,
    correlatedLogger: Logger,
): Promise<ReviewPanelCandidate[]> {
    let syntheticAgents: Awaited<ReturnType<typeof loadSyntheticAgents>> = [];
    try {
        syntheticAgents = await loadSyntheticAgents();
    } catch (err) {
        correlatedLogger.debug({ error: (err as Error).message }, 'Failed to load synthetic agents for review panel');
    }

    // Explicit plain /review requests win. Ultrafix also passes its default
    // model as a request, so its configured reviewer list must take precedence.
    let candidates: ReviewPanelCandidate[] = [];
    if (models.length > 0 && !(plainReview && requestedModels?.length === 1)) {
        candidates = await resolveCandidatesFromModelList(models, syntheticAgents, registry, correlatedLogger);
    } else if (requestedModels && requestedModels.length === 1) {
        candidates = expandSyntheticPoolCandidates(requestedModels[0], syntheticAgents, registry) ?? [];
    } else {
        let prReviewModel = '';
        try {
            prReviewModel = await loadPrReviewModel();
        } catch (err) {
            correlatedLogger.debug({ error: (err as Error).message }, 'Failed to load pr_review_model for review panel');
        }
        if (prReviewModel) {
            candidates = expandSyntheticPoolCandidates(prReviewModel, syntheticAgents, registry) ?? [];
        }
    }

    return candidates;
}

function captureEffectivePanelSize({ ctx, requestedModels, plainReview }: {
    ctx: UltrafixReviewPanelContext; requestedModels: string[] | undefined; plainReview: boolean;
}, effectivePanelSize: number): boolean {
    // Explicit single-model plain review bypasses the configured panel unless
    // it names a synthetic pool. Ultrafix always retains its effective count.
    if (!plainReview || !requestedModels?.length) ctx.onPanelSize?.(effectivePanelSize);
    if (!plainReview && requestedModels && requestedModels.length > 1) {
        ctx.onPanelSize?.(Math.max(effectivePanelSize, requestedModels.length));
        return false;
    }
    if (effectivePanelSize < 2) return false;

    return true;
}

async function tryResolveUltrafixReviewPanel(
    input: {
        requestedModels: string[] | undefined;
        llm: string | null | undefined;
        ctx: UltrafixReviewPanelContext;
        plainReview: boolean;
    },
    registry: AgentRegistry,
    correlatedLogger: Logger,
): Promise<ReviewAssignment[] | null> {
    const { requestedModels, llm, ctx, plainReview } = input;
    // Explicit multi-model commands keep their exact list. The captured
    // requested cardinality is not reduced by unavailable/deduplicated models.
    if (requestedModels && requestedModels.length > 1 && plainReview) {
        ctx.onPanelSize?.(requestedModels.length);
        return null;
    }

    // A failed persisted read must not be interpreted as a one-reviewer policy.
    const panelSettings = await loadUltrafixReviewPanelSettings({ fresh: true });

    const effectivePanelSize = ctx.panelSizeOverride ?? panelSettings.panelSize;
    if (!captureEffectivePanelSize(input, effectivePanelSize)) return null;

    const candidates = await resolvePanelCandidates({ models: panelSettings.models, requestedModels, plainReview }, registry, correlatedLogger);
    if (candidates.length === 0) return null;
    if (plainReview && requestedModels?.length === 1) ctx.onPanelSize?.(effectivePanelSize);

    const author = panelSettings.excludeAuthor
        ? await resolvePrAuthorIdentity(ctx, llm, registry, correlatedLogger)
        : null;

    const selected = selectReviewPanelMembers({
        candidates: await eligiblePanelCandidates(candidates),
        panelSize: effectivePanelSize,
        excludeAuthor: panelSettings.excludeAuthor,
        author,
    });
    if (selected.length === 0) return null;

    logPanelSelection(correlatedLogger, {
        panelSize: effectivePanelSize,
        excludeAuthor: panelSettings.excludeAuthor,
        author,
        selected,
    });
    return selected;
}

async function resolveEffectivePanelContext(
    options: ResolveReviewAssignmentsOptions | undefined,
): Promise<UltrafixReviewPanelContext | undefined> {
    if (options?.ultrafixPanel) return options.ultrafixPanel;
    if (!options?.reviewPanel) return undefined;
    return (await loadPrReviewUsePanel({ fresh: true })) ? options.reviewPanel : undefined;
}

export function resolveReviewAssignments(
    requestedModels: string[] | undefined,
    llm: string | null | undefined,
    log: Logger,
    options?: ResolveReviewAssignmentsOptions,
): Promise<ReviewAssignment[]> {
    const pin = options?.pins?.reviewer;
    if (pin) {
        const override = options?.ultrafixPanel?.panelSizeOverride;
        if (override !== undefined && override !== 1) {
            return Promise.reject(new Error('A pinned reviewer requires reviewers=1'));
        }
        options?.ultrafixPanel?.onPanelSize?.(1);
        return Promise.resolve([{ agentAlias: pin.agentAlias, model: pin.model, label: pin.model, pin }]);
    }
    return resolveUnpinnedReviewAssignments(requestedModels, llm, log, options);
}

async function reviewModelLabels(requestedModels: string[] | undefined, llm: string | null | undefined, correlatedLogger: Logger) {
    let modelsToReview: string[];
    let inheritsPRModel = false;
    if (requestedModels && requestedModels.length > 0) {
        // Explicit model(s) specified in /review command
        modelsToReview = requestedModels;
    } else {
        // No explicit models - use pr_review_model config, ignoring llm from PR labels
        // (labels specify implementation model, not review model)
        let prReviewModel = '';
        try {
            prReviewModel = await loadPrReviewModel();
        } catch (err) {
            correlatedLogger.debug({ error: (err as Error).message }, 'Failed to load pr_review_model setting');
        }
        if (prReviewModel) {
            modelsToReview = [prReviewModel];
            correlatedLogger.info({ prReviewModel }, 'Using configured pr_review_model as default review model');
        } else if (llm) {
            // Fall back to llm from labels only if no pr_review_model configured
            modelsToReview = [llm];
            inheritsPRModel = true;
            correlatedLogger.info({ llm }, 'No pr_review_model configured, falling back to llm from labels');
        } else {
            modelsToReview = ['default'];
        }
    }

    return { modelsToReview, inheritsPRModel };
}

function captureExplicitPanelSize(requestedModels: string[] | undefined, options?: ResolveReviewAssignmentsOptions): void {
    if (requestedModels && requestedModels.length > 1) (options?.ultrafixPanel ?? options?.reviewPanel)?.onPanelSize?.(requestedModels.length);
}

async function resolveUnpinnedReviewAssignments(
    requestedModels: string[] | undefined, llm: string | null | undefined, correlatedLogger: Logger,
    options?: ResolveReviewAssignmentsOptions,
): Promise<ReviewAssignment[]> {
    const registry = AgentRegistry.getInstance();
    await registry.ensureInitialized();

    captureExplicitPanelSize(requestedModels, options);
    const panelContext = await resolveEffectivePanelContext(options);
    if (panelContext) {
        const panelAssignments = await tryResolveUltrafixReviewPanel(
            {
                requestedModels,
                llm,
                ctx: panelContext,
                plainReview: !options?.ultrafixPanel,
            },
            registry,
            correlatedLogger,
        );
        if (panelAssignments && panelAssignments.length > 0) {
            return panelAssignments;
        }
    }

    const assignments: ReviewAssignment[] = [];
    const resolvedAssignments = new Set<string>();
    const hasExplicitRequestedModels = Boolean(requestedModels?.length);

    const addAssignment = (assignment: ReviewAssignment): void => {
        const key = `${assignment.agentAlias.toLowerCase()}\u0000${assignment.model.toLowerCase()}`;
        if (resolvedAssignments.has(key)) return;
        resolvedAssignments.add(key);
        assignments.push(assignment);
    };

    const { modelsToReview, inheritsPRModel } = await reviewModelLabels(requestedModels, llm, correlatedLogger);

    for (const modelLabel of modelsToReview) {
        try {
            if (modelLabel === 'default') {
                const { resolvedAlias, resolvedModel } = await resolveDefaultAgentAndModel(registry, correlatedLogger);
                addAssignment({ agentAlias: resolvedAlias, model: resolvedModel, label: resolvedModel });
            } else {
                const resolution = await resolveLlmLabel(modelLabel, { requireSelectedVibeModel: hasExplicitRequestedModels });
                addAssignment({ agentAlias: resolution.agentAlias, model: resolution.model, label: modelLabel });
            }
        } catch (resolveError) {
            if (inheritsPRModel) await options?.onInheritedModelError?.(resolveError);
            correlatedLogger.warn({ modelLabel, error: (resolveError as Error).message }, 'Failed to resolve review model, skipping');
        }
    }

    if (assignments.length === 0) {
        if (hasExplicitRequestedModels) {
            throw new Error(`None of the explicitly requested review models could be resolved: ${requestedModels!.join(', ')}`);
        }
        const { resolvedAlias, resolvedModel } = await resolveDefaultAgentAndModel(registry, correlatedLogger);
        addAssignment({ agentAlias: resolvedAlias, model: resolvedModel, label: resolvedModel });
    }

    return assignments;
}
