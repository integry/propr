import { topLevelMarkerLineIndexes } from './agentMarkerLines.js';

/**
 * The machine-readable line a `/fix` agent writes in its final message for
 * each selected review finding it declines instead of implementing:
 * `PROPR_DECLINED: <id> | <reason> | <one-paragraph explanation>`.
 * It follows the `PROPR_BLOCKED:` conventions: only a marker that starts a
 * top-level line counts, so a quoted or fenced example is left alone.
 */
export const DECLINE_MARKER = 'PROPR_DECLINED:';

/** The only reasons a selected finding may be declined for. */
/**
 * The `PROPR_BLOCKED:` marker (core's `BLOCKER_MARKER`). A top-level blocker
 * line ends a decline's explanation and is never removed with it, so blocker
 * detection still sees it in the published message.
 */
const BLOCKER_MARKER_LINE = 'PROPR_BLOCKED:';

export const DECLINE_REASONS = ['not_reproduced', 'already_fixed', 'contradicts_decision', 'immaterial'] as const;

export type DeclineReason = typeof DECLINE_REASONS[number];

/** Upper bound on the explanation ProPR quotes in the completion comment. */
export const DECLINE_EXPLANATION_MAX_LENGTH = 1500;

export function isDeclineReason(value: string): value is DeclineReason {
    return (DECLINE_REASONS as readonly string[]).includes(value);
}

/**
 * Every reason a recorded decline may carry: the reasons a `/fix` run may give,
 * plus `out_of_scope`, which only a finding validation gives (a finding it
 * demoted because it falls under a scope exclusion). A fix run may not use it.
 */
export const RECORDED_DECLINE_REASONS = [...DECLINE_REASONS, 'out_of_scope'] as const;

export type RecordedDeclineReason = typeof RECORDED_DECLINE_REASONS[number];

export function isRecordedDeclineReason(value: string): value is RecordedDeclineReason {
    return (RECORDED_DECLINE_REASONS as readonly string[]).includes(value);
}

/** One decline line as the agent wrote it; the host validates the id and reason. */
export interface DeclinedFindingReport {
    /** Upper-cased record identifier, e.g. `F3`; may name a record outside the selection. */
    id: string;
    /** Lower-cased reason as written; may be outside {@link DECLINE_REASONS}. */
    reason: string;
    /** Bounded explanation on one line; not yet secret-redacted. */
    explanation: string;
}

export interface DeclinedFindingExtraction {
    reports: DeclinedFindingReport[];
    /** The message with every decline line (and its continuation lines) removed. */
    prose: string;
}

function boundExplanation(text: string): string {
    const line = text.replace(/\s+/g, ' ').trim();
    if (line.length <= DECLINE_EXPLANATION_MAX_LENGTH) return line;
    return `${line.slice(0, DECLINE_EXPLANATION_MAX_LENGTH - 1).trimEnd()}…`;
}

function parseDeclineLine(text: string): DeclinedFindingReport {
    const [id = '', reason = '', ...explanation] = text.split('|');
    return {
        id: id.trim().toUpperCase(),
        reason: reason.trim().toLowerCase(),
        explanation: boundExplanation(explanation.join('|')),
    };
}

/**
 * Extracts the decline lines from an agent's final message. A decline's
 * explanation continues on the following non-blank lines until a blank line,
 * the next decline or a top-level `PROPR_BLOCKED:` line (which stays in the
 * prose). Every extracted line is removed from the returned prose,
 * whether or not its id and reason turn out to be valid; a message without
 * decline lines is returned unchanged.
 */
export function extractDeclinedFindings(message: string | null | undefined): DeclinedFindingExtraction {
    if (!message?.includes(DECLINE_MARKER)) return { reports: [], prose: message ?? '' };
    const lines = message.replace(/\r\n?/g, '\n').split('\n');
    const starts = topLevelMarkerLineIndexes(lines, DECLINE_MARKER);
    if (starts.length === 0) return { reports: [], prose: message };
    const stops = new Set([...starts, ...topLevelMarkerLineIndexes(lines, BLOCKER_MARKER_LINE)]);
    const removed = new Set<number>();
    const reports = starts.map(start => {
        const parts = [lines[start].trimStart().slice(DECLINE_MARKER.length)];
        removed.add(start);
        for (let index = start + 1; index < lines.length && lines[index].trim() && !stops.has(index); index++) {
            parts.push(lines[index]);
            removed.add(index);
        }
        return parseDeclineLine(parts.join(' '));
    });
    const prose = lines.filter((_, index) => !removed.has(index)).join('\n').replace(/\n{3,}/g, '\n\n').trim();
    return { reports, prose };
}

/** The message without its decline lines; unchanged when it has none. */
export function stripDeclinedFindingLines(message: string): string {
    return extractDeclinedFindings(message).prose;
}
