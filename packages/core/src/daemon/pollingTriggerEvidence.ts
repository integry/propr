import type { Redis } from 'ioredis';
import type { DetectedIssue } from '../webhook/webhookHandler.js';
import type { getIssueQueue, IssueJobData } from '../queue/taskQueue.js';
import { provesTriggerReapplied, type TriggerEvidence } from './triggerApplicationEvidence.js';

// Webhook recovery scans the current issue just like polling. It still uses
// the event stream for later edits, but the scan itself is not a new request.
function isScanObservation(issue: DetectedIssue): boolean {
    return issue.source === 'polling' || issue.source === 'webhook-recovery';
}

/** Another trigger's stale marker must not veto an explicitly renewed
 * request. Its live job, if any, still blocks admission across triggers. */
export function waitingForRetry(issue: DetectedIssue, trigger: string): boolean {
    return isScanObservation(issue) && issue.labels.includes(`${trigger}-waiting`);
}

/** Polls are observations, not new requests. A delayed handoff or a child
 * between attempts owns the issue even when GitHub is missing its marker.
 * Preserve the separate webhook/command admission contract. */
export async function hasLiveIssueJob(queue: Awaited<ReturnType<typeof getIssueQueue>>, issue: DetectedIssue): Promise<boolean> {
    const scan = isScanObservation(issue);
    const jobs = scan
        ? await queue.getJobs(['active', 'waiting', 'paused', 'prioritized', 'delayed', 'waiting-children'])
        : [...await queue.getActive(), ...await queue.getWaiting()];
    return jobs.some(job => {
        if (job.name !== 'processGitHubIssue') return false;
        const { number, repoOwner, repoName, isChildJob } = job.data as IssueJobData;
        return number === issue.number && repoOwner?.toLowerCase() === issue.repoOwner.toLowerCase()
            && repoName?.toLowerCase() === issue.repoName.toLowerCase() && (scan || !isChildJob);
    });
}

type PollRequest = Pick<DetectedIssue, 'repoOwner' | 'repoName' | 'number' | 'legacyPollEventId'>;

/** A timeline event is unique within an issue. Keep different events
 * independent so a late observation cannot overwrite a newer receipt. */
const legacyPollKey = (issue: PollRequest) =>
    `issue:legacy-poll:${issue.repoOwner.toLowerCase()}/${issue.repoName.toLowerCase()}#${issue.number}:${issue.legacyPollEventId}`;

// A prior dispatch may have failed before GitHub recorded a marker.
// Never consume a plugin claim or suppress its reconciliation here.
export async function pollReceipt(store: Pick<Redis, 'get'>, issue: DetectedIssue, carriesCommand: boolean): Promise<Pick<IssueJobData, 'legacyPollEventId'> | null> {
    if (carriesCommand || !isScanObservation(issue)) return {};
    // Discovery still reports unowned issues for recovery. A newly polled
    // ordinary request must wait until the event itself is visible.
    if (issue.legacyPollEventId === null) return null;
    // Previously constructed deliveries (including retry reconciliation)
    // never went through the legacy discovery scan.
    if (issue.legacyPollEventId === undefined) return {};
    return await store.get(legacyPollKey(issue)) ? null : { legacyPollEventId: issue.legacyPollEventId };
}

/** Cover timeline lag and failures before a processing marker can be
 * published. This is a bounded supplement to marker history, not a cutover
 * ledger. Allow BullMQ to retry its own parent, not a fresh observation. */
export async function claimLegacyPoll(store: Pick<Redis, 'set' | 'get'>, issue: IssueJobData): Promise<boolean> {
    if (!issue.legacyPollEventId || !issue.correlationId) return false;
    const key = legacyPollKey(issue);
    const claimed = await store.set(key, issue.correlationId, 'EX', 30 * 24 * 60 * 60, 'NX');
    return !!claimed || await store.get(key) === issue.correlationId;
}

type PollingEvidenceReader = (targetLabels: string[], staleMarkers?: string[]) => Promise<TriggerEvidence | null>;

/**
 * Timeline evidence for a polled issue and the trigger whose application
 * requested it, so admission records that trigger rather than the first
 * configured one present. `stale` without a `renewedTrigger` is not restorable.
 */
export async function pollingTriggerEvidence(labels: string[], triggers: string[], read: PollingEvidenceReader, durableMarkers?: string[]): Promise<{ stale: boolean; evidence: TriggerEvidence | null; renewedTrigger?: string }> {
    const present = triggers.filter(label => labels.includes(label));
    const appliedPresent = (found: TriggerEvidence | null) => present.find(label => label.toLowerCase() === found?.appliedLabel);
    if (durableMarkers?.length) {
        // Only the latest application of a still-present trigger can be a
        // renewal. Durable admission verifies the receipt again without cache.
        const evidence = await read(present, durableMarkers);
        const renewedTrigger = evidence?.activeApplicationId && provesTriggerReapplied(evidence) ? appliedPresent(evidence) : undefined;
        return { stale: true, evidence, renewedTrigger };
    }
    if (durableMarkers) {
        const evidence = await read(triggers);
        if (present.length < 2) return { stale: false, evidence };
        // A more recent application of a trigger since removed is not
        // renewed intent for a different trigger that is still present.
        return { stale: false, evidence, renewedTrigger: appliedPresent(evidence) ?? appliedPresent(await read(present)) };
    }

    // Legacy failure cleanup can remove every status label. Look for the
    // *application*, not the continued presence, of the processing/waiting
    // marker. Only a later, still-present trigger renews the request.
    const markers = triggers.flatMap(trigger => [`${trigger}-processing`, `${trigger}-waiting`, `${trigger}-cancelled`]);
    const stale = markers.some(marker => labels.includes(marker));
    const evidence = await read(present, markers);
    if (!evidence || evidence.staleSinceApplied || evidence.orderingUnverified || evidence.appliedMarkerUnseen || (stale && !evidence.activeApplicationId)) {
        return { stale: true, evidence };
    }
    const renewedTrigger = stale || present.length > 1 ? appliedPresent(evidence) : undefined;
    return { stale, evidence, renewedTrigger };
}
