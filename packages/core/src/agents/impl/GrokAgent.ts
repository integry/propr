import { existsSync } from 'node:fs';
import { isManagedAgentConfigPath } from '@propr/shared';
import { MAX_RETURNED_CREDENTIAL_BYTES, readRegularFileInside } from '../credentials/broker.js';
import { hasGrokSubscription } from '../credentials/pastedCredentials.js';
import { randomUUID } from 'node:crypto';
import type { Agent, AgentConfig, AgentExecutionResult, AgentTaskOptions, AnalysisResult, AnalyzeOptions } from '../types.js';
import { prepareAgentGitAccess, buildAgentGitCredentialArgs } from '../agentGitAccess.js';
import { withPromptOnlyToolPolicy } from '../agentToolPolicy.js';
import { AGENT_WORKSPACE_PATH, AgentRunSpecBuilder, agentRunNetwork } from '../runtime/agentRunSpec.js';
import { runAgent } from '../runtime/registry.js';
import { AgentConfigPathUnavailableError, resolveConfigPath } from '../../config/agentConfigPaths.js';
import { applyAgentRunLaunchWrapper } from '../../claude/docker/repoSetupWrapper.js';
import { setWorktreeOwnership, verifyWorktreeStructure, verifyWorktreePostExecution } from '../../claude/claudeHelpers.js';
import { executeWithExtensions } from '../../extensions/extensionLaunch.js';
import { resolveAgentContainerResources } from '../agentContainerResources.js';
import { DEFAULT_AGENT_EXECUTION_TIMEOUT_MS } from '../constants.js';
import { buildPromptWithRetryContext } from './utils/vibeAgentHelpers.js';
import { buildAnalysisSafetySuffix, executeWithUsageTracking } from './utils/index.js';

import { buildAnalysisWorkRef, buildTaskWorkRef, createLlmLogFromAnalysis, formatUsageMetrics, persistLlmLog, resolveTaskLogAttribution } from '../../utils/llmLogger.js';
import type { ExecutionType } from '../../utils/llmMetrics.types.js';
import { grokArgs, parseGrokOutput } from './utils/grokOutput.js';
import { grokFailureFromStderr, grokFailureMessage } from './utils/grokErrors.js';
import { agentDockerImageExists } from '../../claude/docker/dockerImagePresence.js';
import { resolveAgentTerminationReason } from '../termination.js';

export class GrokAgent implements Agent {
    readonly goalCapable = false;
    constructor(readonly config: AgentConfig) {}

    private addCredentials(builder: AgentRunSpecBuilder, extraEnvVars: Record<string, string>): void {
        let apiKey = this.config.envVars?.XAI_API_KEY?.trim() || process.env.XAI_API_KEY?.trim();
        try {
            const source = resolveConfigPath(this.config.configPath);
            if (apiKey) {
                const auth = readRegularFileInside(source, 'auth.json', MAX_RETURNED_CREDENTIAL_BYTES);
                if (auth && auth !== 'oversized' && hasGrokSubscription(auth.content)) apiKey = undefined;
            }
            if (isManagedAgentConfigPath(this.config.configPath)) builder.env('PROPR_MANAGED_CREDENTIALS', '1');
            if (!apiKey || existsSync(source)) builder.credentialBind(source, '/home/node/.grok', false, { provider: 'grok', store: 'config', perRun: true });
        } catch (error) {
            if (!apiKey || !(error instanceof AgentConfigPathUnavailableError)) throw error;
        }
        if (apiKey) {
            extraEnvVars.XAI_API_KEY = apiKey;
            builder.env('XAI_API_KEY');
        }
    }

    private async run(prompt: string, modelUsed: string, task?: AgentTaskOptions, analysis?: AnalyzeOptions): Promise<AgentExecutionResult> {
        const start = Date.now();
        const workspace = task?.worktreePath ?? '';
        const builder = new AgentRunSpecBuilder({
            agentType: 'grok', alias: this.config.alias, image: this.config.dockerImage,
            name: `grok-${randomUUID()}`, user: '0:0', stdin: true, network: agentRunNetwork('bridge'),
            workspace: { hostPath: workspace, containerPath: AGENT_WORKSPACE_PATH, readOnly: !task, mode: task ? undefined : 'none' },
        });
        const extraEnvVars: Record<string, string> = {};
        if (task) {
            const { githubToken, gitMountArgs } = await prepareAgentGitAccess(task);
            builder.workspaceMount().dockerOptions(gitMountArgs ?? [], 'git').dockerOptions(buildAgentGitCredentialArgs(), 'credential');
            if (githubToken) {
                extraEnvVars.GH_TOKEN = githubToken;
                extraEnvVars.GITHUB_TOKEN = githubToken;
                builder.env('GH_TOKEN').env('GITHUB_TOKEN');
            }
        } else builder.env('PROPR_REPO_SETUP', '0');
        this.addCredentials(builder, extraEnvVars);
        builder.command(...grokArgs(modelUsed));
        const spec = builder.build();
        if (task) applyAgentRunLaunchWrapper(spec, 'grok');
        else {
            spec.entrypoint = '/opt/propr/grok-entrypoint.sh';
            spec.resources = resolveAgentContainerResources();
        }
        const { result, usageMetrics } = await executeWithUsageTracking('grok', () => runAgent(this.config, spec, {
            stdinData: prompt, model: modelUsed, agentAlias: this.config.alias, taskId: task?.taskId ?? analysis?.taskId,
            diagnostics: { provider: 'grok', agent: this.config.id, configPath: this.config.configPath, credentials: extraEnvVars },
            onContainerId: task?.onContainerId, worktreePath: task?.worktreePath, extraEnvVars,
            streamToRedis: !!task, streamStderrToRedis: !!task, preserveOutputOnTimeout: true,
            timeout: analysis?.timeoutMs ?? DEFAULT_AGENT_EXECUTION_TIMEOUT_MS,
        }), { alias: this.config.alias, skipUsageTracking: analysis?.skipUsageTracking });
        const { failure: streamFailure, error: streamError, ...parsed } = parseGrokOutput(result.stdout);
        const terminationReason = resolveAgentTerminationReason(result);
        let error = streamError;
        if (terminationReason) error = `Grok execution stopped (${terminationReason})`;
        else if (result.exitCode !== 0) {
            const failure = streamFailure ?? grokFailureFromStderr(result.stderr);
            error = failure ? grokFailureMessage(failure) : `Grok exited with status ${result.exitCode}`;
        }
        if (parsed.sessionId) await task?.onSessionId?.(parsed.sessionId);
        const response: AgentExecutionResult = {
            ...parsed, success: !error, error, terminationReason, modelUsed,
            rawOutput: result.stdout, exitCode: result.exitCode, computeUsage: result.computeUsage,
            usageMetrics: usageMetrics ?? undefined, executionTimeMs: Date.now() - start,
            logs: [result.stdout, result.stderr].filter(Boolean).join('\n'), modifiedFiles: [],
        };
        if (!analysis?.suppressLlmLog) await this.recordRun(response, task, analysis);
        return response;
    }

    private async recordRun(response: AgentExecutionResult, task?: AgentTaskOptions, analysis?: AnalyzeOptions): Promise<void> {
        const repository = task ? `${task.issueRef.repoOwner}/${task.issueRef.repoName}` : analysis?.repository;
        const attribution = task
            ? resolveTaskLogAttribution(task.metadata, buildTaskWorkRef(task.taskId, task.issueRef.number, repository!, task.prNumber), {})
            : { executionType: (analysis?.executionType ?? 'other') as ExecutionType, metadata: analysis?.metadata,
                workRef: buildAnalysisWorkRef(analysis?.executionType, analysis?.taskId, repository, { taskNumber: analysis?.taskNumber, prNumber: analysis?.prNumber }) };
        const usage = formatUsageMetrics(response.usageMetrics);
        await persistLlmLog(createLlmLogFromAnalysis({
            ...attribution, modelUsed: response.modelUsed, success: response.success,
            executionTimeMs: response.executionTimeMs, error: response.error, sessionId: response.sessionId,
            costUsd: response.providerCostUsd, tokenUsage: response.tokenUsage, usageMetrics: usage.metrics,
            usageMetricRecords: usage.records, repository, agentAlias: this.config.alias,
            draftId: task?.taskId ?? analysis?.taskId, correlationId: analysis?.correlationId,
        }));
    }

    async executeTask(options: AgentTaskOptions): Promise<AgentExecutionResult> {
        return executeWithExtensions(this.config, options, async task => {
            const model = task.model || this.config.defaultModel || 'grok-4.7';
            await setWorktreeOwnership(task.worktreePath, task.issueRef.number);
            const before = verifyWorktreeStructure(task.worktreePath, task.issueRef.number);
            const prompt = buildPromptWithRetryContext(withPromptOnlyToolPolicy(task.prompt, task.toolPolicy), !!task.isRetry, task.retryReason);
            const result = await this.run(prompt, model, task);
            if (result.success) verifyWorktreePostExecution(task.worktreePath, task.issueRef.number, before);
            return result;
        });
    }

    async analyze(prompt: string, options?: AnalyzeOptions): Promise<AnalysisResult> {
        const model = options?.model || this.config.defaultModel || 'grok-4.7';
        const context = options?.context ? `\n\nContext:\n${options.context}` : '';
        const suffix = buildAnalysisSafetySuffix(options?.responseFormat ?? 'text', false, undefined);
        const result = await this.run(prompt + context + suffix, model, undefined, options);
        return { ...result, response: result.summary ?? '' };
    }

    async healthCheck(): Promise<boolean> {
        return agentDockerImageExists(this.config.dockerImage, 10_000).catch(() => false);
    }
}
