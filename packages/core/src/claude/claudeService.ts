import { prepareAgentGitAccess } from '../agents/agentGitAccess.js';
import path from 'path';
import os from 'os';
import logger from '../utils/logger.js';
import { getDefaultModel, resolveModelAlias } from '../config/modelAliases.js';
import { AgentRegistry } from '../agents/AgentRegistry.js';
import type { AgentExecutionResult, AgentTerminationReason, AnalysisResult } from '../agents/types.js';
import { generateTaskImportPrompt, IssueRef, IssueDetails } from './prompts/promptGenerator.js';
import { runAgent } from '../agents/runtime/registry.js';
import { buildClaudeServiceRunSpec } from './claudeServiceRunSpec.js';
import {
    verifyWorktreeStructure,
    verifyWorktreePostExecution,
    setWorktreeOwnership,
    parseStreamJsonOutput,
    storePromptInRedis,
    buildClaudePrompt,
    UsageLimitError, ClaudeOutput, ConversationLogEntry, ClaudeOutputResult, TokenUsage
} from './claudeHelpers.js';
import { recordLLMMetrics } from '../utils/llmMetrics.js';
import { persistLlmLog, createLlmLogFromAnalysis } from '../utils/llmLogger.js';
import type { ExecutionType, ConversationStep } from '../utils/llmMetrics.types.js';
import { executeWithUsageTracking, type UsageTrackingMetrics } from '../agents/impl/utils/index.js';
import { readManagedAgentPin } from '../agents/managedAgentPin.js';
import { DEFAULT_AGENT_DOCKER_IMAGES, DEFAULT_AGENT_EXECUTION_TIMEOUT_MS } from '../agents/constants.js';
import type { DeclinedFindingReport, ReasoningLevel, ValidatedFindingReport } from '@propr/shared';
import { loadSummarizationSettings } from '../config/configManager.js';
import { resolveConfiguredModel } from '../config/configuredModel.js';
import { resolveAgentTerminationReason } from '../agents/termination.js';
import type { SyntheticRoutingSession } from '../services/syntheticRoutingService.js';
import type { RepositoryValidationResult } from '../workflow/repositoryValidationResult.js';
export { UsageLimitError, type IssueRef, type IssueDetails };

const CLAUDE_DOCKER_IMAGE = readManagedAgentPin()?.image ?? DEFAULT_AGENT_DOCKER_IMAGES.claude;
const CLAUDE_CONFIG_PATH: string = process.env.CLAUDE_CONFIG_PATH || path.join(os.homedir(), '.claude');
const CLAUDE_MAX_TURNS: number = parseInt(process.env.CLAUDE_MAX_TURNS || '1000', 10);
const CLAUDE_TIMEOUT_MS: number = parseInt(process.env.CLAUDE_TIMEOUT_MS || String(DEFAULT_AGENT_EXECUTION_TIMEOUT_MS), 10);

/** @deprecated Use AgentRegistry and Agent.executeTask() instead. */
export interface ExecuteClaudeCodeOptions {
    taskId?: string;
    worktreePath: string;
    issueRef: IssueRef;
    githubToken: string;
    customPrompt?: string;
    isRetry?: boolean;
    retryReason?: string;
    branchName?: string;
    modelName?: string;
    issueDetails?: IssueDetails;
    onSessionId?: (sessionId: string, conversationId?: string) => void;
    onContainerId?: (containerId: string, containerName: string) => void;
    systemPrompt?: string;
    tools?: string;
    timeoutMs?: number;
}

export interface ClaudeCodeResponse {
    /** Container-observed workflow validation report, independent of agent prose. */
    repositoryValidation?: string;
    /** Auto-applied Extension Library items the agent runtime could not apply (Markdown note). */
    extensionNotice?: string;
    /** Structured per-command outcome the `repositoryValidation` report is rendered from. */
    repositoryValidationResult?: RepositoryValidationResult;
    success: boolean;
    executionTime: number;
    output: ClaudeOutput | null;
    logs: string;
    exitCode?: number | null;
    rawOutput?: string;
    conversationLog?: ConversationLogEntry[];
    sessionId?: string | null;
    conversationId?: string;
    /**
     * Identifies this one agent execution for metrics: `recordLLMMetrics` records
     * an execution id at most once, so a failure path that records the same
     * result again does not count it twice.
     */
    executionId?: string;
    model?: string;
    /** Effective reasoning level passed to the agent runtime, when configured. */
    reasoningLevel?: ReasoningLevel;
    finalResult?: ClaudeOutputResult | null;
    modifiedFiles: string[];
    commitMessage: string | null;
    summary: string | null;
    /** Set when the small summary-selection call decided the published summary. */
    summarySelection?: 'selected' | 'none';
    /** Set when the summary-selection call judged the agent's last message to say work was still in progress. */
    unfinishedReason?: string;
    /** Imperative commit subject description from its own small call (no type prefix); absent when generation failed. */
    commitSubject?: string;
    /** Alias of the agent that ran, for the commit's `ProPR-Agent` trailer. */
    agentAlias?: string;
    /** `PROPR_DECLINED:` lines taken out of the agent's final message, not yet checked against the selection. */
    declinedFindings?: DeclinedFindingReport[];
    /** `/validate` verdict lines (`PROPR_VALIDATED:`) taken out of the final message; validated by the host. */
    validatedFindings?: ValidatedFindingReport[];
    prompt?: string;
    error?: string;
    terminationReason?: AgentTerminationReason;
    tokenUsage?: TokenUsage;
    /** Actual provider-reported cost in USD, when the agent reported one. */
    providerCostUsd?: number;
    usageMetrics?: UsageTrackingMetrics | null;
    /** What the agent's sandbox consumed (wall time, CPU, memory, compute cost). */
    computeUsage?: AgentExecutionResult['computeUsage'];
}

export interface GenerateTaskSummaryOptions {
    summaryRequest: string;
    worktreePath: string;
    githubToken: string;
    issueRef: IssueRef;
    correlationId: string;
    modelAlias?: string;
}

export interface RunLightweightLLMAnalysisOptions {
    prompt: string;
    model: string;
    correlationId: string;
    worktreePath: string;
    githubToken: string;
    issueRef: IssueRef;
    taskId?: string;
    prNumber?: number;
    executionType?: ExecutionType;
    metadata?: Record<string, unknown>;
    timeoutMs?: number;
    reasoningLevel?: ReasoningLevel;
    /** Whether an omitted reasoning level may inherit the configured per-model/global levels. Defaults to false. */
    useConfiguredReasoningLevel?: boolean;
    /** Preselected call-scoped route used by context-sensitive callers. */
    routingSession?: SyntheticRoutingSession;
    /** Reviewers must not silently fall back to some other agent. */
    requireAgent?: boolean;
    /** Report the successful physical model(s), not the requested virtual route. */
    onPhysicalModels?: (models: readonly string[]) => void;
}

/** @deprecated Use AgentRegistry.getDefaultAgent().executeTask() instead. */
export async function executeClaudeCode(options: ExecuteClaudeCodeOptions): Promise<ClaudeCodeResponse> {
    const { worktreePath, issueRef, githubToken, customPrompt, isRetry = false, retryReason, branchName, modelName, issueDetails, onSessionId, onContainerId, timeoutMs } = options;
    const startTime = Date.now();

    const repo = `${issueRef.repoOwner}/${issueRef.repoName}`;
    logger.info({ issueNumber: issueRef.number, repository: repo, worktreePath, isRetry },
        isRetry ? 'Starting Claude Code execution (RETRY)' : 'Starting Claude Code execution');

    try {
        const prompt = buildClaudePrompt({ customPrompt, issueRef, branchName, modelName, issueDetails, isRetry, retryReason });
        await setWorktreeOwnership(worktreePath, issueRef.number);
        const worktreeGitContent = verifyWorktreeStructure(worktreePath, issueRef.number);

        const access = await prepareAgentGitAccess({ worktreePath, githubToken, issueRef, prompt, taskId: options.taskId });
        const runSpec = buildClaudeServiceRunSpec({
            taskId: options.taskId, worktreePath, githubToken: access.githubToken, gitMountArgs: access.gitMountArgs, prompt, modelName, issueNumber: issueRef.number,
            CLAUDE_DOCKER_IMAGE, CLAUDE_CONFIG_PATH, CLAUDE_MAX_TURNS,
            systemPrompt: options.systemPrompt, tools: options.tools, agentAlias: 'claude'
        });
        const { result, usageMetrics } = await executeWithUsageTracking(
            'claude',
            async () => runAgent(null, runSpec, {
                timeout: timeoutMs ?? CLAUDE_TIMEOUT_MS,
                cwd: worktreePath, taskId: options.taskId,
                onSessionId,
                onContainerId,
                worktreePath,
                stdinData: prompt, // Always pass prompt via stdin
                preserveOutputOnTimeout: true,
                model: modelName,
                // No registered direct agent runs here (ENV-configured Claude, used only
                // when the requested alias is not registered): global admission limit only.
                agentAdmissionExemption: 'legacy-claude-analysis',
            })
        );

        const executionTime = Date.now() - startTime;
        logger.info({ issueNumber: issueRef.number, executionTime, exitCode: result.exitCode }, 'Claude Code execution completed');

        const claudeOutput = parseStreamJsonOutput(result);
        const terminationReason = resolveAgentTerminationReason({
            timedOut: result.timedOut,
            costCapExceeded: result.costCapExceeded,
            watchdogTrip: result.watchdogTrip,
            subtype: claudeOutput.finalResult?.subtype,
            error: result.stderr
        });
        const response: ClaudeCodeResponse = {
            success: claudeOutput.success && !terminationReason,
            executionTime,
            output: claudeOutput,
            logs: result.stderr || '',
            exitCode: result.exitCode,
            rawOutput: result.stdout,
            conversationLog: claudeOutput.conversationLog || [],
            sessionId: claudeOutput.sessionId,
            conversationId: claudeOutput.conversationId,
            model: claudeOutput.model || process.env.CLAUDE_MODEL || getDefaultModel() || (() => {
                logger.error('No default model configured - using sentinel value "unconfigured". Configure an AI agent with a default model in the dashboard.');
                return 'unconfigured';
            })(),
            finalResult: claudeOutput.finalResult,
            modifiedFiles: [],
            commitMessage: null,
            summary: claudeOutput.finalResult?.result || null,
            error: terminationReason ? result.stderr : undefined,
            terminationReason,
            prompt: prompt,
            tokenUsage: claudeOutput.tokenUsage,
            usageMetrics, ...(result.computeUsage && { computeUsage: result.computeUsage })
        };

        await storePromptInRedis({ claudeOutput, prompt, issueRef, model: response.model!, isRetry, retryReason });

        if (!response.success) {
            logger.error({ issueNumber: issueRef.number, exitCode: result.exitCode }, 'Claude Code execution failed');
        } else {
            logger.info({ issueNumber: issueRef.number, model: response.model }, 'Claude Code execution succeeded');
            verifyWorktreePostExecution(worktreePath, issueRef.number, worktreeGitContent);
        }

        return response;
    } catch (error) {
        if (error instanceof UsageLimitError) {
            throw error;
        }

        const executionTime = Date.now() - startTime;
        const err = error as Error;
        logger.error({ issueNumber: issueRef.number, executionTime, error: err.message }, 'Error during Claude Code execution');
        return {
            success: false, error: err.message, executionTime, output: null,
            logs: (error as { stderr?: string }).stderr || err.message,
            modifiedFiles: [], commitMessage: null, summary: null
        };
    }
}

const LIGHTWEIGHT_SYSTEM_PROMPT = 'You are a helpful assistant.';
const LIGHTWEIGHT_TOOLS = '';

export async function generateTaskSummary(options: GenerateTaskSummaryOptions): Promise<string> {
    const { summaryRequest, worktreePath, githubToken, issueRef, correlationId, modelAlias } = options;
    const correlatedLogger = logger.withCorrelation(correlationId);
    const summarizationSettings = await loadSummarizationSettings();
    const configuredModel = modelAlias?.trim() || summarizationSettings.agent_alias?.trim();
    if (!configuredModel) {
        throw new Error('No summarization model configured for task summary generation.');
    }
    const model = await resolveConfiguredModel(configuredModel);
    correlatedLogger.info({ model, issueRef: issueRef.number }, 'Generating task summary');
    const summaryPrompt = `Please provide a one-sentence summary for the following request, focusing on the main action. Your output must be ONLY the summary string itself, with no other text.\n\nREQUEST:\n${summaryRequest}\n\nCRITICAL: Do not modify any files. Do not run any commands. Only output the summary.`;

    try {
        const rawSummary = await runLightweightLLMAnalysis({
            prompt: summaryPrompt,
            model,
            correlationId,
            worktreePath,
            githubToken,
            issueRef,
            executionType: 'title-generation',
        });
        const summary = rawSummary.split('\n')[0].replace(/^#+\s*/, '').replace(/^"|"$/g, '').trim();
        if (!summary) throw new Error('Task summary generation returned an empty response.');
        correlatedLogger.info({ summary, model }, 'Successfully generated task summary');
        return summary;
    } catch (error) {
        const err = error as Error;
        correlatedLogger.error({ error: err.message, model }, 'Failed to generate task summary');
        throw error;
    }
}

export { buildClaudeDockerImage } from './docker/dockerExecutor.js';

export { generateTaskImportPrompt };

interface ParsedModelInfo {
    agentAlias?: string;
    modelOverride?: string;
    effectiveModel: string;
}

function parseAgentModelFormat(model: string, correlatedLogger: ReturnType<typeof logger.withCorrelation>): ParsedModelInfo {
    if (model && model.includes(':')) {
        const parts = model.split(':');
        const agentAlias = parts[0];
        const modelOverride = parts.slice(1).join(':');
        correlatedLogger.info({ model, agentAlias, modelOverride }, 'Parsed agent:model format');
        return { agentAlias, modelOverride, effectiveModel: modelOverride };
    }
    return { effectiveModel: model };
}

function buildLlmMetricsPayload(claudeResult: ClaudeCodeResponse, fallbackModel: string) {
    return {
        model: claudeResult.model ?? fallbackModel,
        success: claudeResult.success,
        executionTime: claudeResult.executionTime,
        sessionId: claudeResult.sessionId,
        conversationId: claudeResult.conversationId,
        conversationLog: claudeResult.conversationLog as unknown as ConversationStep[],
        tokenUsage: claudeResult.tokenUsage, computeUsage: claudeResult.computeUsage,
        finalResult: claudeResult.finalResult ? {
            num_turns: claudeResult.conversationLog?.length ?? 0,
            cost_usd: undefined
        } : null,
        error: claudeResult.error
    };
}

function mapUsageMetrics(usageMetrics: UsageTrackingMetrics | null | undefined) {
    if (!usageMetrics) return undefined;
    return {
        preCall: usageMetrics.preCall,
        postCall: usageMetrics.postCall,
        delta: usageMetrics.delta,
        records: usageMetrics.records,
        timestamp: usageMetrics.timestamp,
        agent: usageMetrics.agent
    };
}

interface AgentExecutionParams {
    agentAlias: string;
    modelOverride?: string;
    prompt: string;
    taskId?: string;
    taskNumber?: number;
    prNumber?: number;
    executionType?: string;
    correlationId?: string;
    repository?: string;
    metadata?: Record<string, unknown>;
    timeoutMs?: number;
    reasoningLevel?: ReasoningLevel;
    useConfiguredReasoningLevel?: boolean;
    correlatedLogger: ReturnType<typeof logger.withCorrelation>;
    routingSession?: SyntheticRoutingSession;
}

async function tryExecuteWithAgent(params: AgentExecutionParams): Promise<AnalysisResult | null> {
    const { agentAlias, modelOverride, prompt, taskId, taskNumber, prNumber, executionType, correlationId, repository, metadata, timeoutMs, reasoningLevel, useConfiguredReasoningLevel, correlatedLogger, routingSession } = params;
    const registry = AgentRegistry.getInstance();
    await registry.ensureInitialized();

    const agent = registry.getAgentByAlias(agentAlias);
    if (!agent) {
        correlatedLogger.warn({ agentAlias }, 'Agent not found, falling back to default execution');
        return null;
    }

    const resolvedModel = modelOverride ? resolveModelAlias(modelOverride) : agent.config.defaultModel;
    correlatedLogger.info({ agentAlias, resolvedModel, taskId, executionType }, 'Using agent-specific lightweight LLM analysis');
    const analyzeOptions = { model: resolvedModel, taskId, taskNumber, prNumber, executionType, correlationId, repository, metadata, timeoutMs, reasoningLevel, useConfiguredReasoningLevel };
    return routingSession
        ? await routingSession.analyze(prompt, analyzeOptions)
        : await agent.analyze(prompt, analyzeOptions);
}

function buildWorkRef(opts: {
    executionType: string;
    taskId?: string;
    prNumber?: number;
    issueRef?: IssueRef;
    repository?: string;
}): Record<string, unknown> {
    const isPlan = opts.executionType === 'plan-generation' || opts.executionType === 'plan-refinement';
    const taskNumber = isPlan ? undefined : opts.issueRef?.number;
    return {
        workType: isPlan ? 'plan' : (opts.taskId || taskNumber) ? 'task' : 'repository',
        taskId: isPlan ? undefined : opts.taskId,
        taskNumber,
        prNumber: isPlan ? undefined : opts.prNumber,
        planDraftId: isPlan ? opts.taskId : undefined,
        workRepository: opts.repository,
    };
}

async function executeClaudeAnalysis(
    options: RunLightweightLLMAnalysisOptions,
    resolvedModel: string,
    correlatedLogger: ReturnType<typeof logger.withCorrelation>
): Promise<string> {
    const { prompt, correlationId, worktreePath, githubToken, issueRef, taskId, prNumber, executionType = 'other', model, timeoutMs } = options;

    const claudeResult = await executeClaudeCode({
        worktreePath, issueRef, githubToken, taskId,
        customPrompt: `${prompt}\n\nCRITICAL: Do not modify any files. Do not run any commands. Only provide direct output.`,
        branchName: 'analysis-generation',
        modelName: resolvedModel,
        systemPrompt: LIGHTWEIGHT_SYSTEM_PROMPT,
        tools: LIGHTWEIGHT_TOOLS,
        timeoutMs,
    });

    await recordLLMMetrics(buildLlmMetricsPayload(claudeResult, resolvedModel), issueRef, { correlationId, taskId, executionType, reasoningLevel: claudeResult.reasoningLevel });

    const repository = issueRef ? `${issueRef.repoOwner}/${issueRef.repoName}` : undefined;
    await persistLlmLog(createLlmLogFromAnalysis({
        executionType,
        modelUsed: claudeResult.model ?? resolvedModel,
        executionTimeMs: claudeResult.executionTime,
        success: claudeResult.success,
        tokenUsage: claudeResult.tokenUsage,
        error: claudeResult.error,
        sessionId: claudeResult.sessionId ?? undefined,
        correlationId, draftId: taskId, repository,
        agentAlias: 'claude',
        usageMetrics: mapUsageMetrics(claudeResult.usageMetrics),
        usageMetricRecords: claudeResult.usageMetrics?.records,
        workRef: buildWorkRef({ executionType, taskId, prNumber, issueRef, repository }),
    }));

    const analysisText = (claudeResult.finalResult?.result || claudeResult.summary)?.trim();
    if (analysisText) {
        correlatedLogger.info({ model, responseLength: analysisText.length, exitCode: claudeResult.exitCode }, 'Lightweight LLM analysis completed via Docker');
        return analysisText;
    }

    correlatedLogger.error({ exitCode: claudeResult.exitCode, rawOutputLength: claudeResult.rawOutput?.length }, 'Claude execution did not produce valid result');
    throw new Error(`Invalid analysis response from Claude execution: ${claudeResult.error || 'No result returned'}`);
}

export async function runLightweightLLMAnalysis(options: RunLightweightLLMAnalysisOptions): Promise<string> {
    const { prompt, model, correlationId, taskId, prNumber, issueRef, executionType = 'other', metadata, timeoutMs, reasoningLevel, useConfiguredReasoningLevel, routingSession } = options;
    const correlatedLogger = logger.withCorrelation(correlationId);

    const { agentAlias, modelOverride, effectiveModel } = parseAgentModelFormat(model, correlatedLogger);

    if (agentAlias) {
        try {
            const repository = issueRef ? `${issueRef.repoOwner}/${issueRef.repoName}` : undefined;
            const taskNumber = issueRef?.number;
            // Pass all logging fields to agent - agent handles persistence internally
            const analysisResult = await tryExecuteWithAgent({
                agentAlias, modelOverride, prompt, taskId, taskNumber, prNumber, executionType,
                correlationId, repository, metadata, timeoutMs, reasoningLevel, useConfiguredReasoningLevel, correlatedLogger, routingSession
            });
            if (analysisResult !== null) {
                if (!analysisResult.success) {
                    throw new Error(analysisResult.error || 'Agent analysis failed');
                }
                if (options.onPhysicalModels) {
                    const actual = analysisResult.modelUsed?.trim();
                    options.onPhysicalModels(routingSession ? routingSession.successfulModels : actual
                        ? [actual.startsWith(agentAlias + ':') ? actual : `${agentAlias}:${actual}`] : []);
                }
                correlatedLogger.info({ agentAlias, model: analysisResult.modelUsed, responseLength: analysisResult.response.length }, 'Agent analysis completed');
                return analysisResult.response;
            }
        } catch (agentError) {
            const err = agentError as Error;
            correlatedLogger.error({ error: err.message, agentAlias }, 'Agent execution failed');
            throw new Error(`Agent '${agentAlias}' failed: ${err.message}`);
        }
    }

    if (options.requireAgent) throw new Error('Configured reviewer agent is unavailable');
    const resolvedModel = resolveModelAlias(effectiveModel);
    correlatedLogger.info({ model, resolvedModel }, 'Running lightweight LLM analysis via Docker...');

    try {
        return await executeClaudeAnalysis(options, resolvedModel, correlatedLogger);
    } catch (error) {
        const err = error as Error;
        correlatedLogger.error({ error: err.message, model }, 'Lightweight LLM analysis failed');
        throw error;
    }
}
