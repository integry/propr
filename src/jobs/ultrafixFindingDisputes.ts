/**
 * Declined findings in the Ultrafix finding lifecycle.
 *
 * A fix cycle may decline a selected finding (`PROPR_DECLINED:`). The next
 * review either accepts the decline or raises the finding again as a new F#
 * record carrying `reraises: <declined id>`. A finding raised again keeps its
 * identity through that chain: every record raising it again points at the
 * declined record (the chain root), which counts how often it was raised again.
 *
 * - Raised again once: the next fix cycle must implement it (or report it as
 *   blocked); it may not be declined a second time.
 * - Raised again twice (a third time overall): the implementer and the reviewer
 *   disagree, and the loop ends with `findings_disputed`.
 *
 * A review also raises a finding again when a fix run reported it addressed but
 * the code still does not meet it (`reraises` naming an addressed finding).
 * That chain is linked the same way, but its root was never declined: nobody
 * disagrees, the fix just has not worked yet. Only a chain whose root is a
 * decline (the loop's own or one read from ProPR's completion comments) counts
 * toward the must-implement and dispute rules; an unsuccessful-fix chain keeps
 * cycling like any other open finding, within the loop's cycle limits.
 *
 * Loop state written before declines were tracked has none of these fields and
 * behaves exactly as before.
 */
import type { UltrafixFindingLifecycle } from './ultrafixOrchestrationService.js';
import type { DeclineSourceComment } from './reviewDeclinedFindings.js';
import type { Logger } from 'pino';

/** A review blocker as the loop records it. */
export interface UltrafixReviewFinding {
    id: string;
    sourceCommentId: number;
    title: string;
    /** The declined finding this record raises again, e.g. `F3`. */
    reraises?: string;
    /** The reviewer's position in one line: what the finding requires. */
    position?: string;
    /**
     * The decline `reraises` names, read from ProPR's own completion comments on
     * the PR: used when the loop recorded no decline (a manual `/fix` before it).
     */
    priorDecline?: PriorDecline;
}

/** A finding the fix cycle declined, as the fix job accepted it. */
export interface UltrafixDeclinedFinding {
    findingId: string;
    commentId: number;
    reason: string;
    explanation: string;
}

/** A selected finding the fix declined without an explanation: the decline was refused and it stays open. */
export interface UltrafixUnresolvedFinding {
    findingId: string;
    commentId: number;
}

/** A finding raised a third time after a decline: both positions, for the end comment. */
export interface UltrafixDisputedFinding {
    /** The id the latest review gave it. */
    id: string;
    /** The id it was first declined under. */
    declinedId: string;
    title: string;
    /** The implementer's decline: reason and explanation. */
    decline?: { reason: string; explanation: string };
    /** The reviewer's position, in one line. */
    reviewerPosition: string;
}

/** Times a declined finding may be raised again before the loop stops on it. */
export const ULTRAFIX_MAX_RERAISES = 1;

/** Completion reason prefix of a loop that stopped on a disputed finding. */
export const ULTRAFIX_FINDINGS_DISPUTED_REASON = 'Findings stayed disputed after a decline';

const POSITION_MAX_CHARS = 300;

export function lifecycleKey(sourceCommentId: number, id: string): string {
    return `${sourceCommentId}:${id.toUpperCase()}`;
}

function oneLine(text: string): string {
    const collapsed = text.replace(/\s+/g, ' ').trim();
    return collapsed.length > POSITION_MAX_CHARS ? `${collapsed.slice(0, POSITION_MAX_CHARS - 1)}…` : collapsed;
}

/** The lifecycle key of a finding, creating its `open` record when the loop has none. */
export function ensureLifecycleEntry(
    lifecycle: Record<string, UltrafixFindingLifecycle>,
    finding: { id: string; sourceCommentId: number; title: string },
    cycle: number,
): string {
    const key = lifecycleKey(finding.sourceCommentId, finding.id);
    lifecycle[key] ??= {
        id: finding.id.toUpperCase(), sourceCommentId: finding.sourceCommentId, title: finding.title,
        status: 'open', firstSeenCycle: cycle, lastSeenCycle: cycle,
    };
    return key;
}

/**
 * Selected findings the fix declined become `declined`; those whose decline was
 * refused (no explanation) go back to `open`, since nothing implemented them;
 * the rest of the selected ones `addressed`.
 */
export function settleSelectedFindings(
    lifecycle: Record<string, UltrafixFindingLifecycle>,
    declined: readonly UltrafixDeclinedFinding[] = [],
    unresolved: readonly UltrafixUnresolvedFinding[] = [],
): void {
    const open = new Set(unresolved.map(entry => lifecycleKey(entry.commentId, entry.findingId)));
    for (const [key, finding] of Object.entries(lifecycle)) {
        if (finding.status !== 'selected') continue;
        const decline = declined.find(entry => lifecycleKey(entry.commentId, entry.findingId) === key);
        finding.status = decline ? 'declined' : open.has(key) ? 'open' : 'addressed';
        if (!decline) continue;
        finding.decline = { reason: decline.reason, explanation: oneLine(decline.explanation) };
        // Declining a finding of an unsuccessful-fix chain starts a decline chain of its own at this record.
        if (finding.reraisesKey && !isDeclineRoot(lifecycle[finding.reraisesKey])) {
            delete finding.reraisesKey;
            delete finding.reraiseCount;
        }
    }
}

/** Whether a chain root carries decline provenance; a root an unsuccessful fix left behind does not. */
function isDeclineRoot(root: UltrafixFindingLifecycle | undefined): boolean {
    return root?.status === 'declined';
}

/** The newest record with this id outside the current review, whatever its status. */
function newestEarlierRecord(
    lifecycle: Record<string, UltrafixFindingLifecycle>,
    id: string,
    currentCommentIds: ReadonlySet<number>,
): string | undefined {
    let best: [string, UltrafixFindingLifecycle] | undefined;
    for (const entry of Object.entries(lifecycle)) {
        const [, finding] = entry;
        if (finding.id !== id || finding.sourceCommentId <= 0 || currentCommentIds.has(finding.sourceCommentId)) continue;
        const newer = !best || finding.lastSeenCycle > best[1].lastSeenCycle
            || (finding.lastSeenCycle === best[1].lastSeenCycle && finding.sourceCommentId > best[1].sourceCommentId);
        if (newer) best = entry;
    }
    return best?.[0];
}

/**
 * Findings a validation run did not reproduce become `declined`, as a fix
 * decline does: the next review sees them, raising one again makes it
 * must-implement, and raising it a third time ends the loop as disputed.
 * Returns the same lifecycle object.
 */
export function recordValidationDeclines(
    lifecycle: Record<string, UltrafixFindingLifecycle>,
    declined: readonly UltrafixDeclinedFinding[],
    cycle: number,
): Record<string, UltrafixFindingLifecycle> {
    for (const decline of declined) {
        const key = ensureLifecycleEntry(lifecycle, { id: decline.findingId, sourceCommentId: decline.commentId, title: decline.findingId }, cycle);
        lifecycle[key].status = 'declined';
        lifecycle[key].decline = { reason: decline.reason, explanation: oneLine(decline.explanation) };
    }
    return lifecycle;
}

/** The chain root a `reraises` id refers to: the newest declined (or already raised again) record with that id. */
function findChainRoot(
    lifecycle: Record<string, UltrafixFindingLifecycle>,
    reraisesId: string,
    currentCommentIds: ReadonlySet<number>,
): string | undefined {
    let best: [string, UltrafixFindingLifecycle] | undefined;
    for (const entry of Object.entries(lifecycle)) {
        const [, finding] = entry;
        if (finding.id !== reraisesId || currentCommentIds.has(finding.sourceCommentId)) continue;
        if (finding.status !== 'declined' && !finding.reraisesKey) continue;
        const newer = !best || finding.lastSeenCycle > best[1].lastSeenCycle
            || (finding.lastSeenCycle === best[1].lastSeenCycle && finding.sourceCommentId > best[1].sourceCommentId);
        if (newer) best = entry;
    }
    return best ? best[1].reraisesKey ?? best[0] : undefined;
}

/**
 * Link every record of this review that raises a finding again to its chain
 * root and count the raise once per review. The root is a decline when one
 * names the id (the loop's own, then one read from ProPR's comments); otherwise
 * it is the earlier record a fix reported addressed, which carries no decline. Recording the same review
 * twice (a retried continuation) counts nothing twice.
 */
export function linkReraisedFindings(
    lifecycle: Record<string, UltrafixFindingLifecycle>,
    findings: readonly UltrafixReviewFinding[],
    cycle: number,
): void {
    const currentCommentIds = new Set(findings.map(finding => finding.sourceCommentId));
    const counted = new Map<string, number>();
    for (const finding of findings) {
        const reraises = finding.reraises?.toUpperCase();
        const record = lifecycle[lifecycleKey(finding.sourceCommentId, finding.id)];
        if (!reraises || !record || record.reraisesKey) continue;
        let root = findChainRoot(lifecycle, reraises, currentCommentIds);
        if (!root && finding.priorDecline) {
            // Declined before this loop tracked declines (a manual `/fix`): start the chain here.
            root = lifecycleKey(0, reraises);
            const synthetic = lifecycle[root] ??= {
                id: reraises, sourceCommentId: 0, title: finding.title, status: 'declined', firstSeenCycle: cycle, lastSeenCycle: cycle,
            };
            if (!synthetic.decline) {
                synthetic.decline = { reason: finding.priorDecline.reason, explanation: oneLine(finding.priorDecline.explanation) };
            }
        }
        // No decline names it: a fix reported it addressed and the review found it still unmet. The chain starts
        // at that finding's record (or, when this loop never saw it, a placeholder) and has no decline provenance.
        root ??= newestEarlierRecord(lifecycle, reraises, currentCommentIds);
        if (!root) {
            root = lifecycleKey(0, reraises);
            lifecycle[root] ??= {
                id: reraises, sourceCommentId: 0, title: finding.title, status: 'resolved', firstSeenCycle: cycle, lastSeenCycle: cycle,
            };
        }
        const count = counted.get(root) ?? (lifecycle[root].reraiseCount ?? 0) + 1;
        counted.set(root, count);
        lifecycle[root].reraiseCount = count;
        record.reraisesKey = root;
        record.reraiseCount = count;
    }
}

type PriorDecline = { reason: string; explanation: string };

/**
 * The newest authenticated decline of a finding id on the PR, by the identity
 * that posted the review (`botLogin`): the decline a `reraises` id names when
 * the loop has no record of it (a manual `/fix` before the loop). Each login's
 * declines are read once. The reader is loaded here, not imported, so the
 * loop's Redis-only callers keep their small dependency set.
 */
export async function loadPriorDeclineLookup(
    comments: readonly DeclineSourceComment[],
): Promise<(botLogin: string, findingId: string) => PriorDecline | undefined> {
    const { collectReviewDeclinedFindings } = await import('./reviewDeclinedFindings.js');
    const byLogin = new Map<string, Map<string, PriorDecline & { declinedAt: number }>>();
    return (botLogin, findingId) => {
        let latest = byLogin.get(botLogin);
        if (!latest) {
            latest = new Map();
            for (const decline of collectReviewDeclinedFindings(comments, botLogin)) {
                const declinedAt = new Date(decline.declinedAt).getTime();
                const known = latest.get(decline.findingId);
                if (known && known.declinedAt > declinedAt) continue;
                latest.set(decline.findingId, { reason: decline.reason, explanation: decline.explanation, declinedAt });
            }
            byLogin.set(botLogin, latest);
        }
        const decline = latest.get(findingId.toUpperCase());
        return decline && { reason: decline.reason, explanation: decline.explanation };
    };
}

/** Open findings raised again after a decline: the next fix cycle must implement them. */
export function mustImplementFindings(
    lifecycle: Record<string, UltrafixFindingLifecycle> | undefined,
): Array<{ sourceCommentId: number; id: string }> {
    return Object.values(lifecycle ?? {})
        .filter(finding => finding.status === 'open' && (finding.reraiseCount ?? 0) >= 1 && finding.sourceCommentId > 0
            && finding.reraisesKey !== undefined && isDeclineRoot(lifecycle?.[finding.reraisesKey]))
        .map(finding => ({ sourceCommentId: finding.sourceCommentId, id: finding.id }));
}

/** This review's findings raised a third time after a decline, one per chain. */
export function disputedFindings(
    lifecycle: Record<string, UltrafixFindingLifecycle> | undefined,
    findings: readonly UltrafixReviewFinding[],
): UltrafixDisputedFinding[] {
    if (!lifecycle) return [];
    const roots = new Set<string>();
    const disputed: UltrafixDisputedFinding[] = [];
    for (const finding of findings) {
        const record = lifecycle[lifecycleKey(finding.sourceCommentId, finding.id)];
        if (!record?.reraisesKey || (record.reraiseCount ?? 0) <= ULTRAFIX_MAX_RERAISES || roots.has(record.reraisesKey)) continue;
        // A chain without a decline is an unsuccessful fix, not a dispute.
        if (!isDeclineRoot(lifecycle[record.reraisesKey])) continue;
        roots.add(record.reraisesKey);
        const root = lifecycle[record.reraisesKey];
        disputed.push({
            id: record.id,
            declinedId: root?.id ?? finding.reraises?.toUpperCase() ?? record.id,
            title: oneLine(finding.title),
            ...(root?.decline && { decline: root.decline }),
            reviewerPosition: oneLine(finding.position || finding.title),
        });
    }
    return disputed;
}

/** Stop reason naming the disputed findings. */
export function disputedFindingsReason(disputed: readonly UltrafixDisputedFinding[]): string {
    return `${ULTRAFIX_FINDINGS_DISPUTED_REASON}: ${disputed.map(finding => finding.id).join(', ')} raised a third time`;
}

/**
 * The secret redaction of the core package, loaded when an end comment is
 * written; the loop's Redis-only callers (and tests) may run without it.
 */
export async function loadSecretRedaction(): Promise<(text: string) => string> {
    try {
        const core = await import('@propr/core');
        if (typeof core.redactSecrets === 'function') return core.redactSecrets;
    } catch {
        // Fall through: positions are posted as recorded.
    }
    return text => text;
}

/** The end comment's explanation: each disputed finding with both positions, and what a person must decide. */
export function disputedFindingsNotice(disputed: readonly UltrafixDisputedFinding[], redact: (text: string) => string = text => text): string {
    const items = disputed.map(finding => {
        const origin = finding.declinedId !== finding.id ? ` (declined as ${finding.declinedId})` : '';
        const implementer = finding.decline
            ? `\`${finding.decline.reason}\`: ${redact(finding.decline.explanation) || 'No explanation was given.'}`
            : 'declined the finding; its reason was not recorded by this loop.';
        return [
            `- **${finding.id}**${origin}: ${finding.title}`,
            `  - Implementer: ${implementer}`,
            `  - Reviewer: ${redact(finding.reviewerPosition)}`,
        ].join('\n');
    });
    const ids = disputed.map(finding => finding.id).join(', ');
    return [
        'A fix cycle declined these findings, the review raised them again, the next fix cycle did not resolve them, and the review raised them a third time. The implementer and the reviewer disagree, so the loop stopped instead of cycling.',
        '',
        ...items,
        '',
        `A person must decide: fix ${disputed.length === 1 ? 'it' : 'them'} (for example with \`/fix ${ids.replace(/, /g, ' ')}\`), or record the decision with \`/scope\` so later reviews and fixes follow it.`,
    ].join('\n');
}

/** Reads the PR's own declines only when a finding raises one again; an unreadable reader leaves them unknown. */
export async function priorDeclineReader(
    params: { pullRequestNumber: number; correlatedLogger: Pick<Logger, 'warn'> },
    comments: Parameters<typeof loadPriorDeclineLookup>[0],
    reviews: ReadonlyArray<{ actionableFindings: ReadonlyArray<{ reraises?: string }> }>,
): Promise<(botLogin: string, findingId: string) => { reason: string; explanation: string } | undefined> {
    if (!reviews.some(review => review.actionableFindings.some(finding => finding.reraises))) return () => undefined;
    try {
        return await loadPriorDeclineLookup(comments);
    } catch (err) {
        params.correlatedLogger.warn({ error: (err as Error).message, pullRequestNumber: params.pullRequestNumber },
            'Ultrafix loop: could not read declines made before the loop');
        return () => undefined;
    }
}
