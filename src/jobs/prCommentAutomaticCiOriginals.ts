import type { CommentJobData } from '@propr/core';
import { onlyAutomaticCiRetryComments } from '../../packages/core/src/queue/automaticCiCooldownWake.js';
import type { AutomaticCiReport } from '../../packages/core/src/webhook/automaticCiFollowupEvidence.js';
import { automaticCiCooldownReceiptKey } from '../../packages/core/src/webhook/automaticCiCooldownIngress.js';
import {
    MAX_AUTOMATIC_CI_ORIGINALS, MAX_AUTOMATIC_CI_PAYLOAD_BYTES, type AutomaticCiOriginal,
} from '../../packages/core/src/webhook/automaticCiCooldownSpool.js';

function originalEvidence(report: AutomaticCiReport): AutomaticCiReport {
    const { scope: { owner, repo, prNumber }, authorId, commentId, revision, updatedAt } = report;
    const base = { scope: { owner, repo, prNumber }, authorId, commentId, revision, updatedAt };
    return report.origin === 'propr-app'
        ? { ...base, origin: report.origin, headSha: report.headSha, receiptKeys: report.receiptKeys }
        : { ...base, origin: report.origin, runId: report.runId, workflowPath: report.workflowPath };
}

/** Originals stay in the queue until a verified source-withdrawal handoff.
 * Persist their exact provenance only; fallback must still do live verification. */
export function automaticCiOriginals(data: CommentJobData, headSha: string): AutomaticCiOriginal[] | undefined {
    const comments = data.comments ?? [];
    if (comments.length > MAX_AUTOMATIC_CI_ORIGINALS || !onlyAutomaticCiRetryComments(data, comments)) return;
    const originals = new Map<number, AutomaticCiOriginal>();
    for (const comment of comments) {
        const evidence = comment.automaticCiReport;
        if (!evidence || !Number.isSafeInteger(comment.id) || comment.id <= 0
            || (evidence.origin === 'propr-app' && evidence.headSha !== headSha)) return;
        const payload = JSON.stringify({ evidence: originalEvidence(evidence), headSha });
        if (Buffer.byteLength(payload, 'utf8') > MAX_AUTOMATIC_CI_PAYLOAD_BYTES) return;
        const previous = originals.get(comment.id);
        if (previous?.revision === evidence.updatedAt && previous.payload !== payload) return;
        if (!previous || previous.revision < evidence.updatedAt) {
            originals.set(comment.id, { id: comment.id, revision: evidence.updatedAt, payload, receiptKey: automaticCiCooldownReceiptKey(evidence) });
        }
    }
    return [...originals.values()];
}
