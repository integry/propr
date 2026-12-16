import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { db } from '../../db/connection.js';
import { getExecutionOwnershipContext } from '../../claude/docker/dockerExecutionOwnership.js';
import { DotAgentQueue, type DotAgentWork, type DotAgentWorkState } from '../dot/DotAgentQueue.js';
import { readDotWorkerConfig } from '../dot/dotWorkerConfig.js';
import { applyDotWorktreePatch, assertCleanDotWorktree, worktreeRevision } from '../dot/dotWorktreePatch.js';
import type { Agent, AgentConfig, AgentTaskOptions, AgentExecutionResult, AnalyzeOptions, AnalysisResult } from '../types.js';

const DEFAULT_TIMEOUT_MS = 30 * 60 * 1000;
const MAX_TIMEOUT_MS = 60 * 60 * 1000;
const DOT_MODEL = 'dot-gpt-6.3-astra';

interface DotAgentDependencies {
    queue: Pick<DotAgentQueue, 'enqueue' | 'read' | 'cancel'>;
    workerConfigured(repository: string): boolean;
    now(): number;
    wait(signal?: AbortSignal): Promise<void>;
}

function configured(repository: string): boolean {
    return readDotWorkerConfig().some(worker => worker.repositories.includes(repository));
}

type WorkRequest = Omit<DotAgentWork, 'model' | 'id' | 'expiresAt'>;

export class DotAgent implements Agent {
    readonly goalCapable = false;
    readonly readOnlyRepositoryInspection = false;

    constructor(readonly config: AgentConfig, private readonly dependencies: DotAgentDependencies = {
        queue: new DotAgentQueue(db),
        workerConfigured: configured,
        now: Date.now,
        wait: signal => sleep(1_000, undefined, { signal }),
    }) {}

    healthCheck(): Promise<boolean> {
        return Promise.resolve(this.config.enabled && readDotWorkerConfig().length > 0);
    }

    private model(requested?: string): string {
        const selected = requested || this.config.defaultModel || DOT_MODEL;
        if (selected !== DOT_MODEL || !this.config.supportedModels.includes(selected)) {
            throw new Error('The configured Dot agent does not offer that model.');
        }
        return selected;
    }

    private async dispatch(request: WorkRequest, model: string, timeout = DEFAULT_TIMEOUT_MS): Promise<DotAgentWorkState> {
        if (!this.config.enabled || !this.dependencies.workerConfigured(request.repository)) {
            throw new Error('No Dot worker is configured for this repository.');
        }
        const id = randomUUID();
        const signal = getExecutionOwnershipContext()?.signal;
        const expiresAt = this.dependencies.now() + Math.min(MAX_TIMEOUT_MS, Math.max(1000, timeout));
        signal?.throwIfAborted();
        await this.dependencies.queue.enqueue({ ...request, model: model.replace(/^dot-/, ''), id, expiresAt });
        let received = false;
        try {
            while (this.dependencies.now() < expiresAt) {
                signal?.throwIfAborted();
                const run = await this.dependencies.queue.read(id);
                signal?.throwIfAborted();
                if (run?.result) {
                    received = true;
                    return run;
                }
                if (!run || run.state === 'cancelled' || run.state === 'expired') break;
                await this.dependencies.wait(signal);
            }
            throw new Error('The Dot worker did not report a result before the deadline.');
        } finally {
            if (!received) await this.dependencies.queue.cancel(id).catch(() => undefined);
        }
    }

    async executeTask(options: AgentTaskOptions): Promise<AgentExecutionResult> {
        const startedAt = this.dependencies.now();
        const model = this.model(options.model);
        const elapsed = () => this.dependencies.now() - startedAt;
        const { issueRef, taskId, prNumber, worktreePath, prompt, systemPrompt } = options;
        const repository = `${issueRef.repoOwner}/${issueRef.repoName}`.toLowerCase();
        try {
            if (options.executionMode === 'goal' || options.repositoryAccess === 'none' || options.toolPolicy) {
                throw new Error('Dot does not support native goals or these restricted execution modes.');
            }
            assertCleanDotWorktree(worktreePath);
            const baseSha = worktreeRevision(worktreePath);
            const run = await this.dispatch({
                repository, kind: 'execute', baseSha, prompt: systemPrompt ? `${systemPrompt}\n\n${prompt}` : prompt,
                taskId, issueNumber: issueRef.number > 0 ? issueRef.number : undefined, prNumber,
            }, model);
            const result = run.result!;
            const success = result.status === 'succeeded';
            getExecutionOwnershipContext()?.signal.throwIfAborted();
            if (worktreeRevision(worktreePath) !== baseSha) throw new Error('The ProPR worktree changed while Dot was working.');
            assertCleanDotWorktree(worktreePath);
            const modifiedFiles = success && result.patch ? applyDotWorktreePatch(worktreePath, baseSha, result.patch) : [];
            const logs = run.progress.map(step => `${step.stage}: ${step.message}`).join('\n');
            return { success, modifiedFiles, logs, summary: result.summary, modelUsed: model, executionTimeMs: elapsed(),
                ...(success ? {} : { error: 'The Dot worker reported that it could not complete this task.' }) };
        } catch (error) {
            return { success: false, modifiedFiles: [], logs: '', modelUsed: model, executionTimeMs: elapsed(),
                error: error instanceof Error ? error.message : 'Dot task execution failed.' };
        }
    }

    async analyze(prompt: string, options?: AnalyzeOptions): Promise<AnalysisResult> {
        const startedAt = this.dependencies.now();
        const model = this.model(options?.model);
        const elapsed = () => this.dependencies.now() - startedAt;
        try {
            if (!options?.repository || options.allowReadOnlyCommands) {
                throw new Error('Dot analysis requires an explicitly assigned repository and does not provide repository scout tools.');
            }
            const run = await this.dispatch({
                repository: options.repository.toLowerCase(), kind: 'analyze',
                prompt: options.context ? `${options.context}\n\n${prompt}` : prompt, taskId: options.taskId,
                issueNumber: options.taskNumber && options.taskNumber > 0 ? options.taskNumber : undefined,
                prNumber: options.prNumber, responseFormat: options.responseFormat,
                baseSha: options.readOnlyWorkspacePath ? worktreeRevision(options.readOnlyWorkspacePath) : undefined,
            }, model, options.timeoutMs);
            const result = run.result!;
            return { response: result.summary, success: result.status === 'succeeded', modelUsed: model, executionTimeMs: elapsed(),
                ...(result.status === 'failed' ? { error: 'The Dot worker reported that it could not complete this analysis.' } : {}) };
        } catch (error) {
            return { success: false, response: '', modelUsed: model, executionTimeMs: elapsed(),
                error: error instanceof Error ? error.message : 'Dot analysis failed.' };
        }
    }
}
