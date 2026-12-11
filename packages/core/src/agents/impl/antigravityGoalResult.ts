import type { AgentExecutionResult } from '../types.js';
import {
    aggregateDeltaMessages,
    filterAntigravityAnalysisEvents,
    normalizeAntigravityModelId,
    parseAntigravityJsonl,
    type AntigravityOutputEvent,
} from './utils/antigravityOutputParser.js';
import { splitAntigravityInvocations } from './utils/antigravityInvocations.js';
import { sumAntigravitySegmentUsage, type AntigravityGoalSegment } from './antigravityGoalStream.js';
import type { AntigravityGoalCompletion } from './antigravityNativeGoal.js';

/** What the goal protocol reports for one attempt. */
export type AntigravityGoalRun = AntigravityGoalCompletion & {
    conversationId?: string;
    segments: AntigravityGoalSegment[];
    lastResponse?: string;
};

/**
 * Analysis events of a goal attempt's recorded stream. Each invocation is
 * filtered on its own: an interrupted invocation's narration must not be
 * superseded by a later invocation's terminal response.
 */
export function antigravityGoalConversationLog(raw: string): AntigravityOutputEvent[] {
    return splitAntigravityInvocations(raw).flatMap(invocation =>
        filterAntigravityAnalysisEvents(aggregateDeltaMessages(parseAntigravityJsonl(invocation).conversationLog)))
        // An empty ERROR result is an interrupt at a control boundary, not a failure.
        .filter(event => !('event' in event && event.event === 'result' && !event.result.response));
}

export function antigravityGoalAttemptResult(
    run: AntigravityGoalRun | undefined,
    { failure, raw, model: requestedModel, executionTimeMs }: { failure?: string; raw: string; model: string; executionTimeMs: number },
): AgentExecutionResult {
    const segments = run?.segments ?? [];
    const reportedModel = segments.map(segment => segment.model).filter(Boolean).pop();
    const model = reportedModel ? normalizeAntigravityModelId(reportedModel) : requestedModel;
    const conversationLog = antigravityGoalConversationLog(raw);
    const success = !failure && run?.status === 'completed';
    return {
        success,
        executionTimeMs,
        logs: raw,
        rawOutput: raw,
        summary: run?.lastResponse,
        conversationLog,
        modifiedFiles: [],
        commitMessage: null,
        sessionId: run?.conversationId,
        conversationId: run?.conversationId,
        modelUsed: model,
        providerModel: reportedModel ?? requestedModel,
        tokenUsage: sumAntigravitySegmentUsage(segments),
        exitCode: success ? 0 : 1,
        error: success ? undefined : failure || run?.error || 'Antigravity native goal did not complete',
        ...(!failure && run?.notStarted && { goalStepNotStarted: true }),
    };
}
