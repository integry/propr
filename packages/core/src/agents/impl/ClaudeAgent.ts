import { claude56MinimumVersion, configuredClaudeCliVersion, meetsClaudeCliMinimum } from '@propr/shared';
import { verifiedLocalCliVersion } from '../localCatalogImage.js';
import { executeWithExtensions, isExtensionAgentLaunch } from '../../extensions/extensionLaunch.js';
import { prepareAgentGitAccess, prepareAnalysisGitAccess } from '../agentGitAccess.js';
/** Claude Agent Implementation. */

import logger from '../../utils/logger.js';
import { isAgentCapacityError } from '../agentCapacity.js';
import { noteClaudeRunAuthOutcome, withClaudeRunLogin } from '../credentials/agentAuthFailures.js';
import {
    Agent,
    AgentConfig,
    AgentTaskOptions,
    AgentExecutionResult,
    AnalysisResult,
    AnalyzeOptions
} from '../types.js';
import { assertNativeGoalRuntime, resolveNativeGoalLaunch, runAgent } from '../runtime/registry.js';
import { agentDockerImageExists } from '../../claude/docker/dockerImagePresence.js';
import {
    verifyWorktreeStructure,
    verifyWorktreePostExecution,
    setWorktreeOwnership,
    parseStreamJsonOutput,
    storePromptInRedis,
    buildClaudePrompt,
    UsageLimitError,
    type ClaudeOutput
} from '../../claude/claudeHelpers.js';
import { randomUUID } from 'node:crypto';
import { NoDefaultModelConfiguredError } from '../../config/modelAliases.js';
import {
    assertReasoningLevelCliVersionSupported,
    resolveConfigPath,
    loadModelReasoningLevel,
    resolveAgentModelReasoningLevel,
    resolveClaudeReasoningLevel,
    type ClaudeRuntimeReasoningLevel,
    type ModelReasoningLevel
} from '../../config/configManager.js';
import { AGENT_DEFAULT_VERSIONS } from '../version/types.js';
import { DEFAULT_AGENT_EXECUTION_TIMEOUT_MS } from '../constants.js';
import { persistLlmLog, createLlmLogFromAnalysis, buildTaskWorkRef, buildAnalysisWorkRef, formatUsageMetrics, resolveTaskLogAttribution } from '../../utils/llmLogger.js';
import { failedExecutionResult, usageLimitExecutionResult, recordUnreturnedFailedExecution, persistFailedExecutionLog } from './utils/failedAgentExecution.js';
import { processDockerResult, buildDockerArgs, buildClaudeRunSpec, getCorrectedTokenUsage, ensurePromptInConversationLog, executeWithUsageTracking, attachComputeUsage, getClaudeAnalysisText, buildAnalysisSafetySuffix, analysisReasoningLevelField, type PersistLogsParams } from './utils/index.js';
import type { ExecutionType } from '../../utils/llmMetrics.types.js';
import { assertToolPolicySupported, claudeToolPolicyArgs } from '../agentToolPolicy.js';
import {
    claudeSessionTranscriptExists,
    claudeSessionTranscriptPath,
    executeClaudeNativeGoal,
} from './claudeNativeGoal.js';
import { createOperatorQuestionExchange, removeOperatorQuestionExchange } from './claudeOperatorQuestions.js';
import { runClaudeRemoteGoalAttempt } from './claudeRemoteGoalAttempt.js';
import { boundGoalQuestionMaxWaitMs, loadGoalQuestionMaxWaitMs } from '../../config/goalQuestionSettings.js';
import type { OperatorQuestionLaunch } from './utils/operatorQuestionMcpServer.js';

export { UsageLimitError };

function resolveClaudeAnalysisWorkspace(
    readOnlyWorkspacePath: string | undefined,
    allowReadOnlyCommands: boolean
): { path: string; kind: 'repository' | 'scratch'; tools: string; readOnly: boolean; repositoryInspection: boolean } {
    if (!readOnlyWorkspacePath) {
        return { path: '/tmp/claude-analysis', kind: 'scratch', tools: '', readOnly: false, repositoryInspection: false };
    }
    return {
        path: readOnlyWorkspacePath,
        kind: 'repository',
        tools: '',
        readOnly: true,
        repositoryInspection: allowReadOnlyCommands,
    };
}

const DEFAULT_CLAUDE_MAX_TURNS = 1000;
const ANALYSIS_AGENT_TANK_TIMEOUT_MS = parseInt(process.env.ANALYSIS_AGENT_TANK_TIMEOUT_MS || '2000', 10);

type AnalysisOutcome = { isSuccess: true } | { isSuccess: false; errorDetail: string };

/**
 * Decides whether a parsed agent result represents a successful analysis.
 *
 * A result line flagged with is_error (e.g. an API 400 such as "Prompt is too long")
 * still carries text in `result`. It must be treated as a failure so retry/fallback logic
 * can act, instead of handing the error string back as a "successful" analysis that
 * downstream JSON parsing then silently rejects.
 */
export function resolveAnalysisOutcome(claudeOutput: ClaudeOutput, stderr: string): AnalysisOutcome {
    const finalResult = claudeOutput.finalResult;
    if (finalResult?.is_error !== true && (finalResult?.result || claudeOutput.success)) {
        return { isSuccess: true };
    }
    const errorDetail = finalResult?.is_error && finalResult.result
        ? finalResult.result
        : (stderr || 'No result returned');
    return { isSuccess: false, errorDetail };
}

/** Logs when the answer came from several messages rather than the final one. */
function warnIfAnswerContinued(claudeOutput: ClaudeOutput, analysisText: string, context: { agentAlias: string; model: string }): void {
    const resultLength = (claudeOutput.finalResult?.result || '').trim().length;
    if (resultLength > 0 && analysisText.length > resultLength) {
        logger.warn({ ...context, resultLength, responseLength: analysisText.length },
            'Claude continued its answer across messages; using the whole answer rather than the final message');
    }
}

export class ClaudeAgent implements Agent {
    readonly config: AgentConfig;
    readonly goalCapable = true;
    /** analyze() honours readOnlyWorkspacePath with runtime-enforced read-only repository tools. */
    readonly readOnlyRepositoryInspection = true;
    private readonly maxTurns: number;
    private readonly timeoutMs: number;

    constructor(config: AgentConfig) {
        this.config = config;
        this.maxTurns = parseInt(process.env.CLAUDE_MAX_TURNS || String(DEFAULT_CLAUDE_MAX_TURNS), 10);
        this.timeoutMs = parseInt(process.env.CLAUDE_TIMEOUT_MS || String(DEFAULT_AGENT_EXECUTION_TIMEOUT_MS), 10);
    }

    async verifiedCliVersionForModel(model: string | undefined): Promise<string | undefined> {
        const minimum = claude56MinimumVersion(model);
        if (!minimum) return;
        const requireMinimum = (version: string | undefined) => {
            if (meetsClaudeCliMinimum(version, minimum) === false) {
                throw new Error(`Claude Opus and Sonnet 5.6 require Claude Code ${minimum} or newer; this agent is configured for or running ${version}. Upgrade its CLI/image or select a 5.5 model.`);
            }
        };
        // A saved explicit choice remains intact, including after a downgrade, but
        // never launch it on a known-incompatible pin or an older active image.
        requireMinimum(configuredClaudeCliVersion(this.config));
        const active = await verifiedLocalCliVersion(this.config);
        requireMinimum(active);
        return active;
    }

    /** Executes a task that modifies files in the worktree. */
    async executeTask(options: AgentTaskOptions): Promise<AgentExecutionResult> {
        await this.verifiedCliVersionForModel(options.model || this.config.defaultModel);
        const { result, login } = await withClaudeRunLogin(this.config,
            () => executeWithExtensions(this.config, options, prepared => this.executeTaskWithoutExtensions(prepared)));
        await noteClaudeRunAuthOutcome(this.config, result, login);
        return result;
    }

    private async executeTaskWithoutExtensions(options: AgentTaskOptions): Promise<AgentExecutionResult> {
        const {
            worktreePath, issueRef, prompt: customPrompt, model, systemPrompt,
            isRetry = false, retryReason, branchName, issueDetails,
            onSessionId, onContainerId, tools, environment, taskId, prNumber, reasoningLevel,
            executionMode = 'task', metadata, toolPolicy
        } = options;

        const startTime = Date.now();
        const effectiveModel = model || this.config.defaultModel;
        if (!effectiveModel) throw new NoDefaultModelConfiguredError();
        let effectiveReasoningLevel: ClaudeRuntimeReasoningLevel | '' = '';
        const repo = `${issueRef.repoOwner}/${issueRef.repoName}`;

        logger.info({
            issueNumber: issueRef.number, repository: repo, worktreePath,
            dockerImage: this.config.dockerImage, agentAlias: this.config.alias, isRetry, retryReason
        }, isRetry ? 'Starting Claude agent execution (RETRY)...' : 'Starting Claude agent execution...');

        assertToolPolicySupported(options);
        if (executionMode === 'goal') return this.executeNativeGoal(options, effectiveModel);

        let prompt: string | undefined;
        // What the run produced before a later step threw, and whether its log row exists.
        let completed: AgentExecutionResult | undefined;
        let logsPersisted = false;
        try {
            prompt = buildClaudePrompt({
                customPrompt, issueRef, branchName, modelName: effectiveModel, issueDetails, isRetry, retryReason
            });

            await setWorktreeOwnership(worktreePath, issueRef.number);
            const worktreeGitContent = verifyWorktreeStructure(worktreePath, issueRef.number);

            effectiveReasoningLevel = await this.resolveEffectiveReasoningLevel(reasoningLevel, effectiveModel);
            const { githubToken, gitMountArgs } = await prepareAgentGitAccess(options);
            const runSpec = buildClaudeRunSpec(this.config, options.maxTurns ?? this.maxTurns, {
                worktreePath, githubToken, gitMountArgs, modelName: effectiveModel, issueNumber: issueRef.number,
                systemPrompt, tools, environment, taskId, toolPolicy,
                reasoningLevel: effectiveReasoningLevel
            });

            const { result, usageMetrics } = await executeWithUsageTracking(
                'claude',
                async () => runAgent(this.config, runSpec, { agentAlias: this.config.alias, extensionAgentLaunch: isExtensionAgentLaunch(options), diagnostics: { provider: this.config.type, agent: this.config.id, configPath: this.config.configPath, credentials: this.config.envVars },
                    timeout: this.timeoutMs, cwd: worktreePath, onSessionId, onContainerId,
                    worktreePath, stdinData: prompt, taskId,
                    streamToRedis: true, preserveOutputOnTimeout: true, model: effectiveModel,
                    ...(toolPolicy && { extraEnvVars: claudeToolPolicyArgs(toolPolicy).env })
                }),
                { alias: this.config.alias }
            );

            const executionTime = Date.now() - startTime;

            logger.info({
                issueNumber: issueRef.number, repository: repo, executionTime,
                outputLength: result.stdout?.length || 0, success: result.exitCode === 0,
                exitCode: result.exitCode, agentAlias: this.config.alias
            }, 'Claude agent execution completed');

            const { response, correctedTokenUsage, modelUsed } = processDockerResult(result, prompt, effectiveModel, executionTime);
            if (effectiveReasoningLevel) response.reasoningLevel = effectiveReasoningLevel;
            completed = response;

            await this.persistExecutionLogs({
                result, prompt, issueRef, modelUsed, isRetry, retryReason,
                executionTime, correctedTokenUsage, taskId, prNumber,
                reasoningLevel: effectiveReasoningLevel || undefined, usageMetrics, metadata
            });
            logsPersisted = true;

            if (!response.success) {
                logger.error({ issueNumber: issueRef.number, exitCode: result.exitCode, stderr: result.stderr, agentAlias: this.config.alias }, 'Claude agent execution failed');
            } else {
                logger.info({ issueNumber: issueRef.number, model: modelUsed, agentAlias: this.config.alias }, 'Claude agent execution succeeded');
                verifyWorktreePostExecution(worktreePath, issueRef.number, worktreeGitContent);
            }

            if (usageMetrics) response.usageMetrics = usageMetrics;
            attachComputeUsage(response, result);
            return response;
        } catch (error) {
            // A capacity wait is not a provider failure: the job defers or reports the wait.
            if (isAgentCapacityError(error)) throw error;
            const executionTime = Date.now() - startTime;
            const level = effectiveReasoningLevel || undefined;
            if (error instanceof UsageLimitError) {
                // Nothing downstream receives a result for a thrown usage limit, so the
                // turns spent before it are recorded here, once, before the requeue.
                await recordUnreturnedFailedExecution(usageLimitExecutionResult(error, {
                    prompt, model: effectiveModel, executionTimeMs: executionTime, reasoningLevel: level,
                }), options, this.config.alias);
                throw error;
            }

            logger.error({
                issueNumber: issueRef.number, repository: repo, executionTime,
                error: (error as Error).message, agentAlias: this.config.alias
            }, 'Error during Claude agent execution');

            const failed = failedExecutionResult(error as Error, {
                completed, model: this.config.defaultModel || 'unknown', executionTimeMs: executionTime, reasoningLevel: level,
            });
            // The caller records the returned result; its execution id keeps that to one row.
            if (!logsPersisted) await persistFailedExecutionLog(failed, options, this.config.alias);
            return failed;
        }
    }

    /**
     * The `ask_operator` exchange of a goal attempt whose control can record
     * blockers. A question waits at most the instance setting, bounded by this
     * agent's own deadline.
     */
    private async prepareOperatorQuestions(options: AgentTaskOptions): Promise<OperatorQuestionLaunch | undefined> {
        if (!options.goalControl?.reportBlocker || !options.goalControl.resolveBlocker) return undefined;
        try {
            const maxWaitMs = boundGoalQuestionMaxWaitMs(await loadGoalQuestionMaxWaitMs(), this.timeoutMs);
            return await createOperatorQuestionExchange(maxWaitMs);
        } catch (error) {
            // The goal still runs; it only cannot ask the operator.
            logger.warn({ taskId: options.taskId, error: (error as Error).message }, 'Could not prepare the operator question tool for a Claude goal');
            return undefined;
        }
    }

    /**
     * Runs one attempt of a native `/goal` session. Claude owns the goal loop
     * through its Stop hook; ProPR steers input, checkpoints, and stops over
     * the session's stream-json stdin and resumes the exact session later.
     */
    private async executeNativeGoal(options: AgentTaskOptions, model: string): Promise<AgentExecutionResult> {
        const { worktreePath, issueRef, systemPrompt, tools, environment, taskId, reasoningLevel, resumeSessionId } = options;
        const startTime = Date.now();
        try {
            const { runner: admissionRunner, remote } = resolveNativeGoalLaunch(this.config);
            const goalConfig = { ...this.config, runtime: admissionRunner.id };
            await setWorktreeOwnership(worktreePath, issueRef.number, {
                protectGitMetadata: environment?.PROPR_GOAL_LAUNCH_STRATEGY === 'direct',
            });
            const worktreeGitContent = verifyWorktreeStructure(worktreePath, issueRef.number);
            const effectiveReasoningLevel = await this.resolveEffectiveReasoningLevel(reasoningLevel, model);
            const sessionId = resumeSessionId ?? randomUUID();
            const transcriptPath = claudeSessionTranscriptPath(resolveConfigPath(this.config.configPath), sessionId);
            // An identity persisted before the provider wrote its first
            // transcript record has nothing to resume; start it under that id.
            const resumable = Boolean(resumeSessionId) && await claudeSessionTranscriptExists(transcriptPath);
            if (remote) return await runClaudeRemoteGoalAttempt(options, { config: goalConfig, maxTurns: this.maxTurns, timeoutMs: this.timeoutMs, model, sessionId, transcriptPath, resumable, effectiveReasoningLevel, worktreeGitContent });
            const operatorQuestions = await this.prepareOperatorQuestions(options);
            // The attempt binds the question launch to its own deadline before building the container.
            const buildGoalDockerArgs = async (boundQuestions?: OperatorQuestionLaunch) => {
                assertNativeGoalRuntime(goalConfig);
                const { githubToken, gitMountArgs } = await prepareAgentGitAccess(options);
                return buildDockerArgs(this.config, this.maxTurns, {
                    worktreePath, githubToken, gitMountArgs, modelName: model, issueNumber: issueRef.number,
                    systemPrompt, tools, environment, taskId,
                    reasoningLevel: effectiveReasoningLevel, executionMode: 'goal',
                    ...(resumable ? { resumeSessionId: sessionId } : { sessionId }),
                    ...(boundQuestions ? { operatorQuestions: boundQuestions } : {}),
                });
            };
            const response = await executeClaudeNativeGoal(
                { ...options, resumeSessionId: resumable ? sessionId : undefined },
                { agentAlias: this.config.alias, admissionRunner, diagnostics: { provider: this.config.type, agent: this.config.id, configPath: this.config.configPath, credentials: this.config.envVars }, buildDockerArgs: buildGoalDockerArgs, sessionId, transcriptPath, model, timeoutMs: this.timeoutMs, operatorQuestions },
            ).finally(() => operatorQuestions && removeOperatorQuestionExchange(operatorQuestions));
            if (effectiveReasoningLevel) response.reasoningLevel = effectiveReasoningLevel;
            if (response.success) verifyWorktreePostExecution(worktreePath, issueRef.number, worktreeGitContent);
            logger.info({
                taskId, sessionId, success: response.success, error: response.error, agentAlias: this.config.alias,
            }, 'Claude native goal attempt finished');
            return response;
        } catch (error) {
            // A capacity wait is not a provider failure: the job defers or reports the wait.
            if (isAgentCapacityError(error)) throw error;
            const executionTimeMs = Date.now() - startTime;
            if (error instanceof UsageLimitError) {
                await recordUnreturnedFailedExecution(usageLimitExecutionResult(error, { model, executionTimeMs }), options, this.config.alias);
                throw error;
            }
            logger.error({ taskId, error: (error as Error).message, agentAlias: this.config.alias }, 'Claude native goal attempt failed');
            const failed = failedExecutionResult(error as Error, { model, executionTimeMs });
            await persistFailedExecutionLog(failed, options, this.config.alias);
            return failed;
        }
    }

    /** Runs a lightweight, read-only analysis for planning, summarization, and PR reviews. */
    async analyze(prompt: string, options?: AnalyzeOptions): Promise<AnalysisResult> {
        await this.verifiedCliVersionForModel(options?.model || this.config.defaultModel);
        const { result, login } = await withClaudeRunLogin(this.config, () => this.runAnalysis(prompt, options));
        await noteClaudeRunAuthOutcome(this.config, result, login);
        return result;
    }

    private async runAnalysis(prompt: string, options?: AnalyzeOptions): Promise<AnalysisResult> {
        const { context, model, taskId, taskNumber, prNumber, executionType, correlationId, repository, metadata, timeoutMs, responseFormat = 'text', reasoningLevel, useConfiguredReasoningLevel = false, suppressLlmLog, readOnlyWorkspacePath, allowReadOnlyCommands = false } = options || {};
        const startTime = Date.now();

        logger.info({
            agentAlias: this.config.alias, promptLength: prompt.length, hasContext: !!context,
            requestedModel: model, taskId, executionType
        }, 'Running lightweight analysis via Claude agent...');

        const effectiveModel = model || this.config.defaultModel;
        if (!effectiveModel) throw new NoDefaultModelConfiguredError();
        const suffix = buildAnalysisSafetySuffix(responseFormat, allowReadOnlyCommands, readOnlyWorkspacePath);
        const analysisPrompt = context ? `${prompt}\n\nContext:\n${context}${suffix}` : `${prompt}${suffix}`;
        const analysisWorkspace = resolveClaudeAnalysisWorkspace(readOnlyWorkspacePath, allowReadOnlyCommands);

        try {
            const effectiveReasoningLevel = await this.resolveEffectiveReasoningLevel(
                reasoningLevel,
                effectiveModel,
                useConfiguredReasoningLevel
            );
            const runSpec = buildClaudeRunSpec(this.config, this.maxTurns, {
                worktreePath: analysisWorkspace.path, ...await prepareAnalysisGitAccess(options, analysisWorkspace.path, this.config),
                modelName: effectiveModel, issueNumber: 0, systemPrompt: 'You are a helpful assistant.',
                tools: analysisWorkspace.tools, taskId, executionType,
                readOnlyWorkspace: analysisWorkspace.readOnly,
                repositoryInspection: analysisWorkspace.repositoryInspection,
                reasoningLevel: effectiveReasoningLevel
            });

            runSpec.workspace.kind = analysisWorkspace.kind;
            const { result, usageMetrics } = await executeWithUsageTracking(
                'claude',
                async () => runAgent(this.config, runSpec, { agentAlias: this.config.alias, diagnostics: { provider: this.config.type, agent: this.config.id, configPath: this.config.configPath, credentials: this.config.envVars },
                    timeout: timeoutMs ?? 1800000, stdinData: analysisPrompt, taskId, model: effectiveModel
                }),
                { timeoutMs: ANALYSIS_AGENT_TANK_TIMEOUT_MS, alias: this.config.alias, skipUsageTracking: options?.skipUsageTracking }
            );

            const executionTimeMs = Date.now() - startTime;
            const claudeOutput = parseStreamJsonOutput(result);

            const fullConversationLog = ensurePromptInConversationLog(claudeOutput.conversationLog, analysisPrompt);
            const correctedTokenUsage = getCorrectedTokenUsage(claudeOutput.tokenUsage, fullConversationLog);

            if (result.timedOut) {
                return {
                    response: '', modelUsed: effectiveModel, executionTimeMs, success: false,
                    error: result.stderr, ...analysisReasoningLevelField(effectiveReasoningLevel)
                };
            }

            const outcome = resolveAnalysisOutcome(claudeOutput, result.stderr);
            if (outcome.isSuccess) {
                const analysisText = getClaudeAnalysisText(claudeOutput);
                warnIfAnswerContinued(claudeOutput, analysisText, { agentAlias: this.config.alias, model: effectiveModel });
                logger.info({
                    agentAlias: this.config.alias, responseLength: analysisText.length, model: effectiveModel,
                    executionTimeMs, reportedTokens: claudeOutput.tokenUsage, correctedTokens: correctedTokenUsage,
                    usageMetrics: usageMetrics ? { delta: usageMetrics.delta } : null
                }, 'Lightweight analysis completed');

                if (!suppressLlmLog) {
                    const usage = formatUsageMetrics(usageMetrics);
                    await persistLlmLog(createLlmLogFromAnalysis({
                        executionType: (executionType || 'other') as ExecutionType,
                        modelUsed: claudeOutput.model || effectiveModel, executionTimeMs, success: true,
                        tokenUsage: correctedTokenUsage, sessionId: claudeOutput.sessionId ?? undefined,
                        draftId: taskId, correlationId, repository, metadata, agentAlias: this.config.alias,
                        reasoningLevel: effectiveReasoningLevel || undefined,
                        usageMetrics: usage.metrics, usageMetricRecords: usage.records,
                        workRef: buildAnalysisWorkRef(executionType, taskId, repository, { taskNumber, prNumber }),
                    }));
                }

                return {
                    response: analysisText, modelUsed: claudeOutput.model || effectiveModel,
                    executionTimeMs, success: true, tokenUsage: correctedTokenUsage,
                    sessionId: claudeOutput.sessionId ?? undefined,
                    ...analysisReasoningLevelField(effectiveReasoningLevel)
                };
            }

            return {
                response: '', modelUsed: effectiveModel, executionTimeMs, success: false,
                error: `Analysis failed: ${outcome.errorDetail}`, ...analysisReasoningLevelField(effectiveReasoningLevel)
            };
        } catch (error) {
            const executionTimeMs = Date.now() - startTime;
            logger.error({ agentAlias: this.config.alias, error: (error as Error).message, executionTimeMs }, 'Lightweight analysis failed');
            return {
                response: '', modelUsed: effectiveModel, executionTimeMs, success: false, error: (error as Error).message
            };
        }
    }

    /** Loads the configured reasoning level when it is supported by this agent runtime. */
    private async resolveEffectiveReasoningLevel(
        reasoningLevel: ModelReasoningLevel | undefined,
        model: string,
        useConfiguredReasoningLevel = true
    ): Promise<ClaudeRuntimeReasoningLevel | ''> {
        const configuredLevel = reasoningLevel
            ?? (useConfiguredReasoningLevel
                ? resolveAgentModelReasoningLevel(this.config.modelReasoningLevels, model) ?? await loadModelReasoningLevel()
                : '');
        const runtimeLevel = resolveClaudeReasoningLevel(configuredLevel) ?? '';
        assertReasoningLevelCliVersionSupported({
            agentType: 'claude',
            agentAlias: this.config.alias,
            cliVersion: this.config.cliVersionResolved ?? AGENT_DEFAULT_VERSIONS.claude,
            reasoningLevel: runtimeLevel
        });
        return runtimeLevel;
    }

    /** Verifies the agent is ready by checking if the Docker image exists. */
    async healthCheck(): Promise<boolean> {
        logger.debug({ agentAlias: this.config.alias, dockerImage: this.config.dockerImage }, 'Running health check for Claude agent...');
        try {
            const imageExists = await agentDockerImageExists(this.config.dockerImage, 10000);
            logger.info({
                agentAlias: this.config.alias, dockerImage: this.config.dockerImage, imageExists
            }, imageExists ? 'Health check passed' : 'Health check failed: Docker image not found');
            return imageExists;
        } catch (error) {
            logger.error({ agentAlias: this.config.alias, error: (error as Error).message }, 'Health check failed with error');
            return false;
        }
    }

    /** Persists execution logs to Redis and the LLM log store. */
    private async persistExecutionLogs(params: PersistLogsParams): Promise<void> {
        const {
            result, prompt, issueRef, modelUsed, isRetry, retryReason, executionTime,
            correctedTokenUsage, taskId, prNumber, reasoningLevel, usageMetrics, metadata
        } = params;
        const claudeOutput = parseStreamJsonOutput(result);

        await storePromptInRedis({ claudeOutput, prompt, issueRef, model: modelUsed, isRetry, retryReason });

        const repository = `${issueRef.repoOwner}/${issueRef.repoName}`;
        await persistLlmLog(createLlmLogFromAnalysis({
            ...resolveTaskLogAttribution(metadata, buildTaskWorkRef(taskId, issueRef.number, repository, prNumber), { isRetry, retryReason, conversationId: claudeOutput.conversationId }), modelUsed, executionTimeMs: executionTime,
            success: claudeOutput.success,
            tokenUsage: correctedTokenUsage,
            error: claudeOutput.success ? undefined : (result.stderr || 'Execution failed'),
            sessionId: claudeOutput.sessionId ?? undefined, draftId: taskId, repository,
            agentAlias: this.config.alias,
            reasoningLevel,
            usageMetrics: usageMetrics ? {
                preCall: usageMetrics.preCall, postCall: usageMetrics.postCall,
                delta: usageMetrics.delta, timestamp: usageMetrics.timestamp, agent: usageMetrics.agent
            } : undefined,
            usageMetricRecords: usageMetrics?.records,
        }));
    }
}
