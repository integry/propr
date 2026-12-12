import type { Logger } from 'pino';
import {
    AgentRegistry, getAllCustomLabels, getDefaultModel, loadSettings, NoDefaultModelConfiguredError, resolveCustomLabel, resolveLlmLabel, resolvePlanBaseBranch,
    type RepoValidationResult,
} from '@propr/core';
import { isReasoningLevelLabel, parseReasoningLevelFromLabels } from '@propr/shared';

export interface CurrentIssueData {
    data: {
        labels: Array<{ name: string }>;
    };
}

interface BaseToProcess {
    branch: string;
    label: string | null;
}

interface AgentModelToProcess {
    agentAlias: string;
    model: string;
    label: string | null;
}

/** The settings and label lookups a dispatch resolves its targets with. */
export interface DispatchTargetDeps {
    getDefaultModel: typeof getDefaultModel;
    resolveLlmLabel: typeof resolveLlmLabel;
    resolveCustomLabel: typeof resolveCustomLabel;
    getAllCustomLabels: typeof getAllCustomLabels;
    resolveDefaultAgentForDispatcher: typeof resolveDefaultAgentForDispatcher;
    /** The base branch set on the issue's plan (via `plan_issues`), or null; an issue without a `base-` label targets it. */
    planBaseBranch?: (repository: string, issueNumber: number) => Promise<string | null>;
}

export async function resolveDefaultAgentForDispatcher(correlatedLogger: Logger): Promise<{ agentAlias: string; modelToUse: string | undefined }> {
    const registry = AgentRegistry.getInstance();
    await registry.ensureInitialized();

    // First, try to use the configured default agent from settings
    try {
        const settings = await loadSettings();
        if (settings.default_agent_alias) {
            const configuredAgent = registry.getAgentByAlias(settings.default_agent_alias as string);
            if (configuredAgent && configuredAgent.config.enabled) {
                const agentAlias = settings.default_agent_alias as string;
                const modelToUse = configuredAgent.config.defaultModel;
                correlatedLogger.debug({ configuredDefaultAgent: agentAlias, defaultModel: modelToUse }, 'Using default agent from settings');
                return { agentAlias, modelToUse };
            }
        }
    } catch (settingsError) {
        correlatedLogger.debug({ error: (settingsError as Error).message }, 'Failed to load default agent from settings');
    }

    // Fallback to registry default if settings didn't provide an agent
    const defaultAgent = registry.getDefaultAgent();
    const agentAlias = defaultAgent?.config.alias || 'default';
    const modelToUse = defaultAgent?.config.defaultModel;
    correlatedLogger.debug({ fallbackAgent: agentAlias, fallbackModel: modelToUse }, 'Using fallback default agent');
    return { agentAlias, modelToUse };
}

export async function resolveDispatchTargets(
    context: { currentIssueData: CurrentIssueData; repoValidation: RepoValidationResult; issueNumber: number; repository: string },
    deps: DispatchTargetDeps,
    correlatedLogger: Logger,
) {
    const { currentIssueData, repoValidation, issueNumber } = context;
    const labels = currentIssueData.data.labels.map(l => l.name);

    const baseLabels = labels.filter(l => l.startsWith('base-'));
    const llmLabels = labels.filter(l => l.startsWith('llm-'));
    const reasoningLevel = parseReasoningLevelFromLabels(currentIssueData.data.labels);
    const reasoningLevelLabels = labels.filter(isReasoningLevelLabel);
    if (reasoningLevelLabels.length > 1) {
        correlatedLogger.warn({
            issue: issueNumber,
            reasoningLevel,
            labels: reasoningLevelLabels
        }, 'Multiple reasoning level labels found; using highest-priority label');
    }

    const basesToProcess: BaseToProcess[] = baseLabels.length > 0
        ? baseLabels.map(l => ({ branch: l.substring('base-'.length), label: l }))
        // Without a `base-` label (an epic's child), an issue of a plan targets the plan's base branch.
        : [{ branch: await resolvePlanBaseBranch({ planBaseBranch: await deps.planBaseBranch?.(context.repository, issueNumber), defaultBranch: repoValidation.repoData?.defaultBranch || 'main' }), label: null }];

    // Resolve LLM labels and custom labels to agent + model pairs
    const agentModelsToProcess: AgentModelToProcess[] = [];

    // First, process standard llm- prefixed labels
    if (llmLabels.length > 0) {
        for (const label of llmLabels) {
            const llmPart = label.substring('llm-'.length);
            const resolution = await deps.resolveLlmLabel(llmPart, { requireConfiguredAgent: true });
            agentModelsToProcess.push({
                agentAlias: resolution.agentAlias,
                model: resolution.model,
                label
            });
            correlatedLogger.debug({
                label,
                resolvedAgent: resolution.agentAlias,
                resolvedModel: resolution.model
            }, 'Resolved LLM label');
        }
    }

    const customLabels = await deps.getAllCustomLabels();
    const customLabelMatches = labels.filter(label => customLabels.some(custom => custom.toLowerCase() === label.toLowerCase()));

    // Then, process custom labels (that don't overlap with llm- labels)
    if (customLabelMatches.length > 0) {
        for (const label of customLabelMatches) {
            const resolution = await deps.resolveCustomLabel(label);
            if (resolution) {
                agentModelsToProcess.push({
                    agentAlias: resolution.agentAlias,
                    model: resolution.model,
                    label
                });
                correlatedLogger.debug({
                    label,
                    resolvedAgent: resolution.agentAlias,
                    resolvedModel: resolution.model
                }, 'Resolved custom label');
            }
        }
    }

    // If no LLM or custom labels found, use the default agent
    if (agentModelsToProcess.length === 0) {
        // No LLM or custom labels - use default agent from settings
        const { agentAlias, modelToUse } = await deps.resolveDefaultAgentForDispatcher(correlatedLogger);
        const resolvedModel = modelToUse || deps.getDefaultModel();

        if (!resolvedModel) {
            throw new NoDefaultModelConfiguredError();
        }

        agentModelsToProcess.push({
            agentAlias,
            model: resolvedModel,
            label: null
        });
    }

    return { basesToProcess, agentModelsToProcess, reasoningLevel };
}
