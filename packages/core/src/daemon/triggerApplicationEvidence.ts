import type { PaginatedOctokitInstance } from '../auth/githubAuth.js';
import { getAuthenticatedOctokit } from '../auth/githubAuth.js';
import { withRetry, retryConfigs } from '../utils/retryHandler.js';

export function issueLabelNames(issue: { labels: ReadonlyArray<{ name: string } | string> }): string[] {
    return issue.labels.map(label => typeof label === 'string' ? label : label.name);
}

export interface TriggerActor {
    login: string;
    userId: string;
}

// Trigger evidence from the issue timeline. `staleSinceApplied` is true when a
// stale marker (`<trigger>-processing` or any `-cancelled`) was applied after
// the most recent trigger application, i.e. the trigger has not been reapplied
// since that work started or was cancelled. `staleMarkedAt` is the time of the
// most recent such marker seen before the application. `orderingUnverified`
// is true when the application was found only after skipping unscanned
// timeline pages, so a marker between it and the scanned window may be
// missed; the actor is still usable, but it is not proof of renewed intent.
// `appliedMarkerUnseen` is true when a stale marker the caller reports as
// currently applied has no visible application in the scanned timeline (not
// yet visible, or only visible before a later removal), so the timeline cannot
// order the trigger application after it. `appliedLabel` is the lowercased
// target label of the application the actor was read from.
export interface TriggerEvidence {
    actor: TriggerActor | null;
    appliedLabel?: string;
    /** ID of the latest still-applied timeline event; absent if unknown. */
    activeApplicationId?: string;
    /** null: a same-second label transition makes the webhook occurrence ambiguous. */
    appliedAt?: string | null;
    staleSinceApplied: boolean;
    staleMarkedAt?: string;
    orderingUnverified?: boolean;
    appliedMarkerUnseen?: boolean;
}

interface TimelineEvent {
    id?: number;
    event: string;
    actor?: { id: number; login: string } | null;
    label?: { name: string };
    created_at?: string;
}

const LABEL_APPLIER_TIMELINE_PAGE_SIZE = 100;
const LABEL_APPLIER_TIMELINE_MAX_PAGES_DEFAULT = 5;

// Page budget for the recent-timeline scan. Operators with very long-lived
// issues can raise LABEL_APPLIER_TIMELINE_MAX_PAGES to widen the window in
// which the trigger label event can be found (at the cost of more API calls).
function labelApplierTimelineMaxPages(): number {
    const raw = Number.parseInt(process.env.LABEL_APPLIER_TIMELINE_MAX_PAGES ?? '', 10);
    return Number.isInteger(raw) && raw > 0 ? raw : LABEL_APPLIER_TIMELINE_MAX_PAGES_DEFAULT;
}

export function excludeLabelsFor(triggers: string[]): string[] {
    return triggers.flatMap(label => [`${label}-processing`, `${label}-done`, `${label}-cancelled`]);
}

// Restoration evidence must show an application ordered after every stale
// marker, including each currently applied one.
export function provesTriggerReapplied(evidence: TriggerEvidence | null): boolean {
    return Boolean(evidence?.actor) && !evidence?.staleSinceApplied && !evidence?.orderingUnverified && !evidence?.appliedMarkerUnseen;
}

/** Labels that keep an issue with `trigger` out of discovery until the trigger is reapplied. */
export function staleTriggerMarkers(trigger: string, triggers: string[]): string[] {
    return [`${trigger}-processing`, ...triggers.map(label => `${label}-cancelled`)];
}

export function hasStaleTriggerLabels(labels: string[], trigger: string, triggers: string[]): boolean {
    return staleTriggerMarkers(trigger, triggers).some(label => labels.includes(label));
}

interface TimelineScan {
    checkApplicationTime: boolean;
    actor: TriggerActor | null;
    appliedLabel?: string;
    activeApplicationId?: string;
    appliedAt?: string | null;
    application?: { page: number; index: number; name: string };
    laterTriggerChanges: Set<string>;
    staleSinceApplied: boolean;
    staleMarkedAt?: string;
    // Currently applied stale markers whose latest timeline event is not yet seen.
    pendingMarkers: Set<string>;
    appliedMarkerUnseen: boolean;
}

function recordTrigger(scan: TimelineScan, name: string, event: TimelineEvent): void {
    if (!event.actor?.login || !Number.isSafeInteger(event.actor.id)) return;
    scan.actor = { login: event.actor.login, userId: String(event.actor.id) };
    scan.appliedLabel = name;
    if (typeof event.id === 'number' && Number.isSafeInteger(event.id) && event.id > 0 && !scan.laterTriggerChanges.has(name)) {
        scan.activeApplicationId = String(event.id);
    }
}

/** A direct webhook cannot distinguish multiple changes to the same label in one second.
 * Cross adjacent pages only inside the existing recent scan window (plus page 1
 * when adjacent). An empty page, unknown timestamp or gap cannot prove uniqueness. */
async function uniqueApplicationTime(
    application: NonNullable<TimelineScan['application']>, firstRecentPage: number,
    readPage: (page: number) => Promise<TimelineEvent[]>,
): Promise<string | null | undefined> {
    const { page: appliedPage, index, name } = application;
    const at = (await readPage(appliedPage))[index].created_at;
    const second = Math.floor(Date.parse(at ?? '') / 1000);
    if (!Number.isFinite(second)) return undefined;
    for (let page = appliedPage; page >= 1; page--) {
        if (page > 1 && page < firstRecentPage) return undefined;
        const events = await readPage(page);
        if (!events.length) return undefined;
        for (let i = (page === appliedPage ? index : events.length) - 1; i >= 0; i--) {
            const event = events[i];
            const earlierSecond = Math.floor(Date.parse(event.created_at ?? '') / 1000);
            if (!Number.isFinite(earlierSecond) || earlierSecond > second) return undefined;
            if (earlierSecond < second) return at;
            if ((event.event === 'labeled' || event.event === 'unlabeled') && event.label?.name.toLowerCase() === name) return null;
        }
    }
    return at;
}

// Walks one page backwards. Returns true once the application and the latest
// event of every currently applied marker are known.
function scanTimelineEvents({ events, page }: { events: TimelineEvent[]; page: number }, targetLabels: string[], staleMarkers: string[], scan: TimelineScan): boolean {
    for (let i = events.length - 1; i >= 0; i--) {
        const ev = events[i];
        if ((ev.event !== 'labeled' && ev.event !== 'unlabeled') || !ev.label?.name) continue;
        const name = ev.label.name.toLowerCase();
        if (scan.pendingMarkers.delete(name) && ev.event === 'unlabeled') {
            // The timeline ends with this marker removed, but the issue has
            // it applied: its current application is not visible yet.
            scan.appliedMarkerUnseen = true;
        }
        if (scan.actor) continue;
        if (ev.event === 'unlabeled') {
            if (targetLabels.includes(name)) scan.laterTriggerChanges.add(name);
            continue;
        }
        if (staleMarkers.includes(name)) {
            scan.staleSinceApplied = true;
            scan.staleMarkedAt ??= ev.created_at;
        } else if (targetLabels.includes(name)) {
            recordTrigger(scan, name, ev);
            if (scan.checkApplicationTime && scan.activeApplicationId) scan.application = { page, index: i, name };
            // An unidentifiable recent application still supersedes an older
            // application of this trigger. Keep the legacy actor lookup
            // separate from the durable permission to admit this event.
            scan.laterTriggerChanges.add(name);
        }
        if (scan.actor && scan.pendingMarkers.size === 0) return true;
    }
    return Boolean(scan.actor) && scan.pendingMarkers.size === 0;
}

function evidenceFromScan(scan: TimelineScan, orderingUnverified: boolean): TriggerEvidence {
    const appliedMarkerUnseen = scan.appliedMarkerUnseen || scan.pendingMarkers.size > 0;
    return {
        actor: scan.actor,
        ...(scan.appliedLabel ? { appliedLabel: scan.appliedLabel } : {}),
        ...(scan.activeApplicationId && !orderingUnverified ? { activeApplicationId: scan.activeApplicationId, ...(scan.appliedAt !== undefined ? { appliedAt: scan.appliedAt } : {}) } : {}),
        staleSinceApplied: scan.staleSinceApplied,
        ...(scan.staleMarkedAt ? { staleMarkedAt: scan.staleMarkedAt } : {}),
        ...(scan.actor && orderingUnverified ? { orderingUnverified: true } : {}),
        ...(appliedMarkerUnseen ? { appliedMarkerUnseen: true } : {}),
    };
}

export function lastPageFromLinkHeader(linkHeader: string | undefined): number | null {
    if (!linkHeader) return null;
    const lastLink = linkHeader.split(',').find(part => part.includes('rel="last"'));
    const page = lastLink?.match(/[?&]page=(\d+)/)?.[1];
    return page ? Number.parseInt(page, 10) : null;
}

/**
 * Look up who most recently applied one of the given labels by walking the
 * issue timeline backwards, and whether a stale marker was applied after it.
 * Returns a `null` actor when the labeler cannot be determined (event pruned,
 * legacy response without an ID, etc.). API errors propagate.
 *
 * Callers MUST treat a `null` actor as "actor unknown" and fail closed when the
 * actor is required for whitelist authorization or restoration.
 *
 * Trade-off: because we use the *most recent* labeled event, a
 * non-whitelisted user who toggles the label after a whitelisted user
 * will block processing (fail-closed). This is safe but means an
 * adversary can suppress processing by repeatedly toggling the label.
 * The mitigation is branch-protection rules on who can apply labels.
 */
export async function readTriggerApplicationEvidence(opts: {
    octokit: PaginatedOctokitInstance;
    owner: string;
    repo: string;
    issueNumber: number;
    targetLabels: string[];
    staleMarkers: string[];
    /** Stale markers the current issue has applied; each must be visibly ordered before the application. */
    appliedMarkers?: string[];
    checkApplicationTime?: boolean;
}): Promise<TriggerEvidence> {
    const { octokit, owner, repo, issueNumber } = opts;
    const targetLabels = opts.targetLabels.map(l => l.toLowerCase());
    const staleMarkers = opts.staleMarkers.map(l => l.toLowerCase());
    const scan: TimelineScan = {
        checkApplicationTime: opts.checkApplicationTime === true,
        actor: null,
        laterTriggerChanges: new Set(),
        staleSinceApplied: false,
        pendingMarkers: new Set((opts.appliedMarkers ?? []).map(l => l.toLowerCase()).filter(l => staleMarkers.includes(l))),
        appliedMarkerUnseen: false,
    };
    const firstPage = await octokit.request('GET /repos/{owner}/{repo}/issues/{issue_number}/timeline', {
        owner, repo, issue_number: issueNumber, per_page: LABEL_APPLIER_TIMELINE_PAGE_SIZE, page: 1
    });
    const linkedLastPage = lastPageFromLinkHeader(firstPage.headers.link);
    const lastPage = linkedLastPage ?? 1;
    const pageBudget = labelApplierTimelineMaxPages();
    const firstRecentPage = Math.max(2, lastPage - (opts.checkApplicationTime ? Math.min(pageBudget, LABEL_APPLIER_TIMELINE_MAX_PAGES_DEFAULT) : pageBudget) + 1);
    const pages = new Map<number, TimelineEvent[]>([[1, firstPage.data as TimelineEvent[]]]);
    const readPage = async (page: number): Promise<TimelineEvent[]> => {
        const cached = pages.get(page);
        if (cached) return cached;
        const response = await octokit.request('GET /repos/{owner}/{repo}/issues/{issue_number}/timeline', {
            owner, repo, issue_number: issueNumber, per_page: LABEL_APPLIER_TIMELINE_PAGE_SIZE, page,
        });
        const events = response.data as TimelineEvent[];
        if (opts.checkApplicationTime) pages.set(page, events);
        return events;
    };
    let missingTimelinePage = linkedLastPage === null && !!firstPage.headers.link?.includes('rel="next"');
    const finish = async (orderingUnverified: boolean): Promise<TriggerEvidence> => {
        if (scan.application && !orderingUnverified && !missingTimelinePage) {
            scan.appliedAt = await uniqueApplicationTime(scan.application, firstRecentPage, readPage);
        }
        return evidenceFromScan(scan, orderingUnverified);
    };
    for (let page = lastPage; page >= firstRecentPage; page--) {
        const events = await readPage(page);
        if (!events.length) missingTimelinePage = true;
        if (scanTimelineEvents({ events, page }, targetLabels, staleMarkers, scan)) return finish(false);
    }
    // Page 1 is already in hand. A missing middle page prevents using an
    // application found there to establish current intent or marker ordering.
    const gap = firstRecentPage > 2;
    const foundInWindow = scan.actor !== null;
    const pendingBeforeGap = scan.pendingMarkers.size;
    scanTimelineEvents({ events: await readPage(1), page: 1 }, targetLabels, staleMarkers, scan);
    if (gap && pendingBeforeGap > 0) scan.appliedMarkerUnseen = true;
    return finish(gap && !foundInWindow);
}

type IssueRef = { owner: string; repo: string; issueNumber: number };

/**
 * Current state and labels of an issue. Delayed label deliveries carry old
 * labels, so admission reads exclusion markers from here, never the payload.
 */
export async function readCurrentIssueLabels(
    { owner, repo, issueNumber }: IssueRef,
    octokit?: PaginatedOctokitInstance,
    expectedIssueId?: number,
): Promise<{ open: boolean; labels: string[]; closedIssueId?: number }> {
    const client = octokit ?? await getAuthenticatedOctokit();
    const issue = await withRetry(() => client.request('GET /repos/{owner}/{repo}/issues/{issue_number}', { owner, repo, issue_number: issueNumber }),
        retryConfigs.githubApi, 'read_trigger_labels');
    const data = issue.data as { id?: number; state?: string; pull_request?: unknown; labels?: Array<string | { name?: string }> };
    if (expectedIssueId !== undefined && (data.id !== expectedIssueId || data.state !== 'open' || data.pull_request)) {
        return { open: false, labels: [] };
    }
    const labels = (data.labels ?? []).map(label => typeof label === 'string' ? label : label.name ?? '');
    if (data.state === 'closed' && !data.pull_request && data.id && Number.isSafeInteger(data.id) && data.id > 0) {
        return { open: false, labels, closedIssueId: data.id };
    }
    return { open: data.state !== 'closed', labels };
}

/**
 * Fresh evidence for a trigger webhook. Delayed deliveries carry old labels,
 * so stale status is read from the current issue, never the payload alone.
 * `evidence` is null when the current issue has no stale markers.
 */
export async function readCurrentTriggerEvidence(
    { owner, repo, issueNumber }: IssueRef,
    trigger: string,
    triggers: string[],
): Promise<{ labels: string[]; evidence: TriggerEvidence | null }> {
    const octokit = await getAuthenticatedOctokit();
    const { labels } = await readCurrentIssueLabels({ owner, repo, issueNumber }, octokit);
    if (!hasStaleTriggerLabels(labels, trigger, triggers)) return { labels, evidence: null };
    const evidence = await withRetry(() => readTriggerApplicationEvidence({
        octokit, owner, repo, issueNumber, targetLabels: [trigger], staleMarkers: staleTriggerMarkers(trigger, triggers),
        appliedMarkers: labels,
    }), retryConfigs.githubApi, 'read_trigger_timeline');
    return { labels, evidence };
}
