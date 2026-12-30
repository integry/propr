import { withGithubTaskBadge } from '@propr/shared';
import { describeFailureCause } from './failureCause.js';
import { formatFollowupPublicationComment } from './followupHandoffMarker.js';
import { taskPageUrl } from './taskPageUrl.js';
import { buildWorkEvidenceMarker, filterRealComments } from '../shared/workEvidenceMarker.js';

interface FailureCommentRequest {
    id: number;
    author: string;
}

/**
 * The ❌ comment for a PR follow-up that failed. It leads with a plain cause
 * when one is recognisable, keeps the sanitized error as detail, links the task,
 * and lists the `<id>✓` receipts polling reads, but only for comments that exist
 * on GitHub: synthetic requests (an automatic `/review`, a retry) carry id 0.
 */
export function buildFollowupFailureCommentBody(options: {
    /** Hidden handoff markers that lead the comment, if any. */
    handoffMarkers?: string;
    /** Visible fork-publication status that follows the heading/action row. */
    publicationStatus?: string;
    authorsText: string;
    /** Sanitized error message, shown when there is no push-failure explanation. */
    errorMessage: string;
    /** A push failure's own explanation, which replaces the error block. */
    pushFailureMarkdown?: string;
    comments: readonly FailureCommentRequest[];
    taskId?: string;
}): string {
    const { handoffMarkers = '', publicationStatus, authorsText, errorMessage, pushFailureMarkdown, comments, taskId } = options;
    const cause = pushFailureMarkdown ? null : describeFailureCause(errorMessage);
    const detail = pushFailureMarkdown
        ?? `${cause ? `${cause}\n\n` : ''}\`\`\`\n${errorMessage}\n\`\`\``;
    const receiptIds = comments.map(comment => comment.id).filter(id => Number.isSafeInteger(id) && id > 0);
    const evidence = buildWorkEvidenceMarker('failed', filterRealComments(comments).map(comment => comment.id));
    const footer = [
        receiptIds.length ? `Comment ID${receiptIds.length > 1 ? 's' : ''}: ${receiptIds.map(id => `${id}✓`).join(', ')}` : '',
        evidence,
    ].filter(Boolean).join('\n');
    const body = [
        withGithubTaskBadge(`❌ **Failed to apply follow-up changes** requested by ${authorsText}\n\n`, taskPageUrl(taskId)),
        detail,
        footer ? `\n\n---\n${footer}` : '',
    ].join('');
    return formatFollowupPublicationComment(body, handoffMarkers, publicationStatus);
}
