import { topLevelMarkerLineIndexes } from './agentMarkerLines.js';
import { DECLINE_MARKER } from './declinedFindings.js';

/**
 * The machine-readable line a `/validate` agent writes in its final message
 * for each finding it tried to demonstrate:
 * `PROPR_VALIDATED: <id> | <verdict> | <what was run and what happened>`.
 * The same conventions as `PROPR_DECLINED:`: only a marker that starts a
 * top-level line counts, so a quoted or fenced example is left alone.
 */
export const VALIDATION_MARKER = 'PROPR_VALIDATED:';

/**
 * The verdicts a validation run may give a finding. `out_of_scope`: the
 * finding falls under a scope exclusion (the issue's "Out of scope" or
 * "Non-goals" section, the plan's constraints, or a `/scope` decision) and no
 * exception applies; it wins over a reproduction.
 */
export const VALIDATION_VERDICTS = ['confirmed', 'not_reproduced', 'not_testable', 'out_of_scope'] as const;

export type ValidationVerdict = typeof VALIDATION_VERDICTS[number];

/** Upper bound on the evidence ProPR quotes in the validation comment. */
export const VALIDATION_EVIDENCE_MAX_LENGTH = 1500;

const BLOCKER_MARKER_LINE = 'PROPR_BLOCKED:';

export function isValidationVerdict(value: string): value is ValidationVerdict {
    return (VALIDATION_VERDICTS as readonly string[]).includes(value);
}

/** One verdict line as the agent wrote it; the host validates the id and verdict. */
export interface ValidatedFindingReport {
    /** Upper-cased record identifier, e.g. `F3`. */
    id: string;
    /** Lower-cased verdict as written; may be outside {@link VALIDATION_VERDICTS}. */
    verdict: string;
    /** Bounded evidence on one line; not yet secret-redacted. */
    evidence: string;
}

export interface ValidatedFindingExtraction {
    reports: ValidatedFindingReport[];
    /** The message with every verdict line (and its continuation lines) removed. */
    prose: string;
}

function boundEvidence(text: string): string {
    const line = text.replace(/\s+/g, ' ').trim();
    if (line.length <= VALIDATION_EVIDENCE_MAX_LENGTH) return line;
    return `${line.slice(0, VALIDATION_EVIDENCE_MAX_LENGTH - 1).trimEnd()}…`;
}

function parseVerdictLine(text: string): ValidatedFindingReport {
    const [id = '', verdict = '', ...evidence] = text.split('|');
    return {
        id: id.trim().toUpperCase(),
        verdict: verdict.trim().toLowerCase(),
        evidence: boundEvidence(evidence.join('|')),
    };
}

/**
 * Extracts the verdict lines from an agent's final message. A verdict's
 * evidence continues on the following non-blank lines until a blank line, the
 * next verdict, or a top-level `PROPR_DECLINED:` or `PROPR_BLOCKED:` line. A
 * message without verdict lines is returned unchanged.
 */
export function extractValidatedFindings(message: string | null | undefined): ValidatedFindingExtraction {
    if (!message?.includes(VALIDATION_MARKER)) return { reports: [], prose: message ?? '' };
    const lines = message.replace(/\r\n?/g, '\n').split('\n');
    const starts = topLevelMarkerLineIndexes(lines, VALIDATION_MARKER);
    if (starts.length === 0) return { reports: [], prose: message };
    const stops = new Set([
        ...starts,
        ...topLevelMarkerLineIndexes(lines, BLOCKER_MARKER_LINE),
        ...topLevelMarkerLineIndexes(lines, DECLINE_MARKER),
    ]);
    const removed = new Set<number>();
    const reports = starts.map(start => {
        const parts = [lines[start].trimStart().slice(VALIDATION_MARKER.length)];
        removed.add(start);
        for (let index = start + 1; index < lines.length && lines[index].trim() && !stops.has(index); index++) {
            parts.push(lines[index]);
            removed.add(index);
        }
        return parseVerdictLine(parts.join(' '));
    });
    const prose = lines.filter((_, index) => !removed.has(index)).join('\n').replace(/\n{3,}/g, '\n\n').trim();
    return { reports, prose };
}
