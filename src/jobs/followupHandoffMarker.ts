/**
 * Stable machine-readable markers that bind a GitHub comment to one follow-up
 * handoff incarnation. Kept dependency-free so the normal publication path can
 * embed them without pulling recovery modules into its import graph.
 */

// Declare just the marker identity here: even a type-only import of the store
// would make UI browser fixtures that consume the formatter require its
// server-side dependencies to have been built.
interface MarkerRecord {
    repository: string;
    pull_request: number;
    incarnation: string;
}

export function handoffCommentMarker(record: MarkerRecord): string {
    return `<!-- propr-followup-handoff:${record.repository}:${record.pull_request}:${record.incarnation} -->`;
}

/** Flags a marked comment as the normal path's own completion, as opposed to a recovery notice. */
export const HANDOFF_NORMAL_COMPLETION_MARKER = '<!-- propr-followup-handoff-delivery:normal-completion -->';

/**
 * Prefix for the normal completion comment. The external publication precedes
 * its durable checkpoint, so restart recovery finds a delivered completion by
 * this marker and checkpoints it instead of overwriting or duplicating it.
 */
export function normalCompletionHandoffMarkers(record: MarkerRecord | null | undefined): string {
    return record ? `${handoffCommentMarker(record)}\n${HANDOFF_NORMAL_COMPLETION_MARKER}` : '';
}

/** Flags a marked comment as the normal path's own failure notice. */
export const HANDOFF_NORMAL_FAILURE_MARKER = '<!-- propr-followup-handoff-delivery:normal-failure -->';

/**
 * Prefix for the normal error path's failure notice. The handoff settles only
 * after the notice is delivered, so restart recovery finds a delivered failure
 * by this marker and reconciles to the settlement's outcome instead of
 * requeueing the answered request or overwriting the notice.
 */
export function normalFailureHandoffMarkers(record: MarkerRecord | null | undefined): string {
    return record ? `${handoffCommentMarker(record)}\n${HANDOFF_NORMAL_FAILURE_MARKER}` : '';
}

/**
 * Compose a host-generated follow-up comment with its durable handoff markers
 * and optional fork-publication status. Keep the markers leading and the
 * heading/action row the first visible paragraph. The continuation links
 * belong immediately below that row, ahead of the substantive run report.
 */
export function formatFollowupPublicationComment(body: string, markers: string, publicationStatus?: string): string {
    if (publicationStatus) {
        const firstParagraphEnd = body.indexOf('\n\n');
        body = firstParagraphEnd < 0
            ? `${body}\n\n${publicationStatus}`
            : `${body.slice(0, firstParagraphEnd)}\n\n${publicationStatus}${body.slice(firstParagraphEnd)}`;
    }
    return markers ? `${markers}\n\n${body}` : body;
}
