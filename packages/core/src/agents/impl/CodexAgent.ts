import { executeWithExtensions, isExtensionAgentLaunch } from '../../extensions/extensionLaunch.js';
import { prepareAgentGitAccess, prepareAnalysisGitAccess } from '../agentGitAccess.js';
import fs from 'fs';
import { execSync } from 'child_process';
import logger from '../../utils/logger.js';
import { Agent, AgentConfig, AgentTaskOptions, AgentExecutionResult, AnalysisResult, AnalyzeOptions } from '../types.js';
import type { ExecutionResult } from '../../claude/docker/dockerExecutor.js';
import { assertNativeGoalRuntime, getAgentRuntime, runAgent } from '../runtime/registry.js';
import { renderDockerRunArgs } from '../runtime/dockerRunArgs.js';
import type { AgentRunSpec } from '../runtime/types.js';
import { agentDockerImageExists } from '../../claude/docker/dockerImagePresence.js';
import { verifyWorktreeStructure, verifyWorktreePostExecution, setWorktreeOwnership, UsageLimitError } from '../../claude/claudeHelpers.js';
import { isAgentCapacityError } from '../agentCapacity.js';
import { buildCodexPrompt, parseCodexStreamOutput, storeCodexPromptInRedis } from '../../codex/codexHelpers.js';
import {
    assertReasoningLevelCliVersionSupported,
    assertCodexConfigPathAvailable, loadModelReasoningLevel, resolveAgentModelReasoningLevel,
    resolveCodexConfigPath, resolveCodexReasoningLevel, type CodexRuntimeReasoningLevel,
    type ModelReasoningLevel
} from '../../config/configManager.js';
import { AGENT_DEFAULT_VERSIONS } from '../version/types.js';
import { DEFAULT_AGENT_EXECUTION_TIMEOUT_MS } from '../constants.js';
import { persistLlmLog, createLlmLogFromAnalysis, buildTaskWorkRef, buildAnalysisWorkRef, resolveTaskLogAttribution } from '../../utils/llmLogger.js';
import { analysisReasoningLevelField, attachComputeUsage, buildAnalysisSafetySuffix, executeWithUsageTracking } from './utils/index.js';
import type { ExecutionType } from '../../utils/llmMetrics.types.js';
import { resolveAgentTerminationReason } from '../termination.js';
import { buildCodexRunSpec, type CodexDockerArgsParams } from './utils/codexDockerArgsBuilder.js';
import { assertToolPolicySupported, codexToolPolicyArgs } from '../agentToolPolicy.js';
import { executeCodexAppServerGoal } from './codexAppServer.js';
import { codexAutoApplyConflict } from './utils/codexExtensionConflict.js';
import { failedExecutionResult, usageLimitExecutionResult, recordUnreturnedFailedExecution, persistFailedExecutionLog } from './utils/failedAgentExecution.js';

// Re-export UsageLimitError for convenience
export { UsageLimitError };

const DEFAULT_CODEX_MAX_TURNS = 1000;
const CODEX_ANALYSIS_WORKSPACE = '/tmp/codex-analysis';
const ANALYSIS_AGENT_TANK_TIMEOUT_MS = parseInt(process.env.ANALYSIS_AGENT_TANK_TIMEOUT_MS || '2000', 10);

type CodexExecutionOutput = ExecutionResult;
type CodexParsedOutput = ReturnType<typeof parseCodexStreamOutput>;
type CodexUsageMetrics = Awaited<ReturnType<typeof executeWithUsageTracking>>['usageMetrics'];

export class CodexAgent implements Agent {
    readonly config: AgentConfig;
    readonly goalCapable = true;
    /** analyze() honours readOnlyWorkspacePath with runtime-enforced read-only repository tools. */
    readonly readOnlyRepositoryInspection = true;
    private readonly maxTurns: number;
    private readonly timeoutMs: number;

    constructor(config: AgentConfig) {
        this.config = config;
        this.maxTurns = parseInt(process.env.CODEX_MAX_TURNS || String(DEFAULT_CODEX_MAX_TURNS), 10);
        this.timeoutMs = parseInt(process.env.CODEX_TIMEOUT_MS || String(DEFAULT_AGENT_EXECUTION_TIMEOUT_MS), 10);
    }

    async executeTask(options: AgentTaskOptions): Promise<AgentExecutionResult> {
        // A Codex run with extensions ignores CODEX_HOME/config.toml and refuses a
        // workspace .codex/config.toml: auto-applied items are left out of such a run.
        return executeWithExtensions(this.config, options, prepared => this.executeTaskWithoutExtensions(prepared), undefined, {
            autoApplyConflict: prepared => codexAutoApplyConflict(this.config.configPath, prepared.worktreePath),
        });
    }

    private async executeTaskWithoutExtensions(options: AgentTaskOptions): Promise<AgentExecutionResult> {
        assertToolPolicySupported(options);
        if (options.executionMode === 'goal') return this.executeNativeGoal(options);
        const { worktreePath, issueRef, prompt: customPrompt, model, systemPrompt,
            isRetry = false, retryReason, branchName, issueDetails,
            onSessionId, onContainerId, environment, taskId, prNumber, reasoningLevel,
            executionMode = 'task', resumeSessionId, metadata, toolPolicy } = options;
        // What the run produced before a later step threw, and whether its log row exists.
        let completed: AgentExecutionResult | undefined;
        let logsPersisted = false;

        const startTime = Date.now();
        const effectiveModel = model || this.config.defaultModel;
        const repo = `${issueRef.repoOwner}/${issueRef.repoName}`;
        logger.info({
            issueNumber: issueRef.number, repository: repo, worktreePath,
            dockerImage: this.config.dockerImage, agentAlias: this.config.alias, isRetry, retryReason
        }, isRetry ? 'Starting Codex agent execution (RETRY)...' : 'Starting Codex agent execution...');

        try {
            const prompt = buildCodexPrompt({
                customPrompt, issueRef, branchName, modelName: effectiveModel,
                issueDetails, isRetry, retryReason, systemPrompt
            });
            await setWorktreeOwnership(worktreePath, issueRef.number);
            const worktreeGitContent = verifyWorktreeStructure(worktreePath, issueRef.number);
            const effectiveReasoningLevel = await this.resolveEffectiveReasoningLevel(reasoningLevel, effectiveModel);
            const { githubToken, gitMountArgs } = await prepareAgentGitAccess(options);
            const runSpec = this.buildRunSpec({
                worktreePath, githubToken, gitMountArgs, modelName: effectiveModel,
                issueNumber: issueRef.number, environment, taskId,
                reasoningLevel: effectiveReasoningLevel, executionMode, resumeSessionId, toolPolicy
            });

            const { result, usageMetrics } = await executeWithUsageTracking(
                'codex',
                async () => runAgent(this.config, runSpec, { agentAlias: this.config.alias, extensionAgentLaunch: isExtensionAgentLaunch(options), diagnostics: { provider: this.config.type, agent: this.config.id, configPath: this.config.configPath, credentials: this.config.envVars },
                    timeout: this.timeoutMs,
                    cwd: worktreePath,
                    onSessionId,
                    onContainerId,
                    worktreePath,
                    stdinData: prompt,
                    taskId,
                    streamToRedis: true,
                    preserveOutputOnTimeout: true,
                    model: effectiveModel,
                    ...(toolPolicy && { extraEnvVars: codexToolPolicyArgs(toolPolicy).env })
                }),
                { alias: this.config.alias }
            );

            const executionTime = Date.now() - startTime;
            const parsedOutput = parseCodexStreamOutput(result.stdout);

            const response = this.buildTaskExecutionResult({ parsedOutput, result, effectiveModel, effectiveReasoningLevel, executionTime, prompt, usageMetrics });
            completed = response;

            await this.persistTaskLog({
                response, parsedOutput, executionTime, modelUsed: response.modelUsed, prompt, usageMetrics,
                issueRef, repo, taskId, prNumber, isRetry, retryReason, metadata
            });
            logsPersisted = true;

            this.handleTaskCompletion({ response, issueNumber: issueRef.number, result, parsedOutput, worktreePath, worktreeGitContent });

            return response;
        } catch (error) {
            // A capacity wait is not a provider failure: the job defers or reports the wait.
            if (isAgentCapacityError(error)) throw error;
            const executionTime = Date.now() - startTime;
            if (error instanceof UsageLimitError) {
                // No caller receives a result for a thrown usage limit: record its one row here.
                await recordUnreturnedFailedExecution(usageLimitExecutionResult(error, {
                    model: completed?.modelUsed ?? effectiveModel ?? 'unknown', executionTimeMs: executionTime,
                }), options, this.config.alias);
                throw error;
            }
            const failed = this.handleTaskError({ error: error as Error, executionTime, issueRef, repo, effectiveModel, completed });
            // The caller records the returned result; its execution id keeps that to one row.
            if (!logsPersisted) await persistFailedExecutionLog(failed, options, this.config.alias);
            return failed;
        }
    }

    private async executeNativeGoal(options: AgentTaskOptions): Promise<AgentExecutionResult> {
        assertNativeGoalRuntime(this.config);
        await setWorktreeOwnership(options.worktreePath, options.issueRef.number, {
            protectGitMetadata: options.environment?.PROPR_GOAL_LAUNCH_STRATEGY === 'direct',
        });
        const worktreeGitContent = verifyWorktreeStructure(options.worktreePath, options.issueRef.number);
        const result = await executeCodexAppServerGoal(this.config, options, this.timeoutMs);
        if (result.success) {
            verifyWorktreePostExecution(options.worktreePath, options.issueRef.number, worktreeGitContent);
        }
        return result;
    }

    private buildTaskExecutionResult(params: {
        parsedOutput: CodexParsedOutput;
        result: CodexExecutionOutput;
        effectiveModel?: string; effectiveReasoningLevel: CodexRuntimeReasoningLevel | '';
        executionTime: number;
        prompt: string;
        usageMetrics: CodexUsageMetrics;
    }): AgentExecutionResult {
        const { parsedOutput, result, effectiveModel, effectiveReasoningLevel, executionTime, prompt, usageMetrics } = params;
        const terminationReason = resolveAgentTerminationReason({
            timedOut: result.timedOut,
            costCapExceeded: result.costCapExceeded,
            watchdogTrip: result.watchdogTrip,
            error: parsedOutput.error || result.stderr
        });
        return attachComputeUsage<AgentExecutionResult>({
            success: parsedOutput.success && result.exitCode === 0 && !terminationReason,
            executionTimeMs: executionTime,
            logs: parsedOutput.logs + (result.stderr ? `\n\nSTDERR:\n${result.stderr}` : ''),
            exitCode: result.exitCode,
            rawOutput: result.stdout,
            modelUsed: parsedOutput.model || effectiveModel || 'unknown',
            ...(effectiveReasoningLevel && { reasoningLevel: effectiveReasoningLevel }),
            sessionId: parsedOutput.sessionId,
            conversationId: parsedOutput.conversationId,
            conversationLog: parsedOutput.conversationLog,
            modifiedFiles: [],
            commitMessage: null,
            summary: parsedOutput.result ?? undefined,
            prompt,
            error: parsedOutput.error || (result.exitCode === 0 ? undefined : result.stderr?.trim() || undefined),
            terminationReason,
            tokenUsage: parsedOutput.tokenUsage,
            usageMetrics: usageMetrics ?? undefined
        }, result);
    }

    private async persistTaskLog(params: {
        response: AgentExecutionResult; parsedOutput: CodexParsedOutput;
        executionTime: number; modelUsed: string; prompt: string;
        usageMetrics: CodexUsageMetrics;
        issueRef: AgentTaskOptions['issueRef']; repo: string;
        taskId?: string; prNumber?: number; isRetry: boolean; retryReason?: string; metadata?: Record<string, unknown>;
    }): Promise<void> {
        const { response, parsedOutput, executionTime, modelUsed, usageMetrics, issueRef, repo, taskId, prNumber, isRetry, retryReason, metadata } = params;
        await storeCodexPromptInRedis({ codexOutput: parsedOutput, prompt: params.prompt, issueRef, model: modelUsed, isRetry, retryReason });
        const logEntry = createLlmLogFromAnalysis({
            ...resolveTaskLogAttribution(metadata, buildTaskWorkRef(taskId, issueRef.number, repo, prNumber), { isRetry, retryReason, conversationId: parsedOutput.conversationId }), modelUsed,
            executionTimeMs: executionTime, success: response.success,
            tokenUsage: parsedOutput.tokenUsage,
            error: response.success ? undefined : (parsedOutput.error || 'Execution failed'),
            sessionId: parsedOutput.sessionId, draftId: taskId,
            repository: `${issueRef.repoOwner}/${issueRef.repoName}`,
            agentAlias: this.config.alias, reasoningLevel: response.reasoningLevel,
            ...this.formatUsageMetrics(usageMetrics),
        });
        await persistLlmLog(logEntry);
    }

    private handleTaskCompletion(params: {
        response: AgentExecutionResult;
        issueNumber: number;
        result: CodexExecutionOutput;
        parsedOutput: CodexParsedOutput;
        worktreePath: string;
        worktreeGitContent: string | null;
    }): void {
        const { response, issueNumber, result, parsedOutput, worktreePath, worktreeGitContent } = params;
        if (!response.success) {
            logger.error({
                issueNumber, exitCode: result.exitCode,
                stderr: result.stderr, agentAlias: this.config.alias, error: parsedOutput.error
            }, 'Codex agent execution failed');
            return;
        }

        logger.info({ issueNumber, model: response.modelUsed, agentAlias: this.config.alias }, 'Codex agent execution succeeded');
        verifyWorktreePostExecution(worktreePath, issueNumber, worktreeGitContent);
    }

    private handleTaskError(params: {
        error: Error; executionTime: number;
        issueRef: AgentTaskOptions['issueRef']; repo: string;
        effectiveModel: string | undefined;
        completed?: AgentExecutionResult;
    }): AgentExecutionResult {
        const { error, executionTime, issueRef, repo, effectiveModel, completed } = params;
        logger.error({
            issueNumber: issueRef.number, repository: repo,
            executionTime, error: error.message, agentAlias: this.config.alias
        }, 'Error during Codex agent execution');

        return failedExecutionResult(error, { completed, model: effectiveModel || 'unknown', executionTimeMs: executionTime });
    }

    async analyze(prompt: string, options?: AnalyzeOptions): Promise<AnalysisResult> {
        const { context, model, taskId, taskNumber, prNumber, executionType, correlationId, repository, metadata, timeoutMs, responseFormat = 'text', reasoningLevel, useConfiguredReasoningLevel = false, suppressLlmLog, readOnlyWorkspacePath, allowReadOnlyCommands = false } = options || {};
        const startTime = Date.now();
        const effectiveModel = model || this.config.defaultModel || 'unknown';

        logger.info({
            agentAlias: this.config.alias, promptLength: prompt.length,
            hasContext: !!context, requestedModel: model, taskId, executionType
        }, 'Running lightweight analysis via Codex agent...');

        const suffix = buildAnalysisSafetySuffix(responseFormat, allowReadOnlyCommands, readOnlyWorkspacePath);
        const analysisPrompt = context ? `${prompt}\n\nContext:\n${context}${suffix}` : `${prompt}${suffix}`;
        try {
            const analysisWorkspace = readOnlyWorkspacePath || this.prepareScratchWorkspace();
            const effectiveReasoningLevel = await this.resolveEffectiveReasoningLevel(reasoningLevel, effectiveModel, useConfiguredReasoningLevel);
            const runSpec = this.buildRunSpec({
                worktreePath: analysisWorkspace,
                ...await prepareAnalysisGitAccess(options, analysisWorkspace, this.config),
                modelName: effectiveModel === 'unknown' ? undefined : effectiveModel,
                issueNumber: 0, jsonOutput: true, taskId, executionType, reasoningLevel: effectiveReasoningLevel,
                readOnlyWorkspace: !!readOnlyWorkspacePath,
                repositoryInspection: !!readOnlyWorkspacePath && allowReadOnlyCommands,
            });

            runSpec.workspace.kind = readOnlyWorkspacePath ? 'repository' : 'scratch';
            const { result, usageMetrics } = await executeWithUsageTracking(
                'codex',
                async () => runAgent(this.config, runSpec, { agentAlias: this.config.alias, diagnostics: { provider: this.config.type, agent: this.config.id, configPath: this.config.configPath, credentials: this.config.envVars },
                    timeout: timeoutMs ?? 1800000, stdinData: analysisPrompt, taskId,
                    model: effectiveModel === 'unknown' ? undefined : effectiveModel
                }),
                { timeoutMs: ANALYSIS_AGENT_TANK_TIMEOUT_MS, alias: this.config.alias, skipUsageTracking: options?.skipUsageTracking }
            );

            const executionTimeMs = Date.now() - startTime;
            const parsedOutput = parseCodexStreamOutput(result.stdout);

            if (!result.timedOut && (result.exitCode === 0 || parsedOutput.result)) {
                return this.buildAnalysisSuccess({ parsedOutput, effectiveModel, effectiveReasoningLevel, executionTimeMs, usageMetrics, executionType, taskId, taskNumber, prNumber, correlationId, repository, metadata, suppressLlmLog });
            }

            logger.warn({
                agentAlias: this.config.alias,
                exitCode: result.exitCode,
                timedOut: result.timedOut ?? false,
                stdoutLength: result.stdout.length,
                stderrLength: result.stderr.length,
                parsedResultPresent: Boolean(parsedOutput.result),
                parsedErrorPresent: Boolean(parsedOutput.error),
                executionType,
                taskId,
            }, 'Codex analysis process exited without a usable result');
            const errorMsg = parsedOutput.error || result.stderr || 'No result returned';
            return { response: '', modelUsed: effectiveModel, executionTimeMs, success: false, error: `Analysis failed: ${errorMsg}`, ...analysisReasoningLevelField(effectiveReasoningLevel) };
        } catch (error) {
            const executionTimeMs = Date.now() - startTime;
            const err = error as Error;
            logger.error({ agentAlias: this.config.alias, error: err.message, executionTimeMs }, 'Lightweight analysis failed');
            return { response: '', modelUsed: effectiveModel, executionTimeMs, success: false, error: err.message };
        }
    }

    /**
     * Prepares a writable Git workspace for runtimes that bind-mount it from the host.
     */
    private prepareScratchWorkspace(): string {
        const workspace = CODEX_ANALYSIS_WORKSPACE;
        if (!getAgentRuntime(this.config).capabilities.supportsBindMounts) return workspace;
        try {
            if (!fs.existsSync(workspace)) fs.mkdirSync(workspace, { recursive: true });
            if (!fs.existsSync(`${workspace}/.git`)) {
                execSync('git init', { cwd: workspace, stdio: 'pipe' });
                execSync('git config user.email "codex@propr.dev"', { cwd: workspace, stdio: 'pipe' });
                execSync('git config user.name "Codex Analysis"', { cwd: workspace, stdio: 'pipe' });
            }
            execSync(`chown -R 1000:1000 ${workspace}`, { stdio: 'pipe' });
        } catch (initError) {
            logger.warn({ error: (initError as Error).message }, 'Failed to initialize analysis workspace git repo');
        }
        return workspace;
    }

    /**
     * Builds a successful AnalysisResult from parsed output, logging and persisting the LLM log.
     */
    private async buildAnalysisSuccess(opts: {
        parsedOutput: ReturnType<typeof parseCodexStreamOutput>;
        effectiveModel: string; effectiveReasoningLevel: CodexRuntimeReasoningLevel | ''; executionTimeMs: number;
        usageMetrics: Awaited<ReturnType<typeof executeWithUsageTracking>>['usageMetrics'];
        executionType?: string; taskId?: string; taskNumber?: number; prNumber?: number;
        correlationId?: string; repository?: string; metadata?: Record<string, unknown>;
        suppressLlmLog?: boolean;
    }): Promise<AnalysisResult> {
        const { parsedOutput, effectiveModel, effectiveReasoningLevel, executionTimeMs, usageMetrics, executionType, taskId, taskNumber, prNumber, correlationId, repository, metadata, suppressLlmLog } = opts;
        const analysisText = (parsedOutput.result || '').trim();
        logger.info({
            agentAlias: this.config.alias, responseLength: analysisText.length,
            model: effectiveModel, executionTimeMs,
            inputTokens: parsedOutput.tokenUsage?.input_tokens,
            outputTokens: parsedOutput.tokenUsage?.output_tokens,
            usageMetrics: usageMetrics ? { delta: usageMetrics.delta } : null
        }, 'Lightweight analysis completed');

        if (!suppressLlmLog) {
            await persistLlmLog(createLlmLogFromAnalysis({
                executionType: (executionType || 'other') as ExecutionType,
                modelUsed: parsedOutput.model || effectiveModel, executionTimeMs,
                success: true, tokenUsage: parsedOutput.tokenUsage,
                sessionId: parsedOutput.sessionId, draftId: taskId,
                correlationId, repository, metadata,
                agentAlias: this.config.alias, reasoningLevel: effectiveReasoningLevel || undefined,
                ...this.formatUsageMetrics(usageMetrics),
                workRef: buildAnalysisWorkRef(executionType, taskId, repository, { taskNumber, prNumber }),
            }));
        }

        return {
            response: analysisText, modelUsed: parsedOutput.model || effectiveModel,
            executionTimeMs, success: true,
            tokenUsage: parsedOutput.tokenUsage, sessionId: parsedOutput.sessionId,
            ...analysisReasoningLevelField(effectiveReasoningLevel)
        };
    }

    /**
     * Formats Agent Tank usage metrics into the shape expected by createLlmLogFromAnalysis.
     */
    private formatUsageMetrics(usageMetrics: Awaited<ReturnType<typeof executeWithUsageTracking>>['usageMetrics']) {
        if (!usageMetrics) return {};
        return {
            usageMetrics: {
                preCall: usageMetrics.preCall, postCall: usageMetrics.postCall,
                delta: usageMetrics.delta, timestamp: usageMetrics.timestamp,
                agent: usageMetrics.agent
            },
            usageMetricRecords: usageMetrics.records
        };
    }

    private async resolveEffectiveReasoningLevel(
        reasoningLevel: ModelReasoningLevel | undefined,
        model: string | undefined,
        useConfiguredReasoningLevel = true
    ): Promise<CodexRuntimeReasoningLevel | ''> {
        const configuredLevel = reasoningLevel ?? (useConfiguredReasoningLevel
            ? resolveAgentModelReasoningLevel(this.config.modelReasoningLevels, model) ?? await loadModelReasoningLevel()
            : '');
        const runtimeLevel = resolveCodexReasoningLevel(configuredLevel) ?? '';
        assertReasoningLevelCliVersionSupported({
            agentType: 'codex',
            agentAlias: this.config.alias,
            cliVersion: this.config.cliVersionResolved ?? AGENT_DEFAULT_VERSIONS.codex,
            reasoningLevel: runtimeLevel
        });
        return runtimeLevel;
    }

    async healthCheck(): Promise<boolean> {
        const { alias: agentAlias } = this.config;
        const dockerImage = this.config.dockerImage;
        logger.debug({ agentAlias, dockerImage }, 'Running health check for Codex agent...');
        try {
            const configPath = resolveCodexConfigPath(this.config.configPath);
            assertCodexConfigPathAvailable(configPath);
            const imageExists = await agentDockerImageExists(dockerImage, 10000);
            logger.info({ agentAlias, dockerImage, imageExists }, imageExists ? 'Health check passed' : 'Health check failed: Docker image not found');
            return imageExists;
        } catch (error) {
            logger.error({ agentAlias, error: (error as Error).message }, 'Health check failed with error');
            return false;
        }
    }

    /**
     * Builds Docker arguments for running Codex in a container.
     */
    private buildDockerArgs(params: CodexDockerArgsParams): string[] {
        return renderDockerRunArgs(this.buildRunSpec(params));
    }

    private buildRunSpec(params: CodexDockerArgsParams): AgentRunSpec {
        return buildCodexRunSpec(this.config, params);
    }
}
