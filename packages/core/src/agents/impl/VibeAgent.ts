import { currentVibeModel } from '@propr/shared';
import { executeWithExtensions } from '../../extensions/extensionLaunch.js';
import { retireProviderRuntime } from '../../diagnostics/managedLogRuntime.js';
import { assertToolPolicySupported, vibeToolPolicyArgs, withPromptOnlyToolPolicy } from '../agentToolPolicy.js';
import fs from 'fs';
import { prepareAgentGitAccess, prepareAnalysisGitAccess } from '../agentGitAccess.js';
import logger from '../../utils/logger.js';
import { Agent, AgentConfig, AgentTaskOptions, AgentExecutionResult, AgentToolPolicy, AnalysisResult, AnalyzeOptions } from '../types.js';
import { agentDockerImageExists } from '../../claude/docker/dockerImagePresence.js';
import { getAgentRuntime, runAgent } from '../runtime/registry.js';
import { renderDockerRunArgs } from '../runtime/dockerRunArgs.js';
import type { AgentRunSpec } from '../runtime/types.js';
import { assembleVibeRunSpec } from './utils/vibeRunSpec.js';
import { verifyWorktreeStructure, verifyWorktreePostExecution, setWorktreeOwnership, UsageLimitError } from '../../claude/claudeHelpers.js';
import { isAgentCapacityError } from '../agentCapacity.js';
import { resolveConfigPath, loadSettings, AgentConfigPathUnavailableError } from '../../config/configManager.js';
import { persistLlmLog, createLlmLogFromAnalysis, buildTaskWorkRef, buildAnalysisWorkRef, formatUsageMetrics, resolveTaskLogAttribution } from '../../utils/llmLogger.js';
import { attachComputeUsage, buildAnalysisSafetySuffix, executeWithUsageTracking } from './utils/index.js';
import { parseVibeConversationLog, parseVibeOutput } from './utils/vibeOutputParser.js';
import { isSuccessfulVibeResult, splitVibeCliArgs, getDefaultVibeCliArgs, buildPromptWithRetryContext, buildLogMetadata, buildVibeFailureMessage, writeVibePromptFile, writeVibeSecretEnvFile, cleanupTempFile, buildVibeContainerName, resolveHostBindPath, getMistralApiKeyFromSettings, readLatestVibeSessionMessages, readLatestVibeSessionTokenUsage, ensureAnalysisWorkspace, prepareRuntimeHome, cleanupRuntimeHome, hasUsableVibeConfigDir, hasStructuredOutputArg, appendVibeExportDirArg, VIBE_CONTAINER_RUNTIME_HOME } from './utils/vibeAgentHelpers.js';
import type { ExecutionType } from '../../utils/llmMetrics.types.js';
import { AGENT_DEFAULT_VERSIONS } from '../version/types.js';
import { DEFAULT_AGENT_EXECUTION_TIMEOUT_MS } from '../constants.js';
import { NoDefaultModelConfiguredError } from '../../config/modelAliases.js';
import { resolveAgentTerminationReason } from '../termination.js';
import {
    REPOSITORY_SCOUT_PREFIXED_MCP_TOOLS,
} from './utils/repositoryScoutMcpServer.js';
import { buildVibeDockerEnvVars, vibeStdioSecretEnv } from './utils/vibeDockerEnvironment.js';

export { UsageLimitError };
export { parseVibeConversationLog, parseVibeOutput } from './utils/vibeOutputParser.js';
export { getMistralApiKeyFromSettings, readLatestVibeSessionTokenUsage } from './utils/vibeAgentHelpers.js';

const DEFAULT_VIBE_MAX_TURNS = 1000;
const CONTAINER_CONFIG_PATH = '/home/node/.vibe';

function buildFailedExecutionResult(error: Error & { stderr?: string }, executionTimeMs: number, model: string | undefined): AgentExecutionResult {
    return { success: false, error: error.message, executionTimeMs, logs: error.stderr || error.message, modifiedFiles: [], commitMessage: null, summary: undefined, modelUsed: model || 'unknown' };
}

interface VibeDockerArgsParams {
    worktreePath: string;
    githubToken: string;
    gitMountArgs?: string[];
    modelName?: string;
    mistralApiKey?: string;
    issueNumber: number;
    taskId?: string;
    executionType?: string;
    maxTurns?: number;
    mode?: 'execute' | 'analysis';
    remoteScratch?: boolean;
    promptFilePath?: string;
    envFilePath?: string;
    runtimeHomePath?: string;
    repositoryInspection?: boolean;
    toolPolicy?: AgentToolPolicy;
}

export class VibeAgent implements Agent {
    readonly config: AgentConfig;
    readonly goalCapable = false;
    /** analyze() honours readOnlyWorkspacePath with runtime-enforced read-only repository tools. */
    readonly readOnlyRepositoryInspection = true;
    private readonly maxTurns: number;
    private readonly timeoutMs: number;

    constructor(config: AgentConfig) {
        this.config = config;
        this.maxTurns = parseInt(process.env.VIBE_MAX_TURNS || String(DEFAULT_VIBE_MAX_TURNS), 10);
        this.timeoutMs = parseInt(process.env.VIBE_TIMEOUT_MS || String(DEFAULT_AGENT_EXECUTION_TIMEOUT_MS), 10);
    }

     
    /** The capability map decides whether library items reach this runtime; skipped ones are recorded. */
    async executeTask(options: AgentTaskOptions): Promise<AgentExecutionResult> {
        return executeWithExtensions(this.config, options, prepared => this.executeTaskWithoutExtensions(prepared));
    }

    private async executeTaskWithoutExtensions(options: AgentTaskOptions): Promise<AgentExecutionResult> {
        assertToolPolicySupported(options);
        const { worktreePath, issueRef, prompt: customPrompt, model, isRetry = false, retryReason, onSessionId, onContainerId, taskId, prNumber, metadata, toolPolicy } = options;
        const startTime = Date.now();
        const requestedModel = model || this.config.defaultModel;
        const effectiveModel = requestedModel && currentVibeModel(requestedModel);
        const repository = `${issueRef.repoOwner}/${issueRef.repoName}`;

        logger.info({ issueNumber: issueRef.number, repository, worktreePath, dockerImage: this.config.dockerImage, agentAlias: this.config.alias, isRetry, retryReason }, isRetry ? 'Starting Vibe agent execution (RETRY)...' : 'Starting Vibe agent execution...');

        let promptFilePath: string | undefined;
        let envFilePath: string | undefined;
        let runtimeHomePath: string | undefined;
        try {
            // No native web switch: the restriction is best effort through the prompt.
            const prompt = buildPromptWithRetryContext(withPromptOnlyToolPolicy(customPrompt, toolPolicy), isRetry, retryReason);
            promptFilePath = writeVibePromptFile(prompt);
            const mistralApiKey = await this.getMistralApiKey();
            runtimeHomePath = prepareRuntimeHome(taskId);
            await setWorktreeOwnership(worktreePath, issueRef.number);
            const worktreeGitContent = verifyWorktreeStructure(worktreePath, issueRef.number);
            const { githubToken, gitMountArgs } = await prepareAgentGitAccess(options);
            envFilePath = writeVibeSecretEnvFile({ mistralApiKey, githubToken });
            const runSpec = this.buildRunSpec({
                worktreePath,
                githubToken,
                gitMountArgs,
                modelName: effectiveModel,
                mistralApiKey,
                issueNumber: issueRef.number,
                taskId,
                promptFilePath,
                envFilePath,
                runtimeHomePath, toolPolicy
            });
            const { result, usageMetrics } = await executeWithUsageTracking(
                'vibe',
                async () => runAgent(this.config, runSpec, { agentAlias: this.config.alias, extensionAgentLaunch: !!options.extensions, diagnostics: this.diagnosticContext(runtimeHomePath, mistralApiKey, githubToken, toolPolicy),
                    // MCP tokens and the VIBE_MCP_SERVERS catalog reach the runtime through its process environment.
                    ...(toolPolicy && { extraEnvVars: vibeToolPolicyArgs(toolPolicy).env }),
                    timeout: this.timeoutMs,
                    cwd: worktreePath,
                    onSessionId,
                    onContainerId,
                    worktreePath,
                    taskId,
                    streamToRedis: true,
                    streamStderrToRedis: true,
                    preserveOutputOnTimeout: true,
                    model: effectiveModel,
                    streamExtraOutput: this.usesVibe3() ? undefined : () => readLatestVibeSessionMessages(runtimeHomePath)
                })
            );

            const executionTimeMs = Date.now() - startTime;
            const parsedOutput = parseVibeOutput(result.stdout);
            const conversationLog = parseVibeConversationLog(result.stdout);
            const tokenUsage = parsedOutput.tokenUsage || readLatestVibeSessionTokenUsage(runtimeHomePath, parsedOutput.sessionId);
            const modelUsed = parsedOutput.model || effectiveModel || 'unknown';
            const terminationReason = resolveAgentTerminationReason({ timedOut: result.timedOut, costCapExceeded: result.costCapExceeded, watchdogTrip: result.watchdogTrip, error: parsedOutput.error || result.stderr });
            const success = isSuccessfulVibeResult(result.exitCode, parsedOutput) && !terminationReason;
            const error = success ? undefined : buildVibeFailureMessage(result, parsedOutput);
            if (parsedOutput.sessionId && onSessionId) onSessionId(parsedOutput.sessionId);

            const response = attachComputeUsage<AgentExecutionResult>({
                success,
                executionTimeMs,
                logs: result.stdout + (result.stderr ? `\n\nSTDERR:\n${result.stderr}` : ''),
                exitCode: result.exitCode,
                rawOutput: result.stdout,
                modelUsed,
                modifiedFiles: [],
                commitMessage: null,
                summary: parsedOutput.summary,
                prompt,
                sessionId: parsedOutput.sessionId,
                conversationLog,
                error,
                terminationReason,
                tokenUsage,
                usageMetrics: usageMetrics ?? undefined
            }, result);

            const usage = formatUsageMetrics(usageMetrics);
            await persistLlmLog(createLlmLogFromAnalysis({
                ...resolveTaskLogAttribution(metadata, buildTaskWorkRef(taskId, issueRef.number, repository, prNumber), buildLogMetadata({ isRetry, retryReason }, result, !success)),
                modelUsed,
                executionTimeMs,
                success: response.success,
                tokenUsage,
                error: response.success ? undefined : (response.error || result.stderr || 'Execution failed'),
                sessionId: parsedOutput.sessionId,
                draftId: taskId,
                repository,
                agentAlias: this.config.alias,
                usageMetrics: usage.metrics,
                usageMetricRecords: usage.records,
            }));

            this.reportExecutionOutcome({ success: response.success, issueNumber: issueRef.number, exitCode: result.exitCode, stderr: result.stderr, error: response.error, modelUsed, worktreePath, worktreeGitContent });

            return response;
        } catch (error) {
            // A capacity wait is not a provider failure: the job defers or reports the wait.
            if (error instanceof UsageLimitError || isAgentCapacityError(error)) throw error;
            const executionTimeMs = Date.now() - startTime;
            const err = error as Error & { stderr?: string };
            logger.error({ issueNumber: issueRef.number, repository, executionTimeMs, error: err.message, agentAlias: this.config.alias }, 'Error during Vibe agent execution');
            return buildFailedExecutionResult(err, executionTimeMs, effectiveModel);
        } finally {
            cleanupTempFile(promptFilePath);
            cleanupTempFile(envFilePath);
            cleanupRuntimeHome(runtimeHomePath);
            retireProviderRuntime(this.config.id, runtimeHomePath);
        }
    }

    private reportExecutionOutcome(params: { success: boolean; issueNumber: number; exitCode: number | null | undefined; stderr: string; error: string | undefined; modelUsed: string; worktreePath: string; worktreeGitContent: ReturnType<typeof verifyWorktreeStructure> }): void {
        const { success, issueNumber, exitCode, stderr, error, modelUsed, worktreePath, worktreeGitContent } = params;
        if (success) {
            logger.info({ issueNumber, model: modelUsed, agentAlias: this.config.alias }, 'Vibe agent execution succeeded');
            verifyWorktreePostExecution(worktreePath, issueNumber, worktreeGitContent);
        } else {
            logger.error({ issueNumber, exitCode, stderr, agentAlias: this.config.alias, error }, 'Vibe agent execution failed');
        }
    }

    // eslint-disable-next-line complexity
    async analyze(prompt: string, options?: AnalyzeOptions): Promise<AnalysisResult> {
        const { context, model, taskId, taskNumber, prNumber, executionType, correlationId, repository, metadata, timeoutMs, responseFormat = 'text', suppressLlmLog, readOnlyWorkspacePath, allowReadOnlyCommands = false } = options || {};
        const startTime = Date.now();
        const requestedModel = model || this.config.defaultModel;
        const effectiveModel = requestedModel && currentVibeModel(requestedModel);
        if (!effectiveModel) throw new NoDefaultModelConfiguredError();
        const suffix = buildAnalysisSafetySuffix(responseFormat, allowReadOnlyCommands, readOnlyWorkspacePath);
        const analysisPrompt = context ? `${prompt}\n\nContext:\n${context}${suffix}` : `${prompt}${suffix}`;

        logger.info({ agentAlias: this.config.alias, promptLength: prompt.length, hasContext: !!context, requestedModel: model, taskId, executionType }, 'Running lightweight analysis via Vibe agent...');

        let analysisWorkspace: string | undefined;
        let promptFilePath: string | undefined;
        let envFilePath: string | undefined;
        let runtimeHomePath: string | undefined;
        try {
            analysisWorkspace = readOnlyWorkspacePath || ensureAnalysisWorkspace();
            promptFilePath = writeVibePromptFile(analysisPrompt);
            const mistralApiKey = await this.getMistralApiKey();
            const repositoryInspection = !!readOnlyWorkspacePath && allowReadOnlyCommands;
            const gitAccess = await prepareAnalysisGitAccess(options, analysisWorkspace, this.config);
            envFilePath = writeVibeSecretEnvFile({
                mistralApiKey,
                githubToken: gitAccess.githubToken,
            });
            runtimeHomePath = prepareRuntimeHome(taskId);
            const runSpec = this.buildRunSpec({
                worktreePath: analysisWorkspace,
                ...gitAccess,
                modelName: effectiveModel,
                mistralApiKey,
                issueNumber: 0,
                taskId,
                executionType,
                maxTurns: 5,
                mode: 'analysis',
                remoteScratch: !readOnlyWorkspacePath && !getAgentRuntime(this.config).capabilities.supportsBindMounts,
                promptFilePath,
                envFilePath,
                runtimeHomePath,
                repositoryInspection,
            });
            runSpec.workspace.kind = readOnlyWorkspacePath ? 'repository' : 'scratch';
            const { result, usageMetrics } = await executeWithUsageTracking(
                'vibe',
                async () => runAgent(this.config, runSpec, { agentAlias: this.config.alias, diagnostics: this.diagnosticContext(runtimeHomePath, mistralApiKey, gitAccess.githubToken),
                    timeout: timeoutMs ?? parseInt(process.env.VIBE_ANALYSIS_TIMEOUT_MS || '1800000', 10),
                    taskId,
                    model: effectiveModel
                }),
                { alias: this.config.alias, skipUsageTracking: options?.skipUsageTracking }
            );
            const executionTimeMs = Date.now() - startTime;
            const parsedOutput = parseVibeOutput(result.stdout);
            const tokenUsage = parsedOutput.tokenUsage || readLatestVibeSessionTokenUsage(runtimeHomePath, parsedOutput.sessionId);
            const analysisText = (parsedOutput.summary || '').trim();
            const success = !result.timedOut && isSuccessfulVibeResult(result.exitCode, parsedOutput) && !!analysisText;
            const usage = formatUsageMetrics(usageMetrics);
            const errorMsg = success ? undefined : buildVibeFailureMessage(result, parsedOutput);
            if (!suppressLlmLog) {
                await persistLlmLog(createLlmLogFromAnalysis({
                    executionType: (executionType || 'other') as ExecutionType,
                    modelUsed: parsedOutput.model || effectiveModel,
                    executionTimeMs,
                    success,
                    tokenUsage,
                    error: errorMsg,
                    sessionId: parsedOutput.sessionId,
                    draftId: taskId,
                    correlationId,
                    repository,
                    metadata: buildLogMetadata(metadata || {}, result, !success),
                    agentAlias: this.config.alias,
                    usageMetrics: usage.metrics,
                    usageMetricRecords: usage.records,
                    workRef: buildAnalysisWorkRef(executionType, taskId, repository, { taskNumber, prNumber }),
                }));
            }
            if (success) {
                return {
                    response: analysisText,
                    modelUsed: parsedOutput.model || effectiveModel,
                    executionTimeMs,
                    success: true,
                    tokenUsage,
                    sessionId: parsedOutput.sessionId
                };
            }
            return { response: '', modelUsed: effectiveModel, executionTimeMs, success: false, error: `Analysis failed: ${errorMsg}` };
        } catch (error) {
            const executionTimeMs = Date.now() - startTime;
            const err = error as Error;
            logger.error({ agentAlias: this.config.alias, error: err.message, executionTimeMs }, 'Lightweight analysis failed');
            return { response: '', modelUsed: effectiveModel, executionTimeMs, success: false, error: err.message };
        } finally {
            cleanupTempFile(promptFilePath);
            cleanupTempFile(envFilePath);
            cleanupRuntimeHome(runtimeHomePath);
            retireProviderRuntime(this.config.id, runtimeHomePath);
            if (analysisWorkspace && !readOnlyWorkspacePath) {
                try { fs.rmSync(analysisWorkspace, { recursive: true, force: true }); } catch { /* best-effort cleanup */ }
            }
        }
    }

    async healthCheck(): Promise<boolean> {
        logger.debug({ agentAlias: this.config.alias, dockerImage: this.config.dockerImage }, 'Running health check for Vibe agent...');
        try {
            const imageExists = await agentDockerImageExists(this.config.dockerImage, 10000);
            if (!imageExists) {
                logger.info({ agentAlias: this.config.alias, dockerImage: this.config.dockerImage }, 'Health check failed: Docker image not found');
                return false;
            }
            const { configPath } = this.resolveOptionalConfigPath();
            const mistralApiKey = await this.getMistralApiKey();
            const hasCredentials = !!mistralApiKey || (!!configPath && hasUsableVibeConfigDir(configPath, mistralApiKey));
            if (!hasCredentials) {
                logger.warn({ agentAlias: this.config.alias, configPath }, 'Health check warning: no Vibe credentials found (set MISTRAL_API_KEY or configure ~/.vibe)');
            }
            logger.info({ agentAlias: this.config.alias, dockerImage: this.config.dockerImage, imageExists, hasCredentials }, 'Health check passed');
            return true;
        } catch (error) {
            logger.error({ agentAlias: this.config.alias, error: (error as Error).message }, 'Health check failed with error');
            return false;
        }
    }

    private async getMistralApiKey(): Promise<string | undefined> {
        const explicitKey = process.env.MISTRAL_API_KEY?.trim() || this.config.envVars?.MISTRAL_API_KEY?.trim();
        if (explicitKey) return explicitKey;
        try {
            const settings = await loadSettings();
            return getMistralApiKeyFromSettings(settings);
        } catch (error) {
            logger.warn({ agentAlias: this.config.alias, error: (error as Error).message }, 'Failed to load Mistral API key from settings');
        }
        return undefined;
    }

    private usesVibe3(): boolean {
        return (this.config.cliVersionResolved || AGENT_DEFAULT_VERSIONS.vibe).startsWith('3.');
    }

    private getCliArgs(repositoryInspection: boolean, stream: boolean): string[] {
        const processArgs = process.env.VIBE_CLI_ARGS;
        const configuredArgs = processArgs ?? this.config.envVars?.VIBE_CLI_ARGS;
        const source = processArgs !== undefined ? 'process.env.VIBE_CLI_ARGS' : 'config.envVars.VIBE_CLI_ARGS';
        let args: string[];
        if (!configuredArgs?.trim()) {
            args = getDefaultVibeCliArgs(stream);
        } else {
            try { args = splitVibeCliArgs(configuredArgs); } catch (error) { throw new Error(`Invalid ${source}: ${(error as Error).message}`); }
            if (args.length === 0) {
                args = getDefaultVibeCliArgs(stream);
            } else if (!hasStructuredOutputArg(args)) {
                const allowNoJson = process.env.VIBE_ALLOW_UNSTRUCTURED === '1' || this.config.envVars?.VIBE_ALLOW_UNSTRUCTURED === '1';
                if (!allowNoJson) {
                    throw new Error(`${source} requires structured output. Add --output json or --output streaming or set VIBE_ALLOW_UNSTRUCTURED=1 to override.`);
                }
                logger.warn({ source, args }, 'VIBE_CLI_ARGS override does not select structured output; structured output parsing may degrade');
            }
        }
        if (repositoryInspection) {
            for (const tool of REPOSITORY_SCOUT_PREFIXED_MCP_TOOLS) {
                args.push('--enabled-tools', tool);
            }
        }
        return args;
    }

    /**
     * Vibe's config directory is optional when an API key is available, so an
     * unmapped containerized default is reported as absent rather than thrown;
     * callers that need the directory rethrow `unavailable`. The backend HOME
     * is never substituted.
     */
    private resolveOptionalConfigPath(): { configPath?: string; unavailable?: AgentConfigPathUnavailableError } {
        try {
            return { configPath: resolveConfigPath(process.env.VIBE_CONFIG_PATH || this.config.configPath) };
        } catch (error) {
            if (error instanceof AgentConfigPathUnavailableError) return { unavailable: error };
            throw error;
        }
    }

    private diagnosticContext(nativeRoot: string | undefined, mistralApiKey?: string, githubToken?: string, toolPolicy?: AgentToolPolicy) {
        const { configPath } = this.resolveOptionalConfigPath();
        const hasUsableConfig = !!configPath && hasUsableVibeConfigDir(configPath, mistralApiKey);
        return { provider: this.config.type, agent: this.config.id, configPath, nativeRoot,
            authenticationRoot: hasUsableConfig ? configPath : nativeRoot, nativeCredentialContextComplete: !hasUsableConfig,
            credentials: { ...this.config.envVars, ...vibeStdioSecretEnv(toolPolicy), MISTRAL_API_KEY: mistralApiKey || '', GITHUB_TOKEN: githubToken || '' } };
    }

    private resolveCredentialsAndConfig(mistralApiKey?: string): { configPath: string | undefined; resolvedApiKey: string | undefined; hasUsableConfig: boolean; configMountArgs: string[] } {
        const { configPath, unavailable } = this.resolveOptionalConfigPath();
        const resolvedApiKey = mistralApiKey || process.env.MISTRAL_API_KEY?.trim() || this.config.envVars?.MISTRAL_API_KEY?.trim();
        // Directory credentials are required without an API key.
        if (!configPath) {
            if (!resolvedApiKey) throw unavailable!;
            return { configPath, resolvedApiKey, hasUsableConfig: false, configMountArgs: [] };
        }
        const hasUsableConfig = hasUsableVibeConfigDir(configPath, resolvedApiKey);
        if (!resolvedApiKey && !hasUsableConfig) throw new Error(`Vibe agent "${this.config.alias}" has no credentials. Set MISTRAL_API_KEY or ensure ${configPath} contains valid Vibe config files.`);
        return { configPath, resolvedApiKey, hasUsableConfig, configMountArgs: hasUsableConfig ? ['-v', `${configPath}:${CONTAINER_CONFIG_PATH}:ro`] : [] };
    }

    private buildCliAndPromptArgs({ repositoryInspection, mode, maxTurns, promptFilePath, runtimeHomePath }: { repositoryInspection: boolean; mode: string; maxTurns: number; promptFilePath?: string; runtimeHomePath?: string }): { cliArgs: string[]; promptMountArgs: string[] } {
        const cliArgs = this.getCliArgs(repositoryInspection, mode === 'execute' && this.usesVibe3());
        appendVibeExportDirArg(cliArgs, !!runtimeHomePath && this.usesVibe3());
        if (!promptFilePath) return { cliArgs, promptMountArgs: [] };
        if (!cliArgs.some(arg => arg === '--max-turns' || arg.startsWith('--max-turns='))) cliArgs.push('--max-turns', String(maxTurns));
        const containerPromptPath = '/home/node/propr-prompt.txt';
        cliArgs.push('--prompt-file', containerPromptPath);
        return { cliArgs, promptMountArgs: ['-v', `${resolveHostBindPath(promptFilePath)}:${containerPromptPath}:ro`] };
    }

    /** The `docker run` argv of {@link buildRunSpec}. */
    private buildDockerArgs(params: VibeDockerArgsParams): string[] {
        return renderDockerRunArgs(this.buildRunSpec(params));
    }

    private buildRunSpec(params: VibeDockerArgsParams): AgentRunSpec {
        const { worktreePath, modelName, mistralApiKey, issueNumber, taskId, executionType, maxTurns = this.maxTurns, mode = 'execute', promptFilePath, envFilePath, runtimeHomePath, repositoryInspection = false } = params;
        if (repositoryInspection && mode !== 'analysis') throw new Error('Repository inspection requires analysis mode');
        const { configPath, hasUsableConfig, configMountArgs } = this.resolveCredentialsAndConfig(mistralApiKey);
        const cleanModelName = modelName?.includes(':') ? modelName.split(':').pop()! : modelName;
        const envVars = buildVibeDockerEnvVars(this.config, { cleanModelName, mode, maxTurns, runtimeHomePath, repositoryInspection, toolPolicy: params.toolPolicy });

        const containerName = buildVibeContainerName(this.config.alias, executionType || (issueNumber === 0 ? 'analysis' : `issue-${issueNumber}`), taskId, modelName);
        const workspaceMountMode = mode === 'analysis' ? 'ro' : 'rw';
        const { cliArgs, promptMountArgs } = this.buildCliAndPromptArgs({ repositoryInspection, mode, maxTurns, promptFilePath, runtimeHomePath });
        const runtimeHomeMountArgs = runtimeHomePath ? ['-v', `${resolveHostBindPath(runtimeHomePath)}:${VIBE_CONTAINER_RUNTIME_HOME}:rw`] : [];
        const cliArgsSource = (process.env.VIBE_CLI_ARGS ?? this.config.envVars?.VIBE_CLI_ARGS) ? 'custom' : 'default';
        logger.info({ issueNumber, agentAlias: this.config.alias, mode, dockerImage: this.config.dockerImage, configPath, configPathMounted: hasUsableConfig, workspaceMountMode, cliArgsSource, cliArgCount: cliArgs.length }, 'Docker args built for Vibe agent');
        return assembleVibeRunSpec({
            config: this.config, name: containerName, mode, worktreePath, repositoryInspection, gitMountArgs: params.gitMountArgs, remoteScratch: params.remoteScratch,
            configMountArgs, promptMountArgs, runtimeHomeMountArgs, envFilePath, envVars, cliArgs, toolPolicy: params.toolPolicy,
        });
    }

}
