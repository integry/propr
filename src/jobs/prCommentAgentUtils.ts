import { randomUUID } from 'node:crypto';
import { rejectUnresolvedPRCommentModel } from './prCommentModelAdmissionError.js';
import { runWithNetworkPolicy } from './networkEgress.js';
import { runRepositoryWorkflow } from './repositoryWorkflow.js';
import type { ResolvedRepositoryWorkflow } from '@propr/core';
import type { Logger } from 'pino';
import { AgentRegistry, applyRunSummarySelection, resolveConfiguredModel, resolveLlmLabel, runLightweightLLMAnalysis } from '@propr/core';
import { loadSettings, loadSummarizationSettings, NoDefaultModelConfiguredError } from '@propr/core';
import type { AgentExtensionRequest, AnalysisResult, ClaudeCodeResponse } from '@propr/core';
import type { WorkerStateManager } from '@propr/core';
import type { WorktreeInfo } from '@propr/core';
import { createSessionIdCallbackForPR, createContainerIdCallbackForPR } from './prCommentJobHelpers.js';
import { agentResultToClaudeResponse } from './prCommentJobUtils.js';
import { isGenericPrTitleText, selectFallbackSummaryLine } from './prTaskTitleHelpers.js';
import type { Redis } from 'ioredis';
import type { GitHubToken } from './githubTypes.js';
import { extractDeclinedFindings, extractValidatedFindings, stripStatusSlot, type ReasoningLevel } from '@propr/shared';

const MAX_GENERATED_SUBTITLE_LENGTH = 140;
const DEFAULT_TITLE_GENERATION_TIMEOUT_MS = 30_000;
const CONFIGURED_TITLE_GENERATION_TIMEOUT_MS = Number.parseInt(
    process.env.PR_TASK_TITLE_GENERATION_TIMEOUT_MS || String(DEFAULT_TITLE_GENERATION_TIMEOUT_MS),
    10,
);
const TITLE_GENERATION_TIMEOUT_MS = Number.isFinite(CONFIGURED_TITLE_GENERATION_TIMEOUT_MS)
    ? CONFIGURED_TITLE_GENERATION_TIMEOUT_MS
    : DEFAULT_TITLE_GENERATION_TIMEOUT_MS;
const NOOP_LOGGER = { debug: () => undefined, warn: () => undefined } as unknown as Logger;

interface SummaryTitleOptions {
    combinedCommentBody: string;
    titleContext?: string;
    fallbackSubtitle?: string;
    worktreeInfo?: WorktreeInfo;
    githubToken: GitHubToken;
    pullRequestNumber: number;
    prTitle?: string;
    workflowLabel?: string;
    repoOwner: string;
    repoName: string;
    correlationId: string;
    taskId: string;
    correlatedLogger: Logger;
    analysisRunner?: typeof runLightweightLLMAnalysis;
    summarizationSettingsLoader?: typeof loadSummarizationSettings;
    titleGenerationTimeoutMs?: number;
}

type TitleAnalysisOptions = Parameters<typeof runLightweightLLMAnalysis>[0];
type TitleAnalysisOptionsWithoutWorktree = Omit<TitleAnalysisOptions, 'worktreePath'>;

function sanitizeGeneratedSubtitle(value: string, fallbackSubtitle: string): string {
    const cleaned = value.replace(/\s+/g, ' ').trim();
    const quote = cleaned[0];
    const unquoted = quote && quote === cleaned[cleaned.length - 1] && ['"', "'", '`'].includes(quote)
        ? cleaned.substring(1, cleaned.length - 1).trim()
        : cleaned;
    if (!unquoted) return fallbackSubtitle;
    return unquoted.length > MAX_GENERATED_SUBTITLE_LENGTH
        ? `${unquoted.substring(0, MAX_GENERATED_SUBTITLE_LENGTH - 3).trimEnd()}...`
        : unquoted;
}

function titleGenerationTaskKind(workflowLabel?: string): string {
    const workflow = (workflowLabel || 'workflow')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-|-$/g, '') || 'workflow';
    return `pr-${workflow}-title-generation`;
}

function buildFallbackGeneratedSubtitle(workflowLabel: string | undefined, firstLine: string): string {
    const prefix = workflowLabel || 'Follow-up';
    const clipped = `${firstLine.substring(0, 75)}${firstLine.length > 75 ? '...' : ''}`;
    const lowerClipped = clipped.toLowerCase();
    const lowerPrefix = prefix.toLowerCase();
    if (lowerClipped === lowerPrefix || lowerClipped.startsWith(`${lowerPrefix}:`) || lowerClipped.startsWith(`${lowerPrefix} `)) {
        return clipped;
    }
    return `${prefix}: ${clipped}`;
}

function stripWorkflowPrefix(value: string, workflowLabel: string | undefined): string {
    const prefix = workflowLabel || 'Follow-up';
    return value.replace(new RegExp(`^${prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*:?\\s*`, 'i'), '').trim();
}

function buildContextFallbackSubtitle(context: string, workflowLabel: string | undefined, deterministicFallback: string): string {
    const firstLine = selectFallbackSummaryLine(context).replace(/\s+/g, ' ').trim();
    if (!firstLine) return deterministicFallback;
    return buildFallbackGeneratedSubtitle(workflowLabel, firstLine);
}

function isGenericGeneratedSubtitle(value: string, workflowLabel: string | undefined): boolean {
    const withoutWorkflow = stripWorkflowPrefix(value, workflowLabel);
    return isGenericPrTitleText(withoutWorkflow);
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return promise;
    let timeout: ReturnType<typeof setTimeout> | null = null;
    const timeoutPromise = new Promise<never>((_, reject) => {
        timeout = setTimeout(() => reject(new Error(`${label} timed out after ${timeoutMs}ms`)), timeoutMs);
    });
    return Promise.race([promise, timeoutPromise]).finally(() => {
        if (timeout) clearTimeout(timeout);
    });
}

async function runWorktreeFreeTitleAnalysis(options: TitleAnalysisOptions): Promise<string> {
    const registry = AgentRegistry.getInstance();
    await registry.ensureInitialized();

    const resolution = await resolveLlmLabel(options.model);
    const agentAlias = resolution.agentAlias;
    const model = resolution.model;
    const agent = registry.getAgentByAlias(agentAlias);
    if (!agent) throw new Error(`Agent not found for alias: ${agentAlias}`);

    const repository = `${options.issueRef.repoOwner}/${options.issueRef.repoName}`;
    const result: AnalysisResult = await agent.analyze(options.prompt, {
        model,
        taskId: options.taskId,
        taskNumber: options.issueRef.number,
        prNumber: options.prNumber,
        executionType: options.executionType,
        correlationId: options.correlationId,
        repository,
        metadata: options.metadata,
        timeoutMs: options.timeoutMs,
        reasoningLevel: options.reasoningLevel,
        useConfiguredReasoningLevel: options.useConfiguredReasoningLevel,
    });

    if (!result.success) {
        throw new Error(result.error || 'Agent title analysis failed');
    }
    return result.response;
}

function runTitleAnalysis(options: {
    analysisOptions: TitleAnalysisOptionsWithoutWorktree;
    analysisRunner?: typeof runLightweightLLMAnalysis;
    worktreeInfo?: WorktreeInfo;
}): Promise<string> {
    if (options.analysisRunner) {
        return options.analysisRunner({
            ...options.analysisOptions,
            worktreePath: options.worktreeInfo?.worktreePath || '',
        });
    }
    if (options.worktreeInfo?.worktreePath) {
        return runLightweightLLMAnalysis({
            ...options.analysisOptions,
            worktreePath: options.worktreeInfo.worktreePath,
        });
    }
    return runWorktreeFreeTitleAnalysis({
        ...options.analysisOptions,
        worktreePath: '',
    });
}

export async function generateSummaryTitle(options: SummaryTitleOptions): Promise<string> {
    const { combinedCommentBody, titleContext, fallbackSubtitle, worktreeInfo, githubToken, pullRequestNumber, workflowLabel, repoOwner, repoName, correlationId, taskId, correlatedLogger } = options;
    const prTitle = stripStatusSlot(options.prTitle);
    const contextToSummarize = (titleContext !== undefined ? titleContext : combinedCommentBody || '').trim();
    const deterministicFallback = fallbackSubtitle || `Follow-up: PR #${pullRequestNumber}`;
    if (!contextToSummarize) {
        return deterministicFallback;
    }

    try {
        const workflowText = workflowLabel ? `${workflowLabel} workflow` : 'PR workflow';
        const prText = prTitle && !isGenericPrTitleText(prTitle) ? `PR #${pullRequestNumber}: ${prTitle}` : `PR #${pullRequestNumber}`;
        const summaryRequest = `Summarize this ${workflowText} as a concise task subtitle for ${prText}. Focus on the concrete action or discussion context, not the slash command itself.\n\nContext:\n${contextToSummarize}`;
        const summarizationSettings = await (options.summarizationSettingsLoader || loadSummarizationSettings)();
        const summarizationModel = summarizationSettings.agent_alias?.trim();
        if (!summarizationModel) {
            throw new Error('No summarization model configured for PR task title generation.');
        }
        const configuredModel = await resolveConfiguredModel(summarizationModel);
        const timeoutMs = options.titleGenerationTimeoutMs ?? TITLE_GENERATION_TIMEOUT_MS;
        const analysisOptions: TitleAnalysisOptionsWithoutWorktree = {
            prompt: `${summaryRequest}\n\nYour output must be ONLY the summary string itself, with no other text.`,
            model: configuredModel,
            correlationId,
            githubToken: githubToken.token,
            issueRef: { number: pullRequestNumber, repoOwner, repoName },
            taskId,
            prNumber: pullRequestNumber,
            executionType: 'title-generation',
            metadata: {
                taskKind: titleGenerationTaskKind(workflowLabel),
                configuredVia: 'summarization.agent_alias'
            },
            timeoutMs,
        };
        const titlePromise = runTitleAnalysis({
            analysisOptions,
            analysisRunner: options.analysisRunner,
            worktreeInfo,
        });
        const title = await withTimeout(titlePromise, timeoutMs, 'PR task title generation');
        const sanitizedTitle = sanitizeGeneratedSubtitle(title, deterministicFallback);
        if (isGenericGeneratedSubtitle(sanitizedTitle, workflowLabel)) {
            const fallbackFromContext = buildContextFallbackSubtitle(contextToSummarize, workflowLabel, deterministicFallback);
            correlatedLogger.warn({ taskId, summaryTitle: sanitizedTitle, fallbackSubtitle: fallbackFromContext }, 'Generated PR task subtitle was generic, falling back to context.');
            return fallbackFromContext;
        }
        correlatedLogger.info({ taskId, summaryTitle: sanitizedTitle }, 'Generated AI summary for PR task subtitle');
        return sanitizedTitle;
    } catch (summaryError) {
        correlatedLogger.warn({ taskId, error: (summaryError as Error).message }, 'Failed to generate AI summary, falling back to truncation.');
        if (contextToSummarize) return buildContextFallbackSubtitle(contextToSummarize, workflowLabel, deterministicFallback);
        return deterministicFallback;
    }
}

// Publication policy depends on the selected agent even when it has no executable model.
export async function resolveDefaultAgentSelection(registry: AgentRegistry, correlatedLogger: Logger) {
    try {
        const settings = await loadSettings();
        const alias = settings.default_agent_alias as string | undefined;
        const agent = alias ? registry.getAgentByAlias(alias) : undefined;
        if (alias && agent?.config.enabled) return { agent, alias, configured: true };
    } catch (settingsError) {
        correlatedLogger.debug({ error: (settingsError as Error).message }, 'Failed to load default agent from settings');
    }
    const agent = registry.getDefaultAgent();
    return agent ? { agent, alias: agent.config.alias, configured: false } : undefined;
}

export async function resolveDefaultAgentAndModel(
    registry: AgentRegistry,
    correlatedLogger: Logger
): Promise<{ resolvedAlias: string; resolvedModel: string }> {
    const selection = await resolveDefaultAgentSelection(registry, correlatedLogger);
    const resolvedAlias = selection?.alias;
    const resolvedModel = selection?.agent.config.defaultModel;
    if (!resolvedAlias || !resolvedModel) throw new NoDefaultModelConfiguredError();
    if (selection.configured) {
        correlatedLogger.debug({ configuredDefaultAgent: resolvedAlias, defaultModel: resolvedModel }, 'Using default agent from settings');
    } else {
        correlatedLogger.debug({ fallbackAgent: resolvedAlias, fallbackModel: resolvedModel }, 'Using fallback default agent');
    }
    return { resolvedAlias, resolvedModel };
}

export async function resolvePRCommentModelName(llm: string | null | undefined, correlatedLogger: Logger = NOOP_LOGGER): Promise<string> {
    let modelName: string | null = null;
    if (llm) {
        try {
            modelName = (await resolveLlmLabel(llm)).model;
        } catch (labelError) {
            correlatedLogger.warn({ llm, error: (labelError as Error).message }, 'Failed to resolve explicit LLM label for PR comment task state');
            modelName = llm;
        }
    } else {
        const registry = AgentRegistry.getInstance();
        await registry.ensureInitialized();
        modelName = (await resolveDefaultAgentAndModel(registry, correlatedLogger)).resolvedModel;
    }
    if (!modelName) throw new NoDefaultModelConfiguredError();
    return modelName;
}

/** The requested agent (direct or synthetic) and model a PR follow-up runs. */
export async function resolvePRCommentAgent(llm: string | null | undefined, correlatedLogger: Logger): Promise<{ agentAlias: string; model: string }> {
    const registry = AgentRegistry.getInstance();
    await registry.ensureInitialized();
    if (llm) {
        const resolution = await resolveLlmLabel(llm);
        return { agentAlias: resolution.agentAlias, model: resolution.model };
    }
    const { resolvedAlias, resolvedModel } = await resolveDefaultAgentAndModel(registry, correlatedLogger);
    return { agentAlias: resolvedAlias, model: resolvedModel };
}

export async function resolvePRCommentAdmissionAgent(
    llm: string | null | undefined, log: Logger, requests: ReadonlyArray<{ id: number; author: string }>,
    ultrafixMeta?: { pins?: import('@propr/shared').UltrafixPins },
): Promise<{ agentAlias: string; model: string }> {
    if (ultrafixMeta?.pins?.fixer) return ultrafixMeta.pins.fixer;
    try {
        return await resolvePRCommentAgent(llm, log);
    } catch (error) {
        await rejectUnresolvedPRCommentModel(error, requests);
        throw error;
    }
}

export async function resolvePRCommentRuntime(llm: string | null | undefined, correlatedLogger: Logger) {
    const { getAgentRuntime } = await import('@propr/core');
    try {
        const { agentAlias } = await resolvePRCommentAgent(llm, correlatedLogger);
        return getAgentRuntime(AgentRegistry.getInstance().getAgentByAlias(agentAlias)?.config);
    } catch (error) {
        // Jobs that need no agent can still pass the gate without a configured model.
        if (error instanceof NoDefaultModelConfiguredError) return getAgentRuntime();
        throw error;
    }
}

export interface AgentExecutionParams {
    llm: string | null | undefined;
    worktreePath: string;
    branchName: string;
    prompt: string;
    pullRequestNumber: number;
    repoOwner: string;
    repoName: string;
    taskId: string;
    stateManager: WorkerStateManager;
    correlatedLogger: Logger;
    githubToken: string;
    redisClient: Redis;
    reasoningLevel?: ReasoningLevel;
    repositoryWorkflow?: ResolvedRepositoryWorkflow;
    /** Only implementation follow-ups participate in repository workflow policy. */
    applyRepositoryWorkflow?: boolean;
    /** Allows the optional Dot image result on a follow-up whose effective policy enables image previews. */
    dotPreviewImageAllowed?: boolean;
    /** Extra durable sink for the started container's identity, beyond task state. */
    onContainerInfo?: (containerId: string, containerName: string) => Promise<void>;
    /** Library items for an implementation follow-up, resolved at launch. */
    extensions?: AgentExtensionRequest;
    /**
     * The runtime kind recorded for this launch (the follow-up handoff's). The
     * launch is refused if the resolved agent would run anywhere else, so the
     * recorded runtime is always the one liveness probes must ask.
     */
    expectedRuntime?: string;
    pinnedAgent?: import('@propr/shared').UltrafixAgentPin;
}


export async function resolveAndExecuteAgent(params: AgentExecutionParams): Promise<{ claudeResult: ClaudeCodeResponse; agentType: string }> {
    const { llm, worktreePath, branchName, prompt, pullRequestNumber, repoOwner, repoName, taskId, stateManager, correlatedLogger, githubToken, redisClient, reasoningLevel } = params;

    const registry = AgentRegistry.getInstance();
    const { agentAlias, model: modelToUse } = params.pinnedAgent ?? await resolvePRCommentAgent(llm, correlatedLogger);
    const agent = params.pinnedAgent
        ? (await import('./ultrafixPins.js')).requirePhysicalPin(params.pinnedAgent, registry)
        : registry.getAgentByAlias(agentAlias);

    if (!agent) {
        throw new Error(`Agent not found for alias: ${agentAlias}`);
    }
    if (params.expectedRuntime !== undefined) {
        const { resolveAgentRuntimeKind } = await import('@propr/core');
        const launchRuntime = resolveAgentRuntimeKind(agent.config);
        if (launchRuntime !== params.expectedRuntime) {
            throw new Error(`Agent ${agentAlias} would launch on runtime "${launchRuntime}", not the recorded "${params.expectedRuntime}"; the launch is refused`);
        }
    }

    correlatedLogger.info({
        agentAlias,
        agentType: agent.config.type,
        model: modelToUse,
        pullRequestNumber,
        reasoningLevel,
    }, 'Executing PR comment task with agent');

    const execute = async () => {
        // Only implementation follow-ups own this task; merge helpers may reuse a completed task id.
        if (params.applyRepositoryWorkflow) {
            await stateManager.updateTaskState(taskId, 'processing', {
                reason: 'PR execution routing resolved',
                historyMetadata: { model: modelToUse, executionRouting: { model: modelToUse, agentAlias } },
            });
        }
        // Workflow admission and the state write above can outlive a registry refresh.
        const executionAgent = params.pinnedAgent ? (await import('./ultrafixPins.js')).requirePhysicalPin(params.pinnedAgent, registry) : agent;
        return executionAgent.executeTask({
            worktreePath,
            issueRef: { number: pullRequestNumber, repoOwner, repoName },
            prompt,
            model: modelToUse,
            githubToken,
            branchName,
            onSessionId: createSessionIdCallbackForPR(taskId, { pullRequestNumber, repoOwner, repoName }, { llm: modelToUse, agentType: executionAgent.config.type, stateManager, correlatedLogger, redisClient }),
            onContainerId: async (containerId: string, containerName: string) => {
                await createContainerIdCallbackForPR(taskId, stateManager)(containerId, containerName);
                await params.onContainerInfo?.(containerId, containerName);
            },
            taskId,
            prNumber: pullRequestNumber,
            reasoningLevel,
            ...(executionAgent.config.type === 'dot' && params.applyRepositoryWorkflow && params.dotPreviewImageAllowed &&
                { dotPreviewImageAllowed: true }),
            ...(params.extensions ? { extensions: params.extensions } : {}),
        });
    };
    const agentResult = await (params.applyRepositoryWorkflow ? runRepositoryWorkflow({
        workflow: params.repositoryWorkflow, repoOwner, repoName, redisClient, taskId, stateManager, correlatedLogger,
    // Outside the workflow the agent still runs under the run's network policy (and its timeline record).
    }, execute) : runWithNetworkPolicy({ workflow: params.repositoryWorkflow, taskId, correlatedLogger }, execute));
    // One id for this execution, so the success path and a later failure handler record it once.
    agentResult.executionId ??= randomUUID();
    // Decline lines are taken out of the final message before any summary is chosen from it.
    const declined = extractDeclinedFindings(agentResult.summary);
    if (declined.reports.length > 0) agentResult.summary = declined.prose;
    // A `/validate` run's verdict lines are taken out the same way.
    const validated = extractValidatedFindings(agentResult.summary);
    if (validated.reports.length > 0) agentResult.summary = validated.prose;
    // Implementation follow-ups publish a summary and commit subject: one small call picks it.
    const published = params.applyRepositoryWorkflow
        ? await applyRunSummarySelection(agentResult, { taskId, issueRef: { number: pullRequestNumber, repoOwner, repoName }, prNumber: pullRequestNumber, commitSubject: {} })
        : agentResult;

    return {
        claudeResult: {
            ...agentResultToClaudeResponse(published), agentAlias: agent.config.alias,
            ...(declined.reports.length > 0 && { declinedFindings: declined.reports }),
            ...(validated.reports.length > 0 && { validatedFindings: validated.reports }),
        },
        agentType: agent.config.type,
    };
}
