import { createHash } from 'node:crypto';
import { normalizeWorkEvidenceCommentIds } from '@propr/shared';

/** Filter out ultrafix synthetic comments (author='propr-ultrafix' or id=0) */
export function filterRealComments<T extends { author: string; id: number }>(comments: readonly T[]): T[] {
    return comments.filter(comment => comment.author !== 'propr-ultrafix' && comment.id !== 0);
}

/**
 * Stable machine-readable evidence embedded in ProPR's GitHub comments.
 * Visible copy may be customized freely; Connect reads only this bounded marker.
 */
export function buildWorkEvidenceMarker(
    phase: 'started' | 'completed' | 'failed',
    commentIds: readonly number[],
): string {
    const ids = normalizeWorkEvidenceCommentIds(commentIds);
    return ids.length > 0
        ? `<!-- propr:work-evidence phase=${phase} trigger-comment-ids=${ids.join(',')} -->`
        : '';
}

/** Digest of a GitHub comment body, independent of the line endings it was saved with. */
export function acceptedRequestDigest(body: string): string {
    return createHash('sha256').update(body.replace(/\r\n?/g, '\n')).digest('hex');
}

/**
 * Binds a completed run to the exact comment bodies it accepted. Emitted only
 * on the trailing footer of a completion comment, after the completed marker;
 * a comment without a recorded digest gets no binding.
 */
export function buildAcceptedRequestMarkers(comments: readonly { id: number; acceptedBodySha256?: string }[]): string {
    return comments
        .filter(comment => Number.isSafeInteger(comment.id) && comment.id > 0 && /^[a-f0-9]{64}$/.test(comment.acceptedBodySha256 ?? ''))
        .map(comment => `<!-- propr:accepted-request comment-id=${comment.id} body-sha256=${comment.acceptedBodySha256} -->`)
        .join('\n');
}

/**
 * One marker per review finding a `/fix` run declined, naming the finding, the
 * review comment it came from and the reason. Emitted on the trailing footer of
 * the completion comment beside the work-evidence markers.
 */
export function buildDeclinedFindingMarkers(declines: readonly { findingId: string; commentId: number; reason: string }[]): string {
    return declines
        .filter(decline => Number.isSafeInteger(decline.commentId) && decline.commentId > 0
            && /^F[1-9][0-9]*$/.test(decline.findingId) && /^[a-z_]+$/.test(decline.reason))
        .map(decline => `<!-- propr:declined-finding finding-id=${decline.findingId} review-comment-id=${decline.commentId} reason=${decline.reason} -->`)
        .join('\n');
}
