import { executeWithExtensions, isExtensionAgentLaunch } from '../../extensions/extensionLaunch.js';
import { antigravityCredentialRoot } from '../../diagnostics/credentialRedaction.js';
import { antigravityToolPolicyArgs, assertToolPolicySupported, withPromptOnlyToolPolicy } from '../agentToolPolicy.js';
import { prepareAgentGitAccess, prepareAnalysisGitAccess } from '../agentGitAccess.js';
import logger from '../../utils/logger.js';
import { type ModelReasoningLevel } from '@propr/shared';
import { Agent, AgentConfig, AgentTaskOptions, AgentExecutionResult, AnalysisResult, AnalyzeOptions, type TokenUsage } from '../types.js';
import { runAgent } from '../runtime/registry.js';
import { renderDockerRunArgs } from '../runtime/dockerRunArgs.js';
import type { AgentRunSpec } from '../runtime/types.js';
import { agentDockerImageExists } from '../../claude/docker/dockerImagePresence.js';
import { applyAgentRunLaunchWrapper } from '../../claude/docker/repoSetupWrapper.js';
import { verifyWorktreeStructure, verifyWorktreePostExecution, setWorktreeOwnership, UsageLimitError } from '../../claude/claudeHelpers.js';
import { isAgentCapacityError } from '../agentCapacity.js';
import { resolveConfigPath, loadModelReasoningLevel, resolveAgentModelReasoningLevel } from '../../config/configManager.js';
import { persistLlmLog, createLlmLogFromAnalysis, buildTaskWorkRef, buildAnalysisWorkRef, formatUsageMetrics, resolveTaskLogAttribution } from '../../utils/llmLogger.js';
import { attachComputeUsage, buildAnalysisSafetySuffix, executeWithUsageTracking, type UsageTrackingMetrics } from './utils/index.js';
import type { ExecutionType } from '../../utils/llmMetrics.types.js';
import { DEFAULT_AGENT_EXECUTION_TIMEOUT_MS } from '../constants.js';
import { parseAntigravityJsonl, normalizeAntigravityModelId, type AntigravityOutputEvent } from './utils/antigravityOutputParser.js';
import { buildAntigravityConversationLog, hasAntigravityStreamToolSteps } from './utils/antigravityConversationLog.js';
import { cleanupAntigravityTranscript, createAntigravityTranscriptPath } from './utils/antigravityTranscriptPaths.js';
import { estimateTokens } from '../../utils/tokenCalculation.js';
import { antigravityModelIdsMatch, antigravityReportedIdentity, antigravityRequestedCliModel, formatAntigravityCliModelArgs, getAntigravityCompatibilityRoute, resolveAntigravityCliModel } from './antigravityModelIds.js';
import { resolveAntigravityProtocolError } from './utils/antigravityProtocol.js';
import { executeAntigravityNativeGoal } from './antigravityNativeGoal.js';
import fs from 'fs';
import { randomUUID } from 'node:crypto';
import { resolveAgentTerminationReason } from '../termination.js';
import type { AgentWatchdogTrip } from '../../claude/docker/agentActivityWatchdog.js';
import { buildAntigravityRunSpec } from './utils/antigravityDockerArgsBuilder.js';
import { readBoundedProviderOutputFile } from './utils/boundedProviderOutput.js';
import { detectAntigravityPrintTimeout } from './utils/antigravityPrintTimeout.js';
import { describeAntigravityRunFailure, extractAntigravityFailureDetail, formatAntigravityAnalysisFailure, stripAntigravityEntrypointOutput } from './utils/antigravityFailureDetail.js';
import { antigravityRunLoginFailure, inspectAntigravityCredentials, resolveAntigravityLoginFailure } from './utils/antigravityCredentialCheck.js';

// Re-export UsageLimitError for convenience
export { UsageLimitError };

const ANALYSIS_AGENT_TANK_TIMEOUT_MS = parseInt(process.env.ANALYSIS_AGENT_TANK_TIMEOUT_MS || '2000', 10);
const DEFAULT_ANTIGRAVITY_ANALYSIS_TIMEOUT_MS = 3600000;

function isSuccessfulAnalysisResult(result: { timedOut?: boolean; exitCode: number | null }, summary: string | undefined, protocolError?: string): boolean {
    return !protocolError && !result.timedOut && (result.exitCode === 0 || !!summary);
}

function resolveAntigravityModelIdentity(reportedModel: string | undefined, requestedModel: string | undefined, requireReportedModel: boolean, requestedCliModel?: string): { modelUsed: string; error?: string } {
    const requested = requestedModel ? normalizeAntigravityModelId(requestedModel) : undefined;
    const reported = reportedModel ? normalizeAntigravityModelId(reportedModel) : undefined;
    if (requireReportedModel && requested && !reported) return { modelUsed: 'unknown', error: `Antigravity stream did not report a model identity for requested model "${requested}"` };
    if (reportedModel && requested && !antigravityModelIdsMatch(requestedCliModel ?? requested, reportedModel)) {
        return { modelUsed: reported!, error: `Antigravity reported model "${reported}" but "${requested}" was requested${requestedCliModel ? ` (requested CLI model "${requestedCliModel}", reported "${reportedModel}")` : ''}` };
    }
    return { modelUsed: requested ?? reported ?? 'unknown' };
}

function resolveAntigravityExecutionError(terminalStatus: 'success' | 'error' | undefined, protocolError: string | undefined, hasStreamEnvelopes: boolean, modelIdentityError: string | undefined): string | undefined { return resolveAntigravityProtocolError(terminalStatus, protocolError, hasStreamEnvelopes) ?? modelIdentityError; }

/** A print timeout leaves a partial answer on stdout; an analysis must never accept it. */
function resolveAntigravityAnalysisError(result: { stderr: string; exitCode: number | null }, parsed: { terminalStatus?: 'success' | 'error'; protocolError?: string; hasStreamEnvelopes: boolean }, modelIdentityError: string | undefined): string | undefined {
    return detectAntigravityPrintTimeout(result.stderr, result.exitCode)?.message ?? resolveAntigravityExecutionError(parsed.terminalStatus, parsed.protocolError, parsed.hasStreamEnvelopes, modelIdentityError);
}

function resolveAntigravityEvidenceConflict(stdoutModel: string | undefined, transcriptModel: string | undefined, stdoutConversation: string | undefined, transcriptConversation: string | undefined): string | undefined {
    if (stdoutConversation && transcriptConversation && stdoutConversation !== transcriptConversation) return `Conflicting Antigravity conversation identities: stdout reported "${stdoutConversation}" but transcript reported "${transcriptConversation}"`;
    if (stdoutModel && transcriptModel) {
        const stdout = antigravityReportedIdentity(stdoutModel);
        const transcript = antigravityReportedIdentity(transcriptModel);
        if (stdout.model !== transcript.model || (stdout.effort && transcript.effort && stdout.effort !== transcript.effort)) return `Conflicting Antigravity model identities: stdout reported "${stdoutModel}" but transcript reported "${transcriptModel}"`;
    }
    return undefined;
}

type AntigravityRunParams = { toolPolicy?: AgentTaskOptions['toolPolicy']; gitMountArgs?: string[]; worktreePath: string; githubToken: string; modelName?: string; reasoningLevel?: ModelReasoningLevel; issueNumber: number; environment?: Record<string, string>; taskId?: string; executionType?: string; transcriptPath?: string; readOnlyWorkspace?: boolean; repositoryInspection?: boolean; executionMode?: 'task' | 'goal'; resumeConversationId?: string; nativeGoalLaunch?: boolean; printTimeoutMs?: number; streamOutput?: boolean };

export class AntigravityAgent implements Agent {
    readonly config: AgentConfig;
    readonly goalCapable = true;
    /** analyze() honours readOnlyWorkspacePath with runtime-enforced read-only repository tools. */
    readonly readOnlyRepositoryInspection = true;
    private readonly timeoutMs = parseInt(process.env.ANTIGRAVITY_TIMEOUT_MS || String(DEFAULT_AGENT_EXECUTION_TIMEOUT_MS), 10);

    constructor(config: AgentConfig) {
        this.config = config;
    }

    private getHostConfigPath(): string {
        return antigravityCredentialRoot(this.config.configPath, resolveConfigPath);
    }

    /** The capability map decides whether library items reach this runtime; skipped ones are recorded. */
    async executeTask(options: AgentTaskOptions): Promise<AgentExecutionResult> {
        return executeWithExtensions(this.config, options, prepared => this.executeTaskWithoutExtensions(prepared));
    }

    private async executeTaskWithoutExtensions(options: AgentTaskOptions): Promise<AgentExecutionResult> {
        const { worktreePath, issueRef, prompt: rawCustomPrompt, model, isRetry = false, retryReason, onSessionId, onContainerId, environment, taskId, prNumber, metadata } = options;
        // No native web switch: the restriction is best effort through the prompt.
        const customPrompt = withPromptOnlyToolPolicy(rawCustomPrompt, options.toolPolicy);
        const startTime = Date.now();
        const effectiveModel = model || this.config.defaultModel;
        assertToolPolicySupported(options);
        if (options.executionMode === 'goal') return this.executeNativeGoal(options, effectiveModel);
        const transcriptPath = this.createTransientTranscriptPath(taskId);

        logger.info({ issueNumber: issueRef.number, repository: `${issueRef.repoOwner}/${issueRef.repoName}`, worktreePath, dockerImage: this.config.dockerImage, agentAlias: this.config.alias, isRetry, retryReason }, isRetry ? 'Starting Antigravity agent execution (RETRY)...' : 'Starting Antigravity agent execution...');

        try {
            const prompt = this.buildPromptWithRetryContext(customPrompt, isRetry, retryReason);
            await setWorktreeOwnership(worktreePath, issueRef.number);
            const worktreeGitContent = verifyWorktreeStructure(worktreePath, issueRef.number);
            const { githubToken, gitMountArgs } = await prepareAgentGitAccess(options);
            const reasoningLevel = await this.resolveReasoningLevel(options.reasoningLevel, effectiveModel);
            const requestedCliModel = effectiveModel ? antigravityRequestedCliModel(effectiveModel, reasoningLevel) : undefined;
            const runSpec = this.buildRunSpec({ worktreePath, githubToken, gitMountArgs, modelName: effectiveModel, reasoningLevel, issueNumber: issueRef.number, environment, taskId, transcriptPath, toolPolicy: options.toolPolicy, streamOutput: true });

            const { result, usageMetrics } = await executeWithUsageTracking(
                'antigravity',
                async () => runAgent(this.config, runSpec, { agentAlias: this.config.alias, extensionAgentLaunch: isExtensionAgentLaunch(options), diagnostics: { provider: this.config.type, agent: this.config.id, configPath: this.config.configPath, authenticationRoot: this.getHostConfigPath(), credentials: this.config.envVars },
                    timeout: this.timeoutMs, cwd: worktreePath, onSessionId, onContainerId, worktreePath, stdinData: prompt,
                    taskId, streamToRedis: true, preserveOutputOnTimeout: true, model: effectiveModel,
                    ...(options.toolPolicy && { extraEnvVars: antigravityToolPolicyArgs(options.toolPolicy).env })
                }),
                { alias: this.config.alias }
            );

            const executionTime = Date.now() - startTime;
            return attachComputeUsage(await this.processExecutionResult({ result, executionTime, issueRef, effectiveModel, requestedCliModel, prompt, worktreePath, worktreeGitContent, taskId, prNumber, isRetry, retryReason, usageMetrics, transcriptPath, metadata }), result);
        } catch (error) {
            return this.handleExecutionError(error, Date.now() - startTime, issueRef, effectiveModel);
        } finally {
            this.cleanupTransientTranscript(transcriptPath);
        }
    }

    /**
     * Runs one attempt of a native `/goal` conversation. Antigravity owns the
     * goal loop; ProPR observes its stream and reaches control boundaries by
     * interrupting and resuming the exact conversation.
     */
    private async executeNativeGoal(options: AgentTaskOptions, model: string | undefined): Promise<AgentExecutionResult> {
        const { worktreePath, issueRef, environment, taskId } = options;
        const startTime = Date.now();
        try {
            await setWorktreeOwnership(worktreePath, issueRef.number, {
                protectGitMetadata: environment?.PROPR_GOAL_LAUNCH_STRATEGY === 'direct',
            });
            const worktreeGitContent = verifyWorktreeStructure(worktreePath, issueRef.number);
            const reasoningLevel = await this.resolveReasoningLevel(options.reasoningLevel, model);
            const response = await executeAntigravityNativeGoal(options, {
                agentAlias: this.config.alias, runtime: this.config.runtime,
                diagnostics: { provider: this.config.type, agent: this.config.id, configPath: this.config.configPath, authenticationRoot: this.getHostConfigPath(), credentials: this.config.envVars },
                buildDockerArgs: async ({ conversationId, launch }) => {
                    const { githubToken, gitMountArgs } = await prepareAgentGitAccess(options);
                    return this.buildDockerArgs({
                        worktreePath, githubToken, gitMountArgs, modelName: model, reasoningLevel, issueNumber: issueRef.number, environment, taskId,
                        executionMode: 'goal', resumeConversationId: conversationId, nativeGoalLaunch: launch,
                    });
                },
                model: model ? normalizeAntigravityModelId(model) : 'unknown',
                requestedCliModel: model ? antigravityRequestedCliModel(model, reasoningLevel) : undefined,
                timeoutMs: this.timeoutMs,
            });
            if (response.success) verifyWorktreePostExecution(worktreePath, issueRef.number, worktreeGitContent);
            else response.error = resolveAntigravityLoginFailure(`${response.logs}\n${response.error ?? ''}`, this.getHostConfigPath(), this.config.envVars) ?? response.error;
            logger.info({ taskId, conversationId: response.conversationId, success: response.success, error: response.error, agentAlias: this.config.alias }, 'Antigravity native goal attempt finished');
            return response;
        } catch (error) {
            logger.error({ taskId, error: (error as Error).message, agentAlias: this.config.alias }, 'Antigravity native goal attempt failed');
            return {
                success: false, error: (error as Error).message, executionTimeMs: Date.now() - startTime,
                logs: (error as Error).message, modifiedFiles: [], commitMessage: null, modelUsed: model || 'unknown',
            };
        }
    }

    private buildPromptWithRetryContext(prompt: string, isRetry: boolean, retryReason?: string): string {
        if (!isRetry || !retryReason) return prompt;
        return `${prompt}\n\n---\n\n**RETRY CONTEXT**: This is a retry attempt. Previous attempt failed with: ${retryReason}\n\nPlease address the issues from the previous attempt.`;
    }

    private async processExecutionResult(opts: {
        result: { stdout: string; stderr: string; exitCode: number | null; timedOut?: boolean; costCapExceeded?: boolean; watchdogTrip?: AgentWatchdogTrip }; executionTime: number;
        issueRef: { number: number; repoOwner: string; repoName: string }; effectiveModel: string | undefined; requestedCliModel?: string;
        prompt: string; worktreePath: string; worktreeGitContent: string | null;
        taskId?: string; prNumber?: number; isRetry?: boolean; retryReason?: string; usageMetrics?: UsageTrackingMetrics | null;
        transcriptPath?: string; metadata?: Record<string, unknown>;
    }): Promise<AgentExecutionResult> {
        const { result, executionTime, issueRef, effectiveModel, prompt, worktreePath, worktreeGitContent, taskId, prNumber, isRetry, retryReason, usageMetrics, transcriptPath, metadata } = opts;
        logger.info({ issueNumber: issueRef.number, repository: `${issueRef.repoOwner}/${issueRef.repoName}`, executionTime, outputLength: result.stdout?.length || 0, success: result.exitCode === 0, exitCode: result.exitCode, agentAlias: this.config.alias }, 'Antigravity agent execution completed');

        const { response } = await this.resolveSessionOutput(result.stdout, transcriptPath, taskId);
        // The execution row and the log row of one run must share a session so
        // cost attribution can pair them; a run whose stream named no
        // conversation still gets one identity.
        const sessionId = response.sessionId ?? `antigravity-run-${randomUUID()}`;

        const finalTokenUsage = this.resolveTokenUsage(response.tokenUsage, prompt, response.summary, response.rawConversationLog);
        const modelIdentity = resolveAntigravityModelIdentity(response.reportedModel ?? response.modelUsed, effectiveModel, response.hasStreamEnvelopes, opts.requestedCliModel); const resolvedModel = modelIdentity.modelUsed;
        // CLI 1.5.0+ exits 3 with an AGY_ERROR line when --print-timeout cuts the run short.
        const printTimeout = detectAntigravityPrintTimeout(result.stderr, result.exitCode);
        const terminationReason = resolveAgentTerminationReason({ timedOut: result.timedOut, costCapExceeded: result.costCapExceeded, watchdogTrip: result.watchdogTrip, error: result.stderr }) ?? (printTimeout ? 'timeout' : undefined);
        const executionError = printTimeout ? `${printTimeout.message} Raise ANTIGRAVITY_TIMEOUT_MS if the task needs longer.` : resolveAntigravityExecutionError(response.terminalStatus, response.protocolError, response.hasStreamEnvelopes, modelIdentity.error);
        const success = result.exitCode === 0 && !terminationReason && !executionError;
        const agentResult: AgentExecutionResult = {
            success, executionTimeMs: executionTime,
            logs: result.stdout + (result.stderr ? `\n\nSTDERR:\n${result.stderr}` : ''),
            exitCode: result.exitCode, rawOutput: result.stdout, modelUsed: resolvedModel,
            providerModel: response.reportedModel ?? response.modelUsed, modifiedFiles: [],
            commitMessage: null, summary: response.summary ?? undefined, prompt, sessionId, conversationId: response.conversationId, conversationLog: response.conversationLog,
            tokenUsage: finalTokenUsage, usageMetrics: usageMetrics ?? undefined,
            error: success ? undefined : this.resolveRunError(result, executionError, Boolean(printTimeout)),
            terminationReason
        };

        await this.persistImplementationLog({ executionTime, issueRef, resolvedModel, finalTokenUsage, agentResult, taskId, prNumber, isRetry, retryReason, usageMetrics, metadata });

        if (!agentResult.success) logger.error({ issueNumber: issueRef.number, exitCode: result.exitCode, stderr: result.stderr, agentAlias: this.config.alias }, 'Antigravity agent execution failed');
        else { logger.info({ issueNumber: issueRef.number, model: resolvedModel, agentAlias: this.config.alias }, 'Antigravity agent execution succeeded'); verifyWorktreePostExecution(worktreePath, issueRef.number, worktreeGitContent); }
        return agentResult;
    }

    // A print timeout names its own cause; otherwise prefer a login failure, then stderr.
    private resolveRunError(result: { stdout: string; stderr: string; exitCode: number | null }, executionError: string | undefined, printTimedOut: boolean): string { return (printTimedOut && executionError) || antigravityRunLoginFailure(result, this.getHostConfigPath(), this.config.envVars) || extractAntigravityFailureDetail(result.stderr) || executionError || describeAntigravityRunFailure(result); }
    private async resolveSessionOutput(stdout: string, transcriptPath?: string, taskId?: string) {
        const parsedOutput = parseAntigravityJsonl(stdout);
        const sessionOutput = await this.readTransientSessionOutput(transcriptPath, parsedOutput.sessionId, taskId);
        const sessionId = sessionOutput.sessionId || parsedOutput.sessionId;
        const conversationId = parsedOutput.conversationId || sessionOutput.conversationId;
        // A stream-json run's terminal result response is the final answer;
        // plain-text output defers to the transcript's last planner response.
        const summary = parsedOutput.hasStreamEnvelopes ? parsedOutput.summary || sessionOutput.summary : sessionOutput.summary || parsedOutput.summary;
        const rawConversationLog = sessionOutput.conversationLog.length > 0 ? sessionOutput.conversationLog : parsedOutput.conversationLog;
        // Implementation runs persist their whole trace (tool steps included);
        // the analysis filter applies only to analysis and summary output.
        // agy 1.5 stream `tool` steps name each tool with its parameters and
        // output, which the transcript reduces to GENERIC; the transcript's
        // steps are the fallback for a stream without tool steps.
        const conversationLog = buildAntigravityConversationLog(hasAntigravityStreamToolSteps(parsedOutput.conversationLog) ? parsedOutput.conversationLog : rawConversationLog);
        const tokenUsage = this.mergeTokenUsage(parsedOutput.tokenUsage, sessionOutput.tokenUsage);
        const evidenceConflict = resolveAntigravityEvidenceConflict(parsedOutput.reportedModel, sessionOutput.reportedModel, parsedOutput.conversationId, sessionOutput.conversationId); const modelUsed = evidenceConflict ? undefined : parsedOutput.modelUsed || sessionOutput.modelUsed;
        // Matching base identities can differ in specificity. Keep explicit effort
        // evidence so final validation can compare it with the actual CLI argument.
        const reportedModel = evidenceConflict ? undefined
            : sessionOutput.reportedModel && antigravityReportedIdentity(sessionOutput.reportedModel).effort
                ? sessionOutput.reportedModel : parsedOutput.reportedModel || sessionOutput.reportedModel;
        const terminalStatus: 'success' | 'error' | undefined = parsedOutput.terminalStatus === 'error' || sessionOutput.terminalStatus === 'error' ? 'error' : parsedOutput.terminalStatus || sessionOutput.terminalStatus;
        const protocolError = resolveAntigravityProtocolError(parsedOutput.terminalStatus, parsedOutput.protocolError, parsedOutput.hasStreamEnvelopes) ?? resolveAntigravityProtocolError(sessionOutput.terminalStatus, sessionOutput.protocolError, sessionOutput.hasStreamEnvelopes) ?? evidenceConflict; const hasStreamEnvelopes = parsedOutput.hasStreamEnvelopes || sessionOutput.hasStreamEnvelopes;
        // rawConversationLog (full agentic trace: file views, searches, command
        // output, code edits) is kept for token estimation; conversationLog is
        // its Claude-shaped representation consumed by metrics persistence.
        return { response: { sessionId, conversationId, summary, conversationLog, rawConversationLog, tokenUsage, modelUsed, reportedModel, terminalStatus, protocolError, hasStreamEnvelopes }, modelUsed };
    }

    private createTransientTranscriptPath(taskId?: string): string | undefined {
        return createAntigravityTranscriptPath(taskId);
    }

    private cleanupTransientTranscript(transcriptPath: string | undefined): void {
        cleanupAntigravityTranscript(transcriptPath);
    }

    private async readTransientSessionOutput(transcriptPath: string | undefined, parsedSessionId?: string, taskId?: string): Promise<{ sessionId: string | undefined; conversationId?: string; summary: string | undefined; conversationLog: AntigravityOutputEvent[]; tokenUsage?: TokenUsage; modelUsed?: string; reportedModel?: string; terminalStatus?: 'success' | 'error'; protocolError?: string; hasStreamEnvelopes: boolean }> {
        if (!transcriptPath) return { sessionId: parsedSessionId, summary: undefined, conversationLog: [], hasStreamEnvelopes: false };
        try {
            // The container could leave a link here; only a regular file is a transcript.
            if (!fs.lstatSync(transcriptPath).isFile()) throw new Error('Exported transcript is not a regular file');
            const transcript = await readBoundedProviderOutputFile(transcriptPath);
            const parsed = parseAntigravityJsonl(transcript);
            return {
                sessionId: parsed.sessionId || parsedSessionId,
                conversationId: parsed.conversationId,
                summary: parsed.summary,
                conversationLog: parsed.conversationLog,
                tokenUsage: parsed.tokenUsage,
                modelUsed: parsed.modelUsed,
                reportedModel: parsed.reportedModel,
                terminalStatus: parsed.terminalStatus,
                protocolError: parsed.protocolError,
                hasStreamEnvelopes: parsed.hasStreamEnvelopes,
            };
        } catch (error) {
            // Without the transcript the run keeps only its stdout stream: no tool steps.
            logger.warn({ taskId, transcriptPath, error: (error as Error).message, agentAlias: this.config.alias }, 'Antigravity transcript expected but missing or unreadable; the run trace will lack transcript steps');
            return { sessionId: parsedSessionId, summary: undefined, conversationLog: [], hasStreamEnvelopes: false };
        } finally {
            this.cleanupTransientTranscript(transcriptPath);
        }
    }

    private mergeTokenUsage(primary: TokenUsage, fallback?: TokenUsage): TokenUsage {
        return {
            input_tokens: primary.input_tokens ?? fallback?.input_tokens,
            output_tokens: primary.output_tokens ?? fallback?.output_tokens,
            cache_creation_input_tokens: primary.cache_creation_input_tokens ?? fallback?.cache_creation_input_tokens,
            cache_read_input_tokens: primary.cache_read_input_tokens ?? fallback?.cache_read_input_tokens,
            reasoning_output_tokens: primary.reasoning_output_tokens ?? fallback?.reasoning_output_tokens,
        };
    }

    /**
     * Older/plain agy output reports no token usage, so estimate from the full transcript. The model
     * AUTHORS planner responses, code edits, and assistant messages (output); it
     * CONSUMES the prompt, file views, search results, command output, and history
     * (input). Counting only the prompt + final messages undercounts agentic runs
     * by ~10-100x. Reported counts win when present. This is an estimate (it can't
     * capture cumulative re-read context across agentic turns), but it lands in the
     * right order of magnitude instead of near zero.
     */
    private resolveTokenUsage(reported: TokenUsage, prompt: string, summary: string | undefined, conversationLog: AntigravityOutputEvent[]): TokenUsage | undefined {
        if (reported.input_tokens || reported.output_tokens || reported.cache_read_input_tokens || reported.reasoning_output_tokens) return reported;

        let inputText = '';
        let outputText = '';
        for (const event of conversationLog) {
            const content = 'content' in event && typeof event.content === 'string' ? event.content : '';
            if (!content) continue;
            if (this.isModelAuthoredEvent(event)) outputText += `${content}\n`;
            else inputText += `${content}\n`;
        }

        // Fallbacks when the transcript has no usable content (e.g. plain-text
        // --print output, as in the analyze path): estimate from prompt + summary.
        if (!inputText && !outputText) {
            inputText = prompt;
            outputText = summary || '';
        } else if (!inputText) {
            inputText = prompt; // transcript had only model output; still count the prompt
        }

        const inputTokens = estimateTokens(inputText);
        const outputTokens = estimateTokens(outputText);
        return inputTokens || outputTokens
            ? { input_tokens: inputTokens, output_tokens: outputTokens }
            : undefined;
    }

    /** Whether a transcript event's content was authored by the model (output) vs consumed by it (input). */
    private isModelAuthoredEvent(event: AntigravityOutputEvent): boolean {
        const role = (event as { role?: string }).role;
        if (role === 'assistant') return true;
        const type = (event as { type?: string }).type;
        // PLANNER_RESPONSE = model's text; CODE_ACTION = edits the model wrote.
        // VIEW_FILE / GREP_SEARCH / RUN_COMMAND content is dominated by results the
        // model reads, so treat those as input.
        return type === 'PLANNER_RESPONSE' || type === 'CODE_ACTION';
    }

    private async persistImplementationLog(opts: {
        executionTime: number; issueRef: { number: number; repoOwner: string; repoName: string };
        resolvedModel: string; finalTokenUsage?: TokenUsage;
        agentResult: AgentExecutionResult; taskId?: string; prNumber?: number;
        isRetry?: boolean; retryReason?: string; usageMetrics?: UsageTrackingMetrics | null; metadata?: Record<string, unknown>;
    }): Promise<void> {
        const { executionTime, issueRef, resolvedModel, finalTokenUsage, agentResult, taskId, prNumber, isRetry, retryReason, usageMetrics, metadata } = opts;
        const repository = `${issueRef.repoOwner}/${issueRef.repoName}`;
        const logEntry = createLlmLogFromAnalysis({
            ...resolveTaskLogAttribution(metadata, buildTaskWorkRef(taskId, issueRef.number, repository, prNumber), { isRetry, retryReason }), modelUsed: resolvedModel, executionTimeMs: executionTime,
            success: agentResult.success, tokenUsage: finalTokenUsage,
            error: agentResult.success ? undefined : (agentResult.logs || 'Execution failed'),
            sessionId: agentResult.sessionId, draftId: taskId, repository, agentAlias: this.config.alias,
            usageMetrics: usageMetrics ? { preCall: usageMetrics.preCall, postCall: usageMetrics.postCall, delta: usageMetrics.delta, timestamp: usageMetrics.timestamp, agent: usageMetrics.agent } : undefined,
            usageMetricRecords: usageMetrics?.records,
        });
        await persistLlmLog(logEntry);
    }

    private handleExecutionError(error: unknown, executionTime: number, issueRef: { number: number; repoOwner: string; repoName: string }, effectiveModel: string | undefined): AgentExecutionResult {
        // A capacity wait is not a provider failure: the job defers or reports the wait.
        if (error instanceof UsageLimitError || isAgentCapacityError(error)) throw error;
        const err = error as Error;
        logger.error({ issueNumber: issueRef.number, repository: `${issueRef.repoOwner}/${issueRef.repoName}`, executionTime, error: err.message, agentAlias: this.config.alias }, 'Error during Antigravity agent execution');
        return {
            success: false, error: err.message, executionTimeMs: executionTime,
            logs: (error as { stderr?: string }).stderr || err.message, modifiedFiles: [],
            commitMessage: null, summary: undefined, modelUsed: effectiveModel || 'unknown'
        };
    }

    private logAnalysisCompletion(params: { analysisText: string; resolvedModel: string; executionTimeMs: number; antigravityTokenUsage?: TokenUsage; tokenUsage: TokenUsage; usageMetrics?: UsageTrackingMetrics | null }): void {
        const { analysisText, resolvedModel, executionTimeMs, antigravityTokenUsage, tokenUsage, usageMetrics } = params;
        logger.info({ agentAlias: this.config.alias, responseLength: analysisText.length, model: resolvedModel, executionTimeMs, inputTokens: antigravityTokenUsage?.input_tokens, outputTokens: antigravityTokenUsage?.output_tokens, estimatedTokens: !(tokenUsage.input_tokens || tokenUsage.output_tokens), usageMetrics: usageMetrics ? { delta: usageMetrics.delta } : null }, 'Lightweight analysis completed');
    }

    async analyze(prompt: string, options?: AnalyzeOptions): Promise<AnalysisResult> {
        const { context, model, taskId, taskNumber, prNumber, executionType, correlationId, repository, metadata, timeoutMs, responseFormat = 'text', suppressLlmLog, readOnlyWorkspacePath, allowReadOnlyCommands = false, reasoningLevel: requestedReasoningLevel, useConfiguredReasoningLevel } = options || {};
        const startTime = Date.now();
        logger.info({ agentAlias: this.config.alias, promptLength: prompt.length, hasContext: !!context, requestedModel: model, taskId, executionType }, 'Running lightweight analysis via Antigravity agent...');
        const effectiveModel = model || this.config.defaultModel || 'antigravity-gemini-4-hydrogen';
        const effectiveTimeoutMs = timeoutMs ?? DEFAULT_ANTIGRAVITY_ANALYSIS_TIMEOUT_MS;
        const suffix = buildAnalysisSafetySuffix(responseFormat, allowReadOnlyCommands, readOnlyWorkspacePath);
        const fullPrompt = context ? `${prompt}\n\nContext:\n${context}${suffix}` : `${prompt}${suffix}`;
        try {
            const reasoningLevel = useConfiguredReasoningLevel
                ? await this.resolveReasoningLevel(requestedReasoningLevel, effectiveModel)
                : requestedReasoningLevel;
            const requestedCliModel = antigravityRequestedCliModel(effectiveModel, reasoningLevel);
            const runSpec = this.buildRunSpec({ worktreePath: readOnlyWorkspacePath || '/tmp/antigravity-analysis', ...await prepareAnalysisGitAccess(options, readOnlyWorkspacePath || '/tmp/antigravity-analysis', this.config), modelName: effectiveModel, reasoningLevel, issueNumber: 0, taskId, executionType, readOnlyWorkspace: !!readOnlyWorkspacePath, repositoryInspection: !!readOnlyWorkspacePath && allowReadOnlyCommands, printTimeoutMs: effectiveTimeoutMs });

            runSpec.workspace.kind = readOnlyWorkspacePath ? 'repository' : 'scratch';
            const { result, usageMetrics } = await executeWithUsageTracking(
                'antigravity',
                async () => runAgent(this.config, runSpec, { agentAlias: this.config.alias, diagnostics: { provider: this.config.type, agent: this.config.id, configPath: this.config.configPath, authenticationRoot: this.getHostConfigPath(), credentials: this.config.envVars }, timeout: effectiveTimeoutMs, stdinData: fullPrompt, taskId, model: effectiveModel }),
                { timeoutMs: ANALYSIS_AGENT_TANK_TIMEOUT_MS, alias: this.config.alias, skipUsageTracking: options?.skipUsageTracking }
            );
            const executionTimeMs = Date.now() - startTime;
            // Entrypoint output merged into stdout is neither the answer nor proof of one. It is
            // removed before parsing, so the model's extracted answer is never filtered.
            const { summary, tokenUsage, sessionId, modelUsed, reportedModel, terminalStatus, protocolError, hasStreamEnvelopes } = parseAntigravityJsonl(stripAntigravityEntrypointOutput(result.stdout, result.stderr));
            const modelIdentity = resolveAntigravityModelIdentity(reportedModel ?? modelUsed, effectiveModel, hasStreamEnvelopes, requestedCliModel); const resolvedModel = modelIdentity.modelUsed;
            const resolvedProtocolError = resolveAntigravityAnalysisError(result, { terminalStatus, protocolError, hasStreamEnvelopes }, modelIdentity.error);

            if (isSuccessfulAnalysisResult(result, summary, resolvedProtocolError)) {
                const analysisText = (summary || '').trim();
                // agy print mode emits plain text with no token stats, so
                // parseAntigravityJsonl returns empty usage. Estimate from the
                // full prompt and the response so reviews / summaries / pr-comments
                // still report (estimated) token counts and cost, matching the
                // executeTask path. Reported counts win when present.
                const antigravityTokenUsage = this.resolveTokenUsage(tokenUsage, fullPrompt, analysisText, []);
                this.logAnalysisCompletion({ analysisText, resolvedModel, executionTimeMs, antigravityTokenUsage, tokenUsage, usageMetrics });

                if (!suppressLlmLog) {
                    const usage = formatUsageMetrics(usageMetrics);
                    await persistLlmLog(createLlmLogFromAnalysis({
                        executionType: (executionType || 'other') as ExecutionType, modelUsed: resolvedModel, executionTimeMs, success: true, tokenUsage: antigravityTokenUsage,
                        sessionId, draftId: taskId, correlationId, repository, metadata, agentAlias: this.config.alias,
                        usageMetrics: usage.metrics, usageMetricRecords: usage.records,
                        workRef: buildAnalysisWorkRef(executionType, taskId, repository, { taskNumber, prNumber }),
                    }));
                }

                return { response: analysisText, modelUsed: resolvedModel, executionTimeMs, success: true,
                    tokenUsage: antigravityTokenUsage, sessionId };
            }
            logger.warn({ agentAlias: this.config.alias, exitCode: result.exitCode, timedOut: result.timedOut, protocolError: resolvedProtocolError, stderrTail: result.stderr.slice(-4000) }, 'Antigravity analysis failed');
            return { response: '', modelUsed: resolvedModel, executionTimeMs, success: false, error: formatAntigravityAnalysisFailure(resolvedProtocolError, result, antigravityRunLoginFailure(result, this.getHostConfigPath(), this.config.envVars)) };
        } catch (error) {
            const executionTimeMs = Date.now() - startTime;
            const err = error as Error;
            logger.error({ agentAlias: this.config.alias, error: err.message, executionTimeMs }, 'Lightweight analysis failed');
            return { response: '', modelUsed: effectiveModel, executionTimeMs, success: false, error: err.message };
        }
    }

    async healthCheck(): Promise<boolean> {
        logger.debug({ agentAlias: this.config.alias, dockerImage: this.config.dockerImage }, 'Running health check for Antigravity agent...');
        try {
            const imageExists = await agentDockerImageExists(this.config.dockerImage, 10000);
            logger.info({ agentAlias: this.config.alias, dockerImage: this.config.dockerImage, imageExists }, imageExists ? 'Docker image found' : 'Health check failed: Docker image not found');
            const credentialProblem = imageExists ? this.credentialProblem() : undefined; // A keyring-only agy login fails every run.
            if (credentialProblem) logger.warn({ agentAlias: this.config.alias, reason: credentialProblem }, 'Health check failed: no Antigravity file token');
            return imageExists && !credentialProblem;
        } catch (error) {
            logger.error({ agentAlias: this.config.alias, error: (error as Error).message }, 'Health check failed with error');
            return false;
        }
    }

    credentialProblem(): string | undefined { return inspectAntigravityCredentials(this.getHostConfigPath(), this.config.envVars).reason; }

    private buildAntigravityShellCommand(repositoryInspection = false): string {
        // With no prompt flag, agy detects non-TTY stdin and enters print mode.
        // This is required because repo-context prompts routinely exceed Linux's
        // 128 KiB per-argument limit (MAX_ARG_STRLEN). Passing `--print -` does
        // not read stdin: agy treats `-` as the literal prompt. `"$@"` carries
        // only CLI flags such as `--model`, so all flags precede the stdin prompt.
        const safetyArgs = repositoryInspection
            ? '--sandbox --disable-slash-commands'
            : '--dangerously-skip-permissions';
        return ['set -e', `exec agy ${safetyArgs} "$@"`].join('\n');
    }

    private async resolveReasoningLevel(level: ModelReasoningLevel | undefined, model: string | undefined): Promise<ModelReasoningLevel> {
        const route = model ? getAntigravityCompatibilityRoute(model) : undefined;
        return level ?? route?.effort ?? resolveAgentModelReasoningLevel(this.config.modelReasoningLevels, route?.model ?? model) ?? await loadModelReasoningLevel();
    }

    private buildDockerArgs(params: AntigravityRunParams): string[] { return renderDockerRunArgs(this.buildRunSpec(params)); }

    private buildRunSpec(params: AntigravityRunParams): AgentRunSpec {
        const { worktreePath, githubToken, modelName, issueNumber, environment, taskId, executionType, transcriptPath, readOnlyWorkspace = false, repositoryInspection = false, executionMode = 'task', resumeConversationId, nativeGoalLaunch = false, printTimeoutMs = this.timeoutMs } = params;
        const configPath = this.getHostConfigPath();
        const spec = buildAntigravityRunSpec({
            worktreePath, githubToken, gitMountArgs: params.gitMountArgs, modelName, issueNumber, environment,
            configEnvironment: this.config.envVars, taskId, executionType, transcriptPath,
            readOnlyWorkspace, repositoryInspection, executionMode, configPath,
            dockerImage: this.config.dockerImage, agentAlias: this.config.alias,
            shellCommand: this.buildAntigravityShellCommand(repositoryInspection), toolPolicy: params.toolPolicy,
        });
        const cliArgs = spec.args;
        // The prompt is delivered through non-TTY stdin, not as an argv element,
        // to avoid spawn E2BIG on large repo-context prompts. Only CLI flags such
        // as the model selection are appended here.
        // Antigravity otherwise applies its own five-minute print-mode deadline,
        // which can abort large plan prompts long before ProPR's execution timeout.
        cliArgs.push('--print-timeout', `${Math.max(1, Math.ceil(printTimeoutMs / 1000))}s`);
        // Goal conversation identity and live narration must arrive on stdout
        // while the invocation runs. Persistent goal conversations do not export
        // the disposable task transcript, so plain text cannot support resume.
        // Implementation task runs stream too: live narration, step activity and
        // reported token usage. Analysis keeps plain print output.
        if (executionMode === 'goal' || params.streamOutput) cliArgs.push('--output-format', 'stream-json');
        // Only the launch expands `/goal`. Resumed goal invocations carry
        // operator input and ProPR feedback, which slash commands or installed
        // skills must not consume instead of the conversation.
        if (executionMode === 'goal' && !nativeGoalLaunch) cliArgs.push('--disable-slash-commands');
        if (modelName) {
            // Convert ProPR's namespaced id (e.g. 'antigravity-gemini-3.8-flash')
            // to the CLI's base model, plus `--effort` only for models that
            // accept it. Every launch path (implementation, follow-up, goal,
            // review/analysis, context scout) builds its argv here.
            const cli = resolveAntigravityCliModel(modelName, params.reasoningLevel);
            cliArgs.push(...formatAntigravityCliModelArgs(cli));
            logger.info({ issueNumber, requestedModel: cli.model, requestedEffort: cli.effort, omittedEffort: cli.omittedEffort, originalModel: modelName, agentAlias: this.config.alias }, cli.omittedEffort ? 'Model specified for Antigravity agent; it takes no --effort, so agy uses its default level' : 'Model specified for Antigravity agent');
        } else { logger.debug({ issueNumber, agentAlias: this.config.alias }, 'No model specified, Antigravity agent will use default'); }
        if (executionMode === 'goal' && resumeConversationId) cliArgs.push('--conversation', resumeConversationId);
        logger.info({ issueNumber, agentAlias: this.config.alias }, 'Docker args built for Antigravity agent');
        return applyAgentRunLaunchWrapper(spec, 'antigravity');
    }

}
