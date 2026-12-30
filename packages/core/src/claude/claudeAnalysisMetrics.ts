import type { ClaudeCodeResponse } from './claudeService.js';
import type { ConversationStep } from '../utils/llmMetrics.types.js';
import type { UsageTrackingMetrics } from '../agents/impl/utils/index.js';
import type { IssueRef } from './prompts/promptGenerator.js';

export function buildLlmMetricsPayload(claudeResult: ClaudeCodeResponse, fallbackModel: string) {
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

export function mapUsageMetrics(usageMetrics: UsageTrackingMetrics | null | undefined) {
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

export function buildWorkRef(opts: {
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
