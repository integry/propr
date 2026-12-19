import { executeWithExtensions, isExtensionAgentLaunch } from '../../extensions/extensionLaunch.js';
import { assertToolPolicySupported, openCodeToolPolicyArgs, withPromptOnlyToolPolicy } from '../agentToolPolicy.js';
import { prepareAgentGitAccess, prepareAnalysisGitAccess } from '../agentGitAccess.js';
import fs from 'fs';
import path from 'path';
import { execSync } from 'child_process';
import logger from '../../utils/logger.js';
import { Agent, AgentConfig, AgentTaskOptions, AgentExecutionResult, AnalysisResult, AnalyzeOptions } from '../types.js';
import { getAgentRuntime, runAgent } from '../runtime/registry.js';
import { renderDockerRunArgs } from '../runtime/dockerRunArgs.js';
import type { AgentRunSpec } from '../runtime/types.js';
import { agentDockerImageExists } from '../../claude/docker/dockerImagePresence.js';
import { verifyWorktreeStructure, verifyWorktreePostExecution, setWorktreeOwnership, UsageLimitError } from '../../claude/claudeHelpers.js';
import { isAgentCapacityError } from '../agentCapacity.js';
import { resolveAgentLaunchConfigPath } from '../../config/agentConfigPaths.js';
import { persistLlmLog, createLlmLogFromAnalysis, createLlmLogFromAgentExecution, buildTaskWorkRef, buildAnalysisWorkRef, formatUsageMetrics, resolveTaskLogAttribution } from '../../utils/llmLogger.js';
import { buildAnalysisSafetySuffix, executeWithUsageTracking, type UsageTrackingMetrics } from './utils/index.js';
import { attachComputeUsage } from '../runtime/computeUsage.js';
import { resolveOpenCodeFailureReason } from './openCodeParsing.js';
import { buildOpenCodeRunSpec, buildOpenCodePrompt, evaluateOpenCodeAnalysis, parseOpenCodeJsonl, type OpenCodeDockerArgsParams, type ParsedOpenCodeOutput } from './openCodeUtils.js';
import type { ExecutionType } from '../../utils/llmMetrics.types.js';
import { DEFAULT_AGENT_EXECUTION_TIMEOUT_MS } from '../constants.js';
import { isManagedAgentConfigPath } from '@propr/shared';
import { resolveAgentTerminationReason } from '../termination.js';

export { UsageLimitError };

interface OpenCodeAnalysisWorkspace {
    path: string;
    cleanup: () => void;
}

function resolveOpenCodeAnalysisWorkspace(
    readOnlyWorkspacePath: string | undefined,
    createWorkspace: () => string,
    cleanupWorkspace: (workspacePath: string) => void
): OpenCodeAnalysisWorkspace {
    if (readOnlyWorkspacePath) return { path: readOnlyWorkspacePath, cleanup: () => undefined };
    const path = createWorkspace();
    return { path, cleanup: () => cleanupWorkspace(path) };
}

function resolveAnalysisTimeout(timeoutMs: number | undefined): number {
    return timeoutMs ?? 1800000;
}

const DEFAULT_OPENCODE_ANALYSIS_ROOT = '/tmp/git-processor/opencode-analysis';

function buildFailedExecutionResult(error: Error & { stderr?: string }, executionTimeMs: number, model: string | undefined, prompt: string): AgentExecutionResult {
    return { success: false, error: error.message, executionTimeMs, logs: error.stderr || error.message, modifiedFiles: [], commitMessage: null, summary: undefined, modelUsed: model || 'unknown', prompt };
}

export class OpenCodeAgent implements Agent {
    readonly config: AgentConfig;
    readonly goalCapable = false;
    /** analyze() honours readOnlyWorkspacePath with runtime-enforced read-only repository tools. */
    readonly readOnlyRepositoryInspection = true;
    private readonly timeoutMs: number;

    constructor(config: AgentConfig) {
        this.config = config;
        this.timeoutMs = parseInt(process.env.OPENCODE_TIMEOUT_MS || String(DEFAULT_AGENT_EXECUTION_TIMEOUT_MS), 10);
    }

     
    /** The capability map decides whether library items reach this runtime; skipped ones are recorded. */
    async executeTask(options: AgentTaskOptions): Promise<AgentExecutionResult> {
        return executeWithExtensions(this.config, options, prepared => this.executeTaskWithoutExtensions(prepared));
    }

    private async executeTaskWithoutExtensions(options: AgentTaskOptions): Promise<AgentExecutionResult> {
        assertToolPolicySupported(options);
        const { worktreePath, issueRef, prompt: rawCustomPrompt, model, systemPrompt, isRetry = false, retryReason, branchName, issueDetails, onSessionId, onContainerId, taskId, prNumber, metadata, toolPolicy } = options;
        // No native web switch: the restriction is best effort through the prompt.
        const customPrompt = withPromptOnlyToolPolicy(rawCustomPrompt, toolPolicy);
        const startTime = Date.now();
        const effectiveModel = model || this.config.defaultModel;
        const repo = `${issueRef.repoOwner}/${issueRef.repoName}`;
        let prompt: string | undefined;

        logger.info({ issueNumber: issueRef.number, repository: repo, worktreePath, dockerImage: this.config.dockerImage, agentAlias: this.config.alias, isRetry, retryReason }, isRetry ? 'Starting OpenCode agent execution (RETRY)...' : 'Starting OpenCode agent execution...');

        try {
            prompt = buildOpenCodePrompt({
                customPrompt,
                issueRef,
                branchName,
                modelName: effectiveModel,
                issueDetails,
                isRetry,
                retryReason,
                systemPrompt
            });
            await setWorktreeOwnership(worktreePath, issueRef.number);
            const worktreeGitContent = verifyWorktreeStructure(worktreePath, issueRef.number);
            const { githubToken, gitMountArgs } = await prepareAgentGitAccess(options);
            const runSpec = await this.buildRunSpec({ worktreePath, githubToken, gitMountArgs, modelName: effectiveModel, issueNumber: issueRef.number, taskId, toolPolicy });

            const { result, usageMetrics } = await executeWithUsageTracking(
                'opencode',
                async () => runAgent(this.config, runSpec, { agentAlias: this.config.alias, extensionAgentLaunch: isExtensionAgentLaunch(options), diagnostics: { provider: this.config.type, agent: this.config.id, configPath: this.config.configPath, credentials: this.config.envVars },
                    // MCP tokens and stdio secrets reach the runtime through its process environment, by name only.
                    ...(toolPolicy && { extraEnvVars: openCodeToolPolicyArgs(toolPolicy).env }),
                    timeout: this.timeoutMs,
                    cwd: worktreePath,
                    onSessionId,
                    onContainerId,
                    worktreePath,
                    stdinData: prompt,
                    taskId,
                    streamToRedis: true,
                    preserveOutputOnTimeout: true,
                    model: effectiveModel
                })
            );

            const executionTime = Date.now() - startTime;
            const parsedOutput = this.parseOpenCodeJsonl(result.stdout);
            const modelUsed = parsedOutput.modelUsed || effectiveModel || 'unknown';
            const completed = attachComputeUsage<AgentExecutionResult>(
                this.buildExecutionResponse({ result, parsedOutput, executionTime, modelUsed, prompt, usageMetrics }), result);
            // Verification runs before the log is written, so a verification failure
            // is recorded once, on the response that carries the run's tokens and cost.
            const response = this.reportExecutionOutcome({ response: completed, issueNumber: issueRef.number, exitCode: result.exitCode, stderr: result.stderr, error: parsedOutput.error, modelUsed, worktreePath, worktreeGitContent });

            await this.persistExecutionLogSafely({ response, executionTime, modelUsed, prompt, issueRef, taskId, prNumber, isRetry, retryReason, usageMetrics, metadata });

            return response;
        } catch (error) {
            // A capacity wait is not a provider failure: the job defers or reports the wait.
            if (error instanceof UsageLimitError || isAgentCapacityError(error)) throw error;
            const executionTime = Date.now() - startTime;
            const err = error as Error & { stderr?: string };
            logger.error({ issueNumber: issueRef.number, repository: repo, executionTime, error: err.message, agentAlias: this.config.alias }, 'Error during OpenCode agent execution');
            const persistedPrompt = prompt ?? customPrompt ?? '';
            const response = buildFailedExecutionResult(err, executionTime, effectiveModel, persistedPrompt);
            await this.persistExecutionLogSafely({ response, executionTime, modelUsed: response.modelUsed, prompt: persistedPrompt, issueRef, taskId, prNumber, isRetry, retryReason, metadata });
            return response;
        }
    }

    /** Logs the outcome and returns the response, failed when post-execution verification throws. */
    private reportExecutionOutcome(params: { response: AgentExecutionResult; issueNumber: number; exitCode: number | null | undefined; stderr: string; error: string | undefined; modelUsed: string; worktreePath: string; worktreeGitContent: ReturnType<typeof verifyWorktreeStructure> }): AgentExecutionResult {
        const { response, issueNumber, exitCode, stderr, error, modelUsed, worktreePath, worktreeGitContent } = params;
        if (!response.success) {
            logger.error({ issueNumber, exitCode, stderr, agentAlias: this.config.alias, error }, 'OpenCode agent execution failed');
            return response;
        }
        try {
            verifyWorktreePostExecution(worktreePath, issueNumber, worktreeGitContent);
        } catch (verificationError) {
            const message = (verificationError as Error).message;
            logger.error({ issueNumber, model: modelUsed, agentAlias: this.config.alias, error: message }, 'OpenCode post-execution verification failed');
            return { ...response, success: false, error: message };
        }
        logger.info({ issueNumber, model: modelUsed, agentAlias: this.config.alias }, 'OpenCode agent execution succeeded');
        return response;
    }

    async analyze(prompt: string, options?: AnalyzeOptions): Promise<AnalysisResult> {
        const { context, model, taskId, taskNumber, prNumber, executionType, correlationId, repository, metadata, suppressLlmLog, readOnlyWorkspacePath, allowReadOnlyCommands, responseFormat = 'text', timeoutMs } = options || {};
        const startTime = Date.now();
        const effectiveModel = model || this.config.defaultModel || 'unknown';
        const suffix = buildAnalysisSafetySuffix(responseFormat, allowReadOnlyCommands === true, readOnlyWorkspacePath);
        const analysisPrompt = context ? `${prompt}\n\nContext:\n${context}${suffix}` : `${prompt}${suffix}`;
        let analysisWorkspace: OpenCodeAnalysisWorkspace | undefined;
        let analysisConfigPath: string | undefined;
        try {
            const remoteScratch = !readOnlyWorkspacePath && !getAgentRuntime(this.config).capabilities.supportsBindMounts;
            analysisWorkspace = resolveOpenCodeAnalysisWorkspace(
                remoteScratch ? DEFAULT_OPENCODE_ANALYSIS_ROOT : readOnlyWorkspacePath,
                () => this.ensureAnalysisWorkspace(),
                workspacePath => this.cleanupAnalysisWorkspace(workspacePath)
            );
            analysisConfigPath = this.createAnalysisConfigSnapshot();
            const analysisDataPath = this.resolveAnalysisDataPath();
            const runSpec = await this.buildRunSpec({ worktreePath: analysisWorkspace.path, ...await prepareAnalysisGitAccess(options, analysisWorkspace.path, this.config), modelName: effectiveModel === 'unknown' ? undefined : effectiveModel, issueNumber: 0, taskId, executionType, readOnlyWorkspace: true, repositoryInspection: !!readOnlyWorkspacePath && allowReadOnlyCommands === true, configPath: analysisConfigPath, dataPath: analysisDataPath });
            runSpec.workspace.kind = readOnlyWorkspacePath ? 'repository' : 'scratch';
            const { result, usageMetrics } = await executeWithUsageTracking(
                'opencode',
                async () => runAgent(this.config, runSpec, { agentAlias: this.config.alias, diagnostics: { provider: this.config.type, agent: this.config.id, configPath: this.config.configPath, credentials: this.config.envVars }, timeout: resolveAnalysisTimeout(timeoutMs), stdinData: analysisPrompt, taskId, model: effectiveModel === 'unknown' ? undefined : effectiveModel }),
                { alias: this.config.alias, skipUsageTracking: options?.skipUsageTracking }
            );
            const executionTimeMs = Date.now() - startTime;
            const parsedOutput = this.parseOpenCodeJsonl(result.stdout);
            const analysis = evaluateOpenCodeAnalysis({
                parsedOutput,
                processResult: result,
                effectiveModel,
                executionTimeMs,
            });
            if (!suppressLlmLog) {
                await this.persistAnalysisLogSafely({ executionType, modelUsed: analysis.modelUsed, executionTimeMs, success: analysis.success, error: analysis.success ? undefined : analysis.errorMsg, sessionId: parsedOutput.sessionId, taskId, correlationId, repository, metadata, taskNumber, prNumber, tokenUsage: parsedOutput.tokenUsage, costUsd: parsedOutput.cost, usageMetrics });
            }
            return analysis.result;
        } catch (error) {
            const executionTimeMs = Date.now() - startTime;
            const err = error as Error;
            logger.error({ agentAlias: this.config.alias, error: err.message, executionTimeMs }, 'OpenCode lightweight analysis failed');
            if (!suppressLlmLog) {
                await this.persistAnalysisLogSafely({ executionType, modelUsed: effectiveModel, executionTimeMs, success: false, error: err.message, taskId, correlationId, repository, metadata, taskNumber, prNumber });
            }
            return { response: '', modelUsed: effectiveModel, executionTimeMs, success: false, error: err.message };
        } finally {
            analysisWorkspace?.cleanup();
            if (analysisConfigPath) this.cleanupAnalysisConfigSnapshot(analysisConfigPath);
        }
    }

    async healthCheck(): Promise<boolean> {
        try {
            return await agentDockerImageExists(this.config.dockerImage, 10000);
        } catch (error) {
            logger.error({ agentAlias: this.config.alias, error: (error as Error).message }, 'OpenCode health check failed');
            return false;
        }
    }

    private parseOpenCodeJsonl(output: string): ParsedOpenCodeOutput {
        return parseOpenCodeJsonl(output);
    }

    private async persistExecutionLog(opts: {
        response: AgentExecutionResult;
        executionTime: number;
        modelUsed: string;
        prompt: string;
        issueRef: { number: number; repoOwner: string; repoName: string };
        taskId?: string;
        prNumber?: number;
        isRetry: boolean;
        retryReason?: string;
        usageMetrics?: UsageTrackingMetrics | null;
        metadata?: Record<string, unknown>;
    }): Promise<void> {
        const { response, executionTime, modelUsed, issueRef, taskId, prNumber, isRetry, retryReason, usageMetrics, metadata } = opts;
        const repository = `${issueRef.repoOwner}/${issueRef.repoName}`;
        await persistLlmLog(createLlmLogFromAgentExecution({
            ...resolveTaskLogAttribution(metadata, buildTaskWorkRef(taskId, issueRef.number, repository, prNumber), { isRetry, retryReason }),
            modelUsed,
            executionTimeMs: executionTime,
            success: response.success,
            tokenUsage: response.tokenUsage,
            costUsd: response.providerCostUsd,
            error: response.success ? undefined : (response.error || 'Execution failed'),
            sessionId: response.sessionId,
            draftId: taskId,
            repository,
            agentAlias: this.config.alias,
            ...formatUsageMetrics(usageMetrics),
        }));
    }

    private buildExecutionResponse(params: {
        result: Awaited<ReturnType<typeof runAgent>>;
        parsedOutput: ReturnType<typeof parseOpenCodeJsonl>;
        executionTime: number;
        modelUsed: string;
        prompt: string;
        usageMetrics: UsageTrackingMetrics | null;
    }): AgentExecutionResult {
        const { result, parsedOutput, executionTime, modelUsed, prompt, usageMetrics } = params;
        const terminationReason = resolveAgentTerminationReason({ timedOut: result.timedOut, costCapExceeded: result.costCapExceeded, watchdogTrip: result.watchdogTrip, error: parsedOutput.error || result.stderr });
        const success = result.exitCode === 0 && !parsedOutput.error && !terminationReason;
        const errorText = success ? undefined : (resolveOpenCodeFailureReason(parsedOutput, result.stderr) || result.stderr || `OpenCode exited with code ${result.exitCode ?? 'unknown'}`);
        return {
            success,
            executionTimeMs: executionTime,
            logs: result.stdout + (result.stderr ? `\n\nSTDERR:\n${result.stderr}` : ''),
            exitCode: result.exitCode,
            rawOutput: result.stdout,
            modelUsed,
            sessionId: parsedOutput.sessionId,
            conversationLog: parsedOutput.conversationLog,
            modifiedFiles: [],
            commitMessage: null,
            summary: parsedOutput.summary,
            prompt,
            error: errorText,
            terminationReason,
            tokenUsage: parsedOutput.tokenUsage,
            ...(parsedOutput.cost !== undefined && { cost: parsedOutput.cost, providerCostUsd: parsedOutput.cost }),
            usageMetrics: usageMetrics ?? undefined
        };
    }

    private async persistExecutionLogSafely(opts: Parameters<OpenCodeAgent['persistExecutionLog']>[0]): Promise<void> {
        try {
            await this.persistExecutionLog(opts);
        } catch (persistError) {
            logger.warn({ agentAlias: this.config.alias, error: (persistError as Error).message }, 'Failed to persist OpenCode execution log');
        }
    }

    private async persistAnalysisLogSafely(opts: {
        executionType?: string;
        modelUsed: string;
        executionTimeMs: number;
        success: boolean;
        error?: string;
        sessionId?: string;
        taskId?: string;
        correlationId?: string;
        repository?: string;
        metadata?: Record<string, unknown>;
        taskNumber?: number;
        prNumber?: number;
        tokenUsage?: AgentExecutionResult['tokenUsage'];
        costUsd?: number;
        usageMetrics?: UsageTrackingMetrics | null;
    }): Promise<void> {
        try {
            await persistLlmLog(createLlmLogFromAnalysis({
                executionType: (opts.executionType || 'other') as ExecutionType,
                modelUsed: opts.modelUsed,
                executionTimeMs: opts.executionTimeMs,
                success: opts.success,
                tokenUsage: opts.tokenUsage,
                costUsd: opts.costUsd,
                error: opts.success ? undefined : opts.error,
                sessionId: opts.sessionId,
                draftId: opts.taskId,
                correlationId: opts.correlationId,
                repository: opts.repository,
                metadata: opts.metadata,
                agentAlias: this.config.alias,
                ...formatUsageMetrics(opts.usageMetrics),
                workRef: buildAnalysisWorkRef(opts.executionType, opts.taskId, opts.repository, { taskNumber: opts.taskNumber, prNumber: opts.prNumber }),
            }));
        } catch (persistError) {
            logger.warn({ agentAlias: this.config.alias, error: (persistError as Error).message }, 'Failed to persist OpenCode analysis log');
        }
    }

    private ensureAnalysisWorkspace(): string {
        const workspace = this.createAnalysisTempDir('workspace-');
        try {
            const runAsNode = process.getuid?.() === 0;
            if (runAsNode) fs.chownSync(workspace, 1000, 1000);
            const execOptions = { cwd: workspace, stdio: 'pipe' as const, ...(runAsNode ? { uid: 1000, gid: 1000 } : {}) };
            execSync('git init', execOptions);
            execSync('git config user.email "opencode@propr.dev"', execOptions);
            execSync('git config user.name "OpenCode Analysis"', execOptions);
        } catch (initError) {
            logger.warn({ error: (initError as Error).message }, 'Failed to initialize OpenCode analysis workspace');
        }
        return workspace;
    }

    private cleanupAnalysisWorkspace(workspace: string): void {
        if (!this.isAnalysisTempPath(workspace)) return;
        try {
            fs.rmSync(workspace, { recursive: true, force: true });
        } catch (cleanupError) {
            logger.warn({ workspace, error: (cleanupError as Error).message }, 'Failed to remove OpenCode analysis workspace');
        }
    }

    private createAnalysisConfigSnapshot(): string {
        const sourceConfigPath = resolveAgentLaunchConfigPath(this.config);
        const snapshotPath = this.createAnalysisTempDir('config-');
        try {
            if (!this.isUsableAnalysisConfigPath(sourceConfigPath)) {
                fs.rmSync(snapshotPath, { recursive: true, force: true });
                logger.info({ sourceConfigPath, agentAlias: this.config.alias }, 'OpenCode config path is not visible to this process; mounting host config path directly for analysis');
                return sourceConfigPath;
            }
            fs.cpSync(sourceConfigPath, snapshotPath, { recursive: true, force: true });
            const runAsNode = process.getuid?.() === 0;
            if (runAsNode) fs.chownSync(snapshotPath, 1000, 1000);
        } catch (error) {
            logger.warn({ sourceConfigPath, snapshotPath, agentAlias: this.config.alias, error: (error as Error).message }, 'Failed to copy OpenCode config for analysis');
        }
        return snapshotPath;
    }

    private isUsableAnalysisConfigPath(configPath: string): boolean {
        if (!fs.existsSync(configPath)) return false;
        try {
            const stat = fs.statSync(configPath);
            if (!stat.isDirectory()) return true;
            return fs.readdirSync(configPath).length > 0;
        } catch {
            return false;
        }
    }

    private cleanupAnalysisConfigSnapshot(configPath: string): void {
        if (!this.isAnalysisTempPath(configPath)) return;
        try {
            fs.rmSync(configPath, { recursive: true, force: true });
        } catch (cleanupError) {
            logger.warn({ configPath, error: (cleanupError as Error).message }, 'Failed to remove OpenCode analysis config snapshot');
        }
    }

    private createAnalysisTempDir(prefix: string): string {
        const root = (process.env.OPENCODE_ANALYSIS_ROOT || DEFAULT_OPENCODE_ANALYSIS_ROOT).replace(/\/+$/, '');
        fs.mkdirSync(root, { recursive: true, mode: 0o755 });
        try { fs.chmodSync(root, 0o755); } catch { /* best-effort */ }
        return fs.mkdtempSync(`${root}/${prefix}`);
    }

    private isAnalysisTempPath(targetPath: string): boolean {
        const root = path.resolve((process.env.OPENCODE_ANALYSIS_ROOT || DEFAULT_OPENCODE_ANALYSIS_ROOT).replace(/\/+$/, ''));
        const resolved = path.resolve(targetPath);
        const rel = path.relative(root, resolved);
        return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
    }

    private resolveAnalysisDataPath(): string | undefined {
        if (process.env.HOST_OPENCODE_DATA_DIR && !isManagedAgentConfigPath(this.config.configPath)) return undefined;
        if (this.config.envVars?.XDG_DATA_HOME) return undefined;
        const sourceConfigPath = resolveAgentLaunchConfigPath(this.config).replace(/\/+$/, '');
        if (!sourceConfigPath.endsWith('/.config/opencode')) return undefined;
        return `${sourceConfigPath.slice(0, -'/.config/opencode'.length)}/.local/share/opencode`;
    }

    private async buildDockerArgs(params: Omit<OpenCodeDockerArgsParams, 'config' | 'ensureConfigPath'>): Promise<string[]> {
        return renderDockerRunArgs(await this.buildRunSpec(params));
    }

    private async buildRunSpec(params: Omit<OpenCodeDockerArgsParams, 'config' | 'ensureConfigPath'>): Promise<AgentRunSpec> {
        return buildOpenCodeRunSpec({
            ...params,
            config: this.config,
            ensureConfigPath: (configPath) => this.ensureHostConfigPath(configPath)
        });
    }

    private ensureHostConfigPath(configPath: string): void {
        try {
            if (!fs.existsSync(configPath)) {
                fs.mkdirSync(configPath, { recursive: true, mode: 0o700 });
                logger.info({ configPath, agentAlias: this.config.alias }, 'Created missing OpenCode config directory before Docker mount');
            }
        } catch (error) {
            logger.warn({ configPath, agentAlias: this.config.alias, error: (error as Error).message }, 'Failed to ensure OpenCode config directory before Docker mount');
        }
    }
}
