import type { CommentJobData, UnprocessedComment } from '@propr/core';

/** Commands that intake accepts on a pull request without a processing label. */
const EXPLICIT_COMMANDS = new Set(['review', 'fix', 'validate', 'ultrafix', 'preview']);

/**
 * Whether a pull request comment job may run on this pull request. A
 * processing label opts the whole pull request in. Without one, the job runs
 * only when someone asked for it explicitly: a slash command (a plugin's included), an Ultrafix
 * cycle, or a trigger keyword. Intake accepts exactly these on unlabelled
 * pull requests (a running goal's draft PR stays unlabelled until the goal
 * succeeds), so refusing them here would acknowledge a request and then drop
 * it silently. Plain comments on unlabelled pull requests stay skipped.
 */
type LabelGateRequest = { data: Pick<CommentJobData, 'commandMode' | 'ultrafixMeta' | 'pluginCommand'>; comments: UnprocessedComment[]; correlationId: string };

export async function pullRequestJobEligibility(
    labels: Array<{ name: string }>, primaryProcessingLabels: string[], request: LabelGateRequest,
): Promise<{ allowed: boolean; eligible: UnprocessedComment[]; withdrawnIds?: ReadonlySet<number> }> {
    const external = await eligiblePluginProseComments(request.comments, labels);
    const allowed = external.currentLabel === true || (!(external.withdrawnIds && !external.eligible.length) &&
        await unrestrictedJobAllowed(labels, primaryProcessingLabels, { ...request, comments: external.eligible }));
    return { ...external, allowed };
}

export async function pullRequestJobAllowed(labels: Array<{ name: string }>, primaryProcessingLabels: string[], request: LabelGateRequest): Promise<boolean> {
    return (await pullRequestJobEligibility(labels, primaryProcessingLabels, request)).allowed;
}
async function unrestrictedJobAllowed(labels: Array<{ name: string }>, primaryProcessingLabels: string[], request: LabelGateRequest): Promise<boolean> {
    if (labels.some(label => primaryProcessingLabels.includes(label.name))) return true;
    // A plugin command was resolved at intake against the enabled plugins: an explicit request too.
    if (request.data.ultrafixMeta || request.data.pluginCommand || EXPLICIT_COMMANDS.has(request.data.commandMode ?? 'default')) return true;
    const { hasValidTriggerLabel, checkCommentTrigger } = await import('@propr/core');
    if (await hasValidTriggerLabel(labels)) return true;
    return request.comments.some(comment => checkCommentTrigger(comment.body, request.correlationId).isTriggered);
}

/** Filter only provider prose. Per-comment provenance survives durable batching and
 * handoff (unlike command/job metadata); synthetic plugin authors are never GitHub usernames. */
export async function eligiblePluginProseComments(comments: UnprocessedComment[], labels: { name: string }[]): Promise<{ eligible: UnprocessedComment[]; withdrawnIds?: ReadonlySet<number>; currentLabel?: true }> {
    const restricted = new Set(comments.filter(comment => comment.requiresProcessingLabel || comment.author.startsWith('plugin:')).map(comment => comment.id));
    if (!restricted.size) return { eligible: comments };
    const { hasValidTriggerLabel } = await import('@propr/core');
    if (await hasValidTriggerLabel(labels, { fresh: true })) return { eligible: comments, currentLabel: true };
    return { eligible: comments.filter(comment => !restricted.has(comment.id)), withdrawnIds: restricted };
}

/** Remove withdrawn automatic requests individually. Old queue entries lack the
 * provenance flag (and webhook intake stripped the marker): use the original
 * bot-authored issue comment, already fetched by this worker, for those entries. */
export async function eligibleCiComments(comments: UnprocessedComment[], labels: { name: string }[],
    liveIssueComments: { id: number; body: string | null; user: { login: string; id?: number; type?: string } }[], botLogin: string): Promise<{ eligible: UnprocessedComment[]; withdrawnIds?: ReadonlySet<number> }> {
    const isBot = (login: string) => login === botLogin || login === 'propr-dev[bot]';
    const candidates = comments.filter(c => c.ciRequestOrigin === 'automatic' || (!c.ciRequestOrigin && c.type === 'issue' && (isBot(c.author) || c.author === 'github-actions[bot]')));
    if (!candidates.length) return { eligible: comments };
    const { hasAutoCiPrLabel, isAutomaticCiRequest } = await import('@propr/core');
    const marked = new Set(liveIssueComments.filter(c => isAutomaticCiRequest(c.user, c.body, isBot(c.user.login))).map(c => c.id));
    const auto = new Set(candidates.filter(c => c.ciRequestOrigin === 'automatic' || marked.has(c.id)));
    if (!auto.size || await hasAutoCiPrLabel(labels)) return { eligible: comments };
    return { eligible: comments.filter(c => !auto.has(c)), withdrawnIds: new Set([...auto].map(c => c.id)) };
}

/** A withdrawn report is neither a fresh request nor a historical instruction in its batch. */
export function omitWithdrawnCiReports<T extends { id: number; pull_request_review_id?: number }>(history: T[], withdrawnIds?: ReadonlySet<number>): T[] {
    return withdrawnIds?.size ? history.filter(c => c.pull_request_review_id || !withdrawnIds.has(c.id)) : history;
}
