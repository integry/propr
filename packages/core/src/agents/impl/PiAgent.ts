import fs from 'fs';
import path from 'path';
import { executeWithExtensions, isExtensionAgentLaunch } from '../../extensions/extensionLaunch.js';
import { assertToolPolicySupported, withPromptOnlyToolPolicy } from '../agentToolPolicy.js';
import { prepareAgentGitAccess, prepareAnalysisGitAccess } from '../agentGitAccess.js';
import logger from '../../utils/logger.js';
import type { Agent, AgentConfig, AgentCredentialCheckResult, AgentTaskOptions, AgentExecutionResult, AnalysisResult, AnalyzeOptions } from '../types.js';
import type { ExecutionResult as DockerCommandResult } from '../../claude/docker/dockerExecutor.js';
import { verifyWorktreeStructure, verifyWorktreePostExecution, setWorktreeOwnership, UsageLimitError } from '../../claude/claudeHelpers.js';
import { isAgentCapacityError } from '../agentCapacity.js';
import { loadModelReasoningLevel, resolveAgentModelReasoningLevel, resolvePiReasoningLevel, type PiThinkingLevel } from '../../config/configManager.js';
import type { ModelReasoningLevel } from '../../config/configManagerReasoning.js';
import { persistLlmLog, createLlmLogFromAnalysis, buildTaskWorkRef, buildAnalysisWorkRef, formatUsageMetrics, resolveTaskLogAttribution } from '../../utils/llmLogger.js';
import type { ExecutionType } from '../../utils/llmMetrics.types.js';
import { analysisReasoningLevelField, buildAnalysisSafetySuffix, executeWithUsageTracking } from './utils/index.js';
import { buildPromptWithRetryContext, buildLogMetadata, resolveHostBindPath } from './utils/vibeAgentHelpers.js';
import { buildPiRunSpec, renderPiDockerInvocation, type PiDockerArgsParams, type PiRunInvocation } from './utils/piDockerArgsBuilder.js';
import { buildPiFailureMessage, isSuccessfulPiResult, parsePiJsonLines, parsePiOutput, type ParsedPiOutput } from './utils/piOutputParser.js';
import { buildPiAuthCheckRunSpec, checkStoredPiCredentials, piAuthProvider, resolvePiConfigPath, runPiAuthCheck, runRemotePiAuthCheck, withStoredPiProviderStatuses, type PiAuthCheckRunner } from './utils/piAuthCheck.js';
import { buildPiModelDiscoveryRunSpec, runPiModelDiscovery } from './utils/piModelDiscovery.js';
import type { PiDiscoveredModel } from '@propr/shared';
import { resolvePiThinkingLevel } from './piModelIds.js';
import { buildPiExecutionResult, reportedPiReasoningLevel } from './utils/piExecutionResult.js';
import { failedExecutionResult } from './utils/failedAgentExecution.js';
import { DEFAULT_AGENT_EXECUTION_TIMEOUT_MS } from '../constants.js';
import { NoDefaultModelConfiguredError } from '../../config/modelAliases.js';
import { assertNativeGoalRuntime, getAgentRuntime, runAgent } from '../runtime/registry.js';
import { effectiveAgentRuntimeKind } from '../runtime/agentRuntimePackageProfile.js';
import { FLY_MACHINES_AGENT_RUNTIME, agentRuntimeConfigured, selectedAgentRuntimeKind, SPRITES_AGENT_RUNTIME } from '../runtime/runtimeSelection.js';
import { attachComputeUsage } from '../runtime/computeUsage.js';
import { createPiSessionSavedDetector, findPiGoalSessionFile, preparePiGoalSession, type PiGoalSession } from './utils/piGoalSession.js';
import { stageRemoteGoalSession, type CollectedGoalSession } from '../runtime/goalSessionState.js';
import { AgentRunInterruptedBeforeStartError } from '../runtime/remoteRunStop.js';

export { UsageLimitError };
export { parsePiOutput, parsePiConversationLog, isSuccessfulPiResult } from './utils/piOutputParser.js';

const DEFAULT_PI_ANALYSIS_TIMEOUT_MS = 1800000;
const isRemoteRuntime = (runtime: string) => runtime === SPRITES_AGENT_RUNTIME || runtime === FLY_MACHINES_AGENT_RUNTIME;
/**
 * Analysis workspaces live under the host-shared git-processor dir (as for
 * OpenCode): in a containerized deployment the host daemon resolves the bind
 * mount against the host, so a worker-local tmpdir would make Docker create a
 * root-owned host directory that the worker's cleanup never removes.
 */
const DEFAULT_PI_ANALYSIS_ROOT = '/tmp/git-processor/pi-analysis';

function piAnalysisRoot(): string {
    return path.resolve((process.env.PI_ANALYSIS_ROOT || DEFAULT_PI_ANALYSIS_ROOT).replace(/\/+$/, '') || DEFAULT_PI_ANALYSIS_ROOT);
}

/** The run that threw as a failed result, keeping a finished run's tokens, cost, session and trace. */
function buildFailedExecutionResult(error: Error, context: { executionTimeMs: number; model?: string; prompt?: string; completed?: AgentExecutionResult }): AgentExecutionResult {
    const { executionTimeMs, model, prompt, completed } = context;
    const failed = failedExecutionResult(error, { completed, model: model || 'unknown', executionTimeMs });
    if (!completed && prompt) failed.prompt = prompt;
    if (completed?.usageMetrics) failed.usageMetrics = completed.usageMetrics;
    return failed;
}

/** A goal run must stay in the goal's session: a run that reports any other session cannot be resumed. */
function withGoalSessionCheck(response: AgentExecutionResult, parsed: ParsedPiOutput, session: PiGoalSession): AgentExecutionResult {
    if (!parsed.sessionId || parsed.sessionId === session.sessionId) return response;
    return { ...response, success: false, error: `Pi opened session ${parsed.sessionId} instead of the goal's session ${session.sessionId}` };
}

/**
 * Reports the run's session once. A goal's session is reported from the stream
 * as soon as Pi has written the prompt to the session file, so a run
 * interrupted later still resumes the same conversation; otherwise it is
 * reported after the run, and for a goal only if its session file was saved.
 *
 * A remote goal step's session reaches the worker's store only after the run,
 * and only {@link PiGoalSession.remote} collection can say that this step
 * returned and saved the session file. Checking the store alone is not enough:
 * it still holds the previous step's file, and reporting that would
 * acknowledge input the saved conversation never recorded.
 */
function createSessionReporter(onSessionId: AgentTaskOptions['onSessionId'], goalSession?: PiGoalSession) {
    let reported = false;
    const report = onSessionId && (async (sessionId: string, conversationId?: string) => {
        reported = true;
        await onSessionId(sessionId, conversationId);
    });
    return {
        streamOptions: goalSession?.remote ? {} : { onSessionId: report, ...(goalSession && { sessionIdFromLine: createPiSessionSavedDetector(goalSession.sessionId) }) },
        /** `remoteSessionSaved`: a remote step returned this session's file, changed, and it was written to the store. */
        async afterRun(sessionId: string | undefined, remoteSessionSaved = false): Promise<void> {
            // A saved remote step holds the session ProPR assigned or resumed, so that ID is reported: stdout
            // may be cut short before Pi's session line. A different session Pi reported still blocks it.
            if (goalSession?.remote && remoteSessionSaved) sessionId ??= goalSession.sessionId;
            if (!sessionId || !report || reported) return;
            if (goalSession && sessionId !== goalSession.sessionId) return;
            if (goalSession?.remote ? !remoteSessionSaved : goalSession && !findPiGoalSessionFile(goalSession.hostDir, sessionId)) return;
            await report(sessionId);
        },
    };
}

/** Whether a run was stopped at a goal boundary before its agent started (possibly wrapped with recovery details). */
function isInterruptedBeforeStart(error: unknown): boolean {
    for (let current = error, depth = 0; current && depth < 5; current = (current as Error).cause, depth++) {
        if (current instanceof AgentRunInterruptedBeforeStartError) return true;
    }
    return false;
}

/** Removes a remote goal step's staged session state from the worker. */
function cleanupRemoteGoalSession(session: PiGoalSession | undefined): void {
    session?.remote?.cleanup();
}

/**
 * A remote goal step interrupted (pause, input, model change) before Pi did
 * anything: the stop landed during the clone or `.propr/setup.sh`, or before
 * Pi printed a line. Pi printed no event and the step returned no changed
 * session file, so the goal's saved session (or none, on a first step) is
 * still exact.
 */
function remoteStepInterruptedBeforePi(result: Pick<DockerCommandResult, 'interrupted' | 'stdout'>, collected: CollectedGoalSession | undefined): boolean {
    if (!result.interrupted || collected?.changed.length) return false;
    return !parsePiJsonLines(result.stdout ?? '').some(event => typeof event.type === 'string');
}

/** A goal step stopped before Pi started: its session and input are untouched. */
function markGoalStepNotStarted(failed: AgentExecutionResult, error: Error, ran: boolean): void {
    if (!ran && isInterruptedBeforeStart(error)) failed.goalStepNotStarted = true;
}

export class PiAgent implements Agent {
    readonly config: AgentConfig;
    /** Goals run as whole sessions: each boundary resumes the goal's saved Pi session with `--session`. */
    readonly goalCapable = true;
    /** analyze() honours readOnlyWorkspacePath with runtime-enforced read-only repository tools. */
    readonly readOnlyRepositoryInspection = true;
    private readonly timeoutMs: number;

    constructor(config: AgentConfig) {
        this.config = config;
        this.timeoutMs = parseInt(process.env.PI_TIMEOUT_MS || String(DEFAULT_AGENT_EXECUTION_TIMEOUT_MS), 10);
    }

    /** Extension library items reach Pi through the generated `mcp.json` and `--skill` paths. */
    async executeTask(options: AgentTaskOptions): Promise<AgentExecutionResult> {
        return executeWithExtensions(this.config, options, prepared => this.executeTaskWithoutExtensions(prepared));
    }

    private async executeTaskWithoutExtensions(options: AgentTaskOptions): Promise<AgentExecutionResult> {
        const { worktreePath, issueRef, prompt: customPrompt, model, isRetry = false, retryReason, onSessionId, onContainerId, taskId, prNumber, metadata, environment } = options;
        const goalMode = options.executionMode === 'goal';
        const startTime = Date.now();
        const effectiveModel = model || this.config.defaultModel;
        const repository = `${issueRef.repoOwner}/${issueRef.repoName}`;
        logger.info({ issueNumber: issueRef.number, repository, worktreePath, dockerImage: this.config.dockerImage, agentAlias: this.config.alias, isRetry, retryReason },
            isRetry ? 'Starting Pi agent execution (RETRY)...' : 'Starting Pi agent execution...');

        let prompt: string | undefined;
        // A finished run whose later step throws still spent tokens and produced a trace.
        let completed: { response: AgentExecutionResult; parsed: ParsedPiOutput; result: DockerCommandResult } | undefined;
        let logsPersisted = false;
        let goalSession: PiGoalSession | undefined;
        try {
            if (!effectiveModel) throw new NoDefaultModelConfiguredError();
            assertToolPolicySupported(options);
            const goalRunner = goalMode ? assertNativeGoalRuntime(this.config) : undefined;
            const runConfig = goalRunner ? { ...this.config, runtime: goalRunner.id } : this.config;
            // Goal input is delivered verbatim (goal mode has no tool policy or retry context).
            // Pi has no native web switch: the restriction is best effort through the prompt.
            prompt = goalMode ? customPrompt : buildPromptWithRetryContext(withPromptOnlyToolPolicy(customPrompt, options.toolPolicy), isRetry, retryReason);
            const thinkingLevel = await this.resolveThinkingLevel(options.reasoningLevel, effectiveModel);
            await setWorktreeOwnership(worktreePath, issueRef.number, { protectGitMetadata: goalMode && environment?.PROPR_GOAL_LAUNCH_STRATEGY === 'direct' });
            const worktreeGitContent = verifyWorktreeStructure(worktreePath, issueRef.number);
            goalSession = goalMode ? this.prepareGoalSession(options, runConfig) : undefined;
            const { githubToken, gitMountArgs } = await prepareAgentGitAccess(options);
            const invocation = this.buildRunSpec({ worktreePath, gitMountArgs, modelName: effectiveModel, thinkingLevel, issueNumber: issueRef.number, taskId, toolPolicy: options.toolPolicy, goalSession, environment }, githubToken);
            const sessionReporter = createSessionReporter(onSessionId, goalSession);
            const { result, usageMetrics } = await executeWithUsageTracking('pi', async () => runAgent(runConfig, invocation.spec, {
                agentAlias: this.config.alias, extensionAgentLaunch: isExtensionAgentLaunch(options), diagnostics: this.diagnosticContext(invocation),
                timeout: this.timeoutMs, cwd: worktreePath, ...sessionReporter.streamOptions, onContainerId, worktreePath, taskId,
                stdinData: prompt, extraEnvVars: { ...invocation.configEnv, ...invocation.secretEnv },
                streamToRedis: true, streamStderrToRedis: true, preserveOutputOnTimeout: true, model: effectiveModel,
            }));

            const built = buildPiExecutionResult({ result, modelUsed: effectiveModel, thinkingLevel, prompt, executionTimeMs: Date.now() - startTime, usageMetrics });
            const parsed = built.parsed;
            const finished = this.finishGoalResponse(built.response, parsed, goalSession, result);
            const response = attachComputeUsage(finished.response, result);
            completed = { response, parsed, result };
            await sessionReporter.afterRun(parsed.sessionId, finished.remoteSessionSaved);
            await this.persistTaskLog(response, parsed, { result, metadata, issueNumber: issueRef.number, repository, taskId, prNumber, isRetry, retryReason });
            logsPersisted = true;
            if (response.success) {
                logger.info({ issueNumber: issueRef.number, model: effectiveModel, agentAlias: this.config.alias }, 'Pi agent execution succeeded');
                verifyWorktreePostExecution(worktreePath, issueRef.number, worktreeGitContent);
            } else {
                logger.error({ issueNumber: issueRef.number, exitCode: result.exitCode, stderr: result.stderr, agentAlias: this.config.alias, error: response.error }, 'Pi agent execution failed');
            }
            return response;
        } catch (error) {
            // A capacity wait is not a provider failure: the job defers or reports the wait.
            if (error instanceof UsageLimitError || isAgentCapacityError(error)) throw error;
            const executionTimeMs = Date.now() - startTime;
            const err = error as Error;
            logger.error({ issueNumber: issueRef.number, repository, executionTimeMs, error: err.message, agentAlias: this.config.alias, hadCompletedRun: !!completed }, 'Error during Pi agent execution');
            const failed = buildFailedExecutionResult(err, { executionTimeMs, model: effectiveModel, prompt, completed: completed?.response });
            if (goalMode) markGoalStepNotStarted(failed, err, !!completed);
            if (completed && !logsPersisted) {
                // The run's log row was never written: write it as failed, with the run's tokens and provider cost.
                try {
                    await this.persistTaskLog(failed, completed.parsed, { result: completed.result, metadata, issueNumber: issueRef.number, repository, taskId, prNumber, isRetry, retryReason });
                } catch (persistError) {
                    logger.warn({ issueNumber: issueRef.number, error: (persistError as Error).message, agentAlias: this.config.alias }, 'Failed to persist Pi task log after execution error');
                }
            }
            return failed;
        } finally {
            cleanupRemoteGoalSession(goalSession);
        }
    }

    /**
     * The goal's persisted session store, and the exact session to resume when
     * the goal has one. On a runtime without bind mounts the store is staged to
     * travel with the run (see goalSessionState.ts).
     */
    private prepareGoalSession(options: AgentTaskOptions, config: AgentConfig): PiGoalSession {
        if (!options.goalId) throw new Error('Pi goal runs need the goal identity to keep their session');
        const session = preparePiGoalSession(options.goalId, options.resumeSessionId || options.resumeConversationId);
        const runtime = getAgentRuntime(config);
        if (!runtime.capabilities.supportsBindMounts) session.remote = stageRemoteGoalSession(session.hostDir);
        logger.info({ agentAlias: this.config.alias, goalId: options.goalId, sessionId: session.sessionId, resume: !!session.resumeFile, runtime: runtime.kind }, session.resumeFile ? 'Resuming Pi goal session' : 'Starting Pi goal session');
        return session;
    }

    /** A goal run's result after its session checks; a remote step's session state is saved to the store first. */
    private finishGoalResponse(response: AgentExecutionResult, parsed: ParsedPiOutput, session: PiGoalSession | undefined, result: DockerCommandResult): { response: AgentExecutionResult; remoteSessionSaved?: boolean } {
        if (!session) return { response };
        const checked = withGoalSessionCheck(response, parsed, session);
        return session.remote ? this.collectRemoteGoalSession(checked, session, result) : { response: checked };
    }

    /**
     * Unpacks the session state a remote goal step returned into the goal's
     * store. The step must return the goal's session file, and a file this step
     * wrote: the archive always carries the uploaded copy back, so an unchanged
     * file shows the step recorded nothing. Otherwise (no state, an empty
     * archive, invalid state) the step fails and its session is not reported:
     * resuming the stale saved conversation would silently drop the step's work
     * and acknowledge input it never recorded.
     *
     * A step interrupted before Pi did anything is not a failure: it is marked
     * not started, so the goal pauses (or resumes with the input) from its
     * saved session, and the input stays pending.
     */
    private collectRemoteGoalSession(response: AgentExecutionResult, session: PiGoalSession, result: DockerCommandResult): { response: AgentExecutionResult; remoteSessionSaved: boolean } {
        // An interrupted step (pause, input, model change) is already a failed run; its own error
        // would hide why the goal cannot resume, so the session error leads.
        const fail = (error: string) => ({
            response: { ...response, success: false, error: response.success ? error : `${error}. ${response.error ?? ''}`.trim(), goalSessionUnusable: true },
            remoteSessionSaved: false,
        });
        let collected;
        try {
            collected = session.remote!.collect();
        } catch (error) {
            logger.error({ agentAlias: this.config.alias, sessionId: session.sessionId, error: (error as Error).message }, 'Could not save the Pi session state returned by a remote goal step');
            return fail(`Could not save the Pi session state returned by the remote goal step: ${(error as Error).message}`);
        }
        if (remoteStepInterruptedBeforePi(result, collected)) {
            logger.info({ agentAlias: this.config.alias, sessionId: session.sessionId }, 'A remote goal step was stopped at its boundary before Pi started');
            return {
                response: { ...response, success: false, error: 'The goal step was stopped at its boundary before Pi started', goalStepNotStarted: true },
                remoteSessionSaved: false,
            };
        }
        if (!collected) return fail('The remote goal step did not return its Pi session state, so the goal cannot resume it');
        const suffix = `_${session.sessionId}.jsonl`;
        if (!collected.files.some(name => name.endsWith(suffix))) {
            logger.error({ agentAlias: this.config.alias, sessionId: session.sessionId, returnedFiles: collected.files.length }, 'A remote goal step returned no Pi session file for the goal\'s session');
            return fail(`The remote goal step did not return the Pi session file for session ${session.sessionId}, so the goal cannot resume it`);
        }
        if (!collected.changed.some(name => name.endsWith(suffix))) {
            logger.error({ agentAlias: this.config.alias, sessionId: session.sessionId }, 'A remote goal step returned its Pi session file unchanged');
            return fail(`The remote goal step did not record anything in Pi session ${session.sessionId}`);
        }
        // The saved file is the session ProPR assigned or resumed; Pi's stdout may have been cut short before its session line.
        return { response: { ...response, sessionId: session.sessionId }, remoteSessionSaved: true };
    }

    private async persistTaskLog(response: AgentExecutionResult, parsed: ParsedPiOutput, context: {
        result: DockerCommandResult; metadata?: Record<string, unknown>; issueNumber: number; repository: string; taskId?: string; prNumber?: number; isRetry: boolean; retryReason?: string;
    }): Promise<void> {
        const { result, metadata, issueNumber, repository, taskId, prNumber, isRetry, retryReason } = context;
        const usage = formatUsageMetrics(response.usageMetrics ?? null);
        const baseMetadata = { isRetry, retryReason, ...(parsed.providerModel && { providerModel: parsed.providerModel }) };
        await persistLlmLog({
            ...createLlmLogFromAnalysis({
                ...resolveTaskLogAttribution(metadata, buildTaskWorkRef(taskId, issueNumber, repository, prNumber), buildLogMetadata(baseMetadata, result, !response.success)),
                modelUsed: response.modelUsed, executionTimeMs: response.executionTimeMs, success: response.success, tokenUsage: response.tokenUsage,
                error: response.error, sessionId: response.sessionId, draftId: taskId, repository, agentAlias: this.config.alias,
                reasoningLevel: response.reasoningLevel, usageMetrics: usage.metrics, usageMetricRecords: usage.records,
            }),
            ...(response.providerCostUsd !== undefined && { costUsd: response.providerCostUsd }),
        });
    }

    async analyze(prompt: string, options?: AnalyzeOptions): Promise<AnalysisResult> {
        const { context, model, taskId, taskNumber, prNumber, executionType, correlationId, repository, metadata, timeoutMs, responseFormat = 'text', suppressLlmLog, readOnlyWorkspacePath, allowReadOnlyCommands = false, reasoningLevel, useConfiguredReasoningLevel = false } = options || {};
        const startTime = Date.now();
        const effectiveModel = model || this.config.defaultModel;
        if (!effectiveModel) throw new NoDefaultModelConfiguredError();
        const suffix = buildAnalysisSafetySuffix(responseFormat, allowReadOnlyCommands, readOnlyWorkspacePath);
        const analysisPrompt = context ? `${prompt}\n\nContext:\n${context}${suffix}` : `${prompt}${suffix}`;
        logger.info({ agentAlias: this.config.alias, promptLength: prompt.length, hasContext: !!context, requestedModel: model, taskId, executionType }, 'Running lightweight analysis via Pi agent...');

        let temporaryWorkspace = '';
        try {
            const { supportsBindMounts } = getAgentRuntime(this.config).capabilities;
            if (!readOnlyWorkspacePath && supportsBindMounts) temporaryWorkspace = this.createAnalysisWorkspace();
            const analysisWorkspace = readOnlyWorkspacePath || temporaryWorkspace;
            const thinkingLevel = await this.resolveThinkingLevel(reasoningLevel, effectiveModel, useConfiguredReasoningLevel);
            const gitAccess = await prepareAnalysisGitAccess(options, analysisWorkspace, this.config);
            const invocation = this.buildRunSpec({
                // The host daemon resolves bind mounts, so mount the host-visible path.
                worktreePath: temporaryWorkspace ? resolveHostBindPath(temporaryWorkspace) : analysisWorkspace, gitMountArgs: gitAccess.gitMountArgs, modelName: effectiveModel, thinkingLevel,
                issueNumber: 0, taskId, executionType, mode: 'analysis', repositoryInspection: !!readOnlyWorkspacePath && allowReadOnlyCommands,
            }, gitAccess.githubToken, !analysisWorkspace);
            invocation.spec.workspace.kind = readOnlyWorkspacePath ? 'repository' : 'scratch';
            if (supportsBindMounts) invocation.spec.workspace.mode = 'bind';
            const { result, usageMetrics } = await executeWithUsageTracking('pi', async () => runAgent(this.config, invocation.spec, {
                agentAlias: this.config.alias, diagnostics: this.diagnosticContext(invocation),
                timeout: timeoutMs ?? parseInt(process.env.PI_ANALYSIS_TIMEOUT_MS || String(DEFAULT_PI_ANALYSIS_TIMEOUT_MS), 10),
                stdinData: analysisPrompt, extraEnvVars: { ...invocation.configEnv, ...invocation.secretEnv }, taskId, model: effectiveModel,
            }), { alias: this.config.alias, skipUsageTracking: options?.skipUsageTracking });
            return await this.finishAnalysis({ result, usageMetrics, effectiveModel, thinkingLevel, startTime, suppressLlmLog, executionType, taskId, taskNumber, prNumber, correlationId, repository, metadata });
        } catch (error) {
            const executionTimeMs = Date.now() - startTime;
            const err = error as Error;
            logger.error({ agentAlias: this.config.alias, error: err.message, executionTimeMs }, 'Lightweight analysis failed');
            return { response: '', modelUsed: effectiveModel, executionTimeMs, success: false, error: err.message };
        } finally {
            if (temporaryWorkspace) {
                try { fs.rmSync(temporaryWorkspace, { recursive: true, force: true }); } catch { /* best-effort cleanup */ }
            }
        }
    }

    private async finishAnalysis(params: {
        result: DockerCommandResult; usageMetrics: Parameters<typeof formatUsageMetrics>[0]; effectiveModel: string; thinkingLevel: PiThinkingLevel | null; startTime: number;
        suppressLlmLog?: boolean; executionType?: string; taskId?: string; taskNumber?: number; prNumber?: number; correlationId?: string; repository?: string; metadata?: Record<string, unknown>;
    }): Promise<AnalysisResult> {
        const { result, usageMetrics, effectiveModel, thinkingLevel, startTime, executionType, taskId, repository } = params;
        const executionTimeMs = Date.now() - startTime;
        const parsed = parsePiOutput(result.stdout);
        const analysisText = (parsed.summary || '').trim();
        const success = !result.timedOut && isSuccessfulPiResult(result.exitCode, parsed) && !!analysisText;
        const errorMsg = success ? undefined : (analysisText || !isSuccessfulPiResult(result.exitCode, parsed) ? buildPiFailureMessage(result, parsed) : 'Pi returned an empty response');
        const reasoningLevel = reportedPiReasoningLevel(thinkingLevel);
        if (!params.suppressLlmLog) {
            const usage = formatUsageMetrics(usageMetrics);
            await persistLlmLog({
                ...createLlmLogFromAnalysis({
                    executionType: (executionType || 'other') as ExecutionType, modelUsed: effectiveModel, executionTimeMs, success,
                    tokenUsage: parsed.tokenUsage, error: errorMsg, sessionId: parsed.sessionId, draftId: taskId, correlationId: params.correlationId, repository,
                    metadata: buildLogMetadata(params.metadata || {}, result, !success), agentAlias: this.config.alias, reasoningLevel,
                    usageMetrics: usage.metrics, usageMetricRecords: usage.records,
                    workRef: buildAnalysisWorkRef(executionType, taskId, repository, { taskNumber: params.taskNumber, prNumber: params.prNumber }),
                }),
                ...(parsed.costUsd !== undefined && { costUsd: parsed.costUsd }),
            });
        }
        if (!success) return { response: '', modelUsed: effectiveModel, executionTimeMs, success: false, error: `Analysis failed: ${errorMsg}` };
        return { response: analysisText, modelUsed: effectiveModel, executionTimeMs, success: true, tokenUsage: parsed.tokenUsage, sessionId: parsed.sessionId, ...analysisReasoningLevelField(reasoningLevel) };
    }

    async healthCheck(): Promise<boolean> {
        const model = this.config.defaultModel || this.config.supportedModels[0];
        if (!model) return false;
        try {
            const runtime = agentRuntimeConfigured(this.config) ? selectedAgentRuntimeKind(this.config) : await effectiveAgentRuntimeKind(this.config);
            if (isRemoteRuntime(runtime)) return checkStoredPiCredentials(this.config, model).status === 'ready';
            return (await this.checkCredentials(model)).status === 'ready';
        } catch {
            logger.warn({ agentAlias: this.config.alias }, 'Pi credential check could not run');
            return false;
        }
    }

    /**
     * `pi auth check --provider <p> --json --no-refresh` for the model's
     * provider: reports ready, not_ready or invalid without a prompt or a
     * token refresh.
     */
    async checkCredentials(model: string, run?: PiAuthCheckRunner): Promise<AgentCredentialCheckResult> {
        const provider = piAuthProvider(model);
        const configPath = resolvePiConfigPath(this.config);
        const result = !run && isRemoteRuntime(selectedAgentRuntimeKind(this.config))
            ? await runRemotePiAuthCheck(this.config, provider, configPath)
            : withStoredPiProviderStatuses(
                await runPiAuthCheck(buildPiAuthCheckRunSpec({ config: this.config, configPath, provider }), provider, { config: this.config, run }),
                checkStoredPiCredentials(this.config, model),
            );
        logger.info({ agentAlias: this.config.alias, provider, status: result.status, reason: result.reason, authType: result.authType }, 'Pi credential check finished');
        return result;
    }

    /**
     * `pi --list-models` with this agent's credentials: the models Pi can use,
     * read-only (no network, read-only credential mount, no write-back).
     */
    async discoverModels(run?: PiAuthCheckRunner): Promise<PiDiscoveredModel[]> {
        const configPath = resolvePiConfigPath(this.config);
        const models = await runPiModelDiscovery(
            buildPiModelDiscoveryRunSpec({ config: this.config, configPath }), { config: this.config, run },
        );
        logger.info({ agentAlias: this.config.alias, models: models.length, providers: [...new Set(models.map(model => model.provider))] }, 'Pi model discovery finished');
        return models;
    }

    /** The run's one thinking level; see {@link resolvePiThinkingLevel} for the precedence. `auto` defers to the next source. */
    private async resolveThinkingLevel(reasoningLevel: ModelReasoningLevel | undefined, model: string, useConfiguredReasoningLevel = true): Promise<PiThinkingLevel | null> {
        const agentModelLevel = useConfiguredReasoningLevel ? resolveAgentModelReasoningLevel(this.config.modelReasoningLevels, model) : undefined;
        const sources = {
            explicit: reasoningLevel ? resolvePiReasoningLevel(reasoningLevel) : null,
            agentModel: agentModelLevel ? resolvePiReasoningLevel(agentModelLevel) : null,
            modelId: model,
        };
        // The global default is only read when nothing more specific applies.
        if (!useConfiguredReasoningLevel || resolvePiThinkingLevel(sources)) return resolvePiThinkingLevel(sources);
        return resolvePiThinkingLevel({ ...sources, globalDefault: resolvePiReasoningLevel(await loadModelReasoningLevel()) });
    }

    private createAnalysisWorkspace(): string {
        const root = piAnalysisRoot();
        fs.mkdirSync(root, { recursive: true, mode: 0o755 });
        return fs.mkdtempSync(path.join(root, 'analysis-'));
    }

    private diagnosticContext(invocation: PiRunInvocation) {
        return { provider: this.config.type, agent: this.config.id, configPath: this.config.configPath, credentials: { ...this.config.envVars, ...invocation.secretEnv } };
    }

    buildDockerArgs(params: Omit<PiDockerArgsParams, 'config' | 'configPath'>, githubToken: string) {
        return renderPiDockerInvocation(this.buildRunSpec(params, githubToken));
    }

    private buildRunSpec(params: Omit<PiDockerArgsParams, 'config' | 'configPath'>, githubToken: string, workspaceFree = false): PiRunInvocation {
        return buildPiRunSpec({ ...params, config: this.config, configPath: resolvePiConfigPath(this.config) }, githubToken, workspaceFree);
    }
}
