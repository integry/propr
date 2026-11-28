const AI_REVIEW_MARKER_PREFIX = '<!-- propr:ai-review ';
const AI_REVIEW_MARKER_SUFFIX = ' -->';

/**
 * Remove `<!-- propr:ai-review … -->` markers (and one preceding newline) without a
 * backtracking regex: the marker runs to the first `>` after it, which must close ` -->`.
 */
export function stripAiReviewMarkers(body: string): string {
    let out = '';
    let copied = 0;
    let nextGt = -1;
    let start = body.indexOf(AI_REVIEW_MARKER_PREFIX);
    while (start !== -1) {
        if (nextGt < start) nextGt = body.indexOf('>', start);
        if (nextGt === -1) break;
        const suffixStart = nextGt + 1 - AI_REVIEW_MARKER_SUFFIX.length;
        if (suffixStart >= start + AI_REVIEW_MARKER_PREFIX.length && body.startsWith(AI_REVIEW_MARKER_SUFFIX, suffixStart)) {
            const matchStart = start > copied && body[start - 1] === '\n' ? start - 1 : start;
            out += body.slice(copied, matchStart);
            copied = nextGt + 1;
            start = body.indexOf(AI_REVIEW_MARKER_PREFIX, copied);
        } else {
            start = body.indexOf(AI_REVIEW_MARKER_PREFIX, start + 1);
        }
    }
    return out + body.slice(copied);
}
