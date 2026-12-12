import type { AgentExecutionResult } from '../types.js';
import { normalizeAntigravityModelId, parseAntigravityJsonl } from './utils/antigravityOutputParser.js';
import { buildAntigravityConversationLog } from './utils/antigravityConversationLog.js';
import { splitAntigravityInvocations } from './utils/antigravityInvocations.js';
import { ANTIGRAVITY_GOAL_COMPLETE_MARKER, sumAntigravitySegmentUsage, type AntigravityGoalSegment } from './antigravityGoalStream.js';
import type { AntigravityGoalCompletion } from './antigravityNativeGoal.js';

/** What the goal protocol reports for one attempt. */
export type AntigravityGoalRun = AntigravityGoalCompletion & {
    conversationId?: string;
    segments: AntigravityGoalSegment[];
    lastResponse?: string;
};

interface ClaudeShapedEntry {
    type?: string;
    message?: { role?: string; content?: Array<{ type?: string; text?: unknown }> };
    [key: string]: unknown;
}

/** The goal-complete marker is a protocol signal for ProPR, never part of what a reader sees. */
export function stripAntigravityGoalMarker(text: string): string {
    return text.includes(ANTIGRAVITY_GOAL_COMPLETE_MARKER) ? text.split(ANTIGRAVITY_GOAL_COMPLETE_MARKER).join('').trim() : text;
}

function textBlocks(entry: ClaudeShapedEntry): Array<{ type: 'text'; text: string }> {
    return (entry.message?.content ?? [])
        .filter((block): block is { type: 'text'; text: string } => block?.type === 'text' && typeof block.text === 'string')
        .map(block => ({ type: 'text' as const, text: stripAntigravityGoalMarker(block.text) }))
        .filter(block => block.text.length > 0);
}

/**
 * One goal invocation's persisted entry, or null when it shows nothing.
 *
 * A goal step's invocation ends at a control boundary, which agy reports as an
 * ERROR result (`error: "interrupted"`); goal failures are reported by the
 * attempt itself. So a result's response is the invocation's answer, shown as
 * a normal assistant message, and an empty result or the init record is dropped.
 */
function goalLogEntry(entry: ClaudeShapedEntry): ClaudeShapedEntry | null {
    if (entry.type === 'system') return null;
    if (entry.type === 'result') {
        const content = textBlocks(entry);
        if (!content.length) return null;
        const { conversation_id: conversationId, session_id: sessionId } = entry;
        return { type: 'assistant', session_id: sessionId, conversation_id: conversationId, message: { role: 'assistant', content } };
    }
    if (entry.type !== 'assistant' || !Array.isArray(entry.message?.content)) return entry;
    const content = entry.message.content
        .map(block => (block?.type === 'text' && typeof block.text === 'string' ? { ...block, text: stripAntigravityGoalMarker(block.text) } : block))
        .filter(block => !(block?.type === 'text' && block.text === ''));
    return content.length ? { ...entry, message: { ...entry.message, content } } : null;
}

/**
 * The Claude-shaped trace of a goal attempt's recorded stream, as task runs
 * persist theirs (narration, tool calls and their results). Each invocation
 * is converted on its own: an interrupted invocation's narration must not be
 * superseded by a later invocation's terminal response, and on remote
 * runtimes each goal step is a separate run whose output is joined.
 */
export function antigravityGoalConversationLog(raw: string): unknown[] {
    return splitAntigravityInvocations(raw).flatMap(invocation =>
        (buildAntigravityConversationLog(parseAntigravityJsonl(invocation).conversationLog) as ClaudeShapedEntry[])
            .map(goalLogEntry)
            .filter((entry): entry is ClaudeShapedEntry => entry !== null));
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
        summary: run?.lastResponse === undefined ? undefined : stripAntigravityGoalMarker(run.lastResponse),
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
