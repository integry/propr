import { Redis } from 'ioredis';
import type { Logger } from 'pino';
import type { PaginatedOctokitInstance } from '../auth/githubAuth.js';
import logger, { generateCorrelationId } from '../utils/logger.js';
import { handleError } from '../utils/errorHandler.js';
import { withRetry, retryConfigs } from '../utils/retryHandler.js';
import { getIssueQueue } from '../queue/taskQueue.js';
import { db } from '../db/connection.js';
import { enqueueIssueDispatch, isLiveDispatch, legacyIssueJobId, readIssueDispatch, type DispatchQueue, type IssueDispatchResult } from '../queue/issueDispatch.js';
import { getPrimaryProcessingLabels, loadPrimaryProcessingLabelsFromConfig } from './configLoader.js';
import { getGithubUserWhitelist } from '../utils/userWhitelist.js';
import { isAuthorizedIssueTriggerActor } from './issueTriggerAuthorization.js';
import type { DetectedIssue } from '../webhook/webhookHandler.js';
import { restoreIssueTrigger, settleWithdrawalCleanups } from '../services/taskIntent.js';
import type { CleanupVerdict } from '../services/withdrawalCleanup.js';
import { hasStaleTriggerLabels, readTriggerApplicationEvidence, staleTriggerMarkers, type TriggerEvidence } from './triggerApplicationEvidence.js';
import { skipAgentIntake, type AgentIntakeBlocker } from '../intake/agentIntakeReadiness.js';
import type { DeliveryDisposition } from '../intake/routingWebSocketProtocol.js';
import { isEpicTrackingIssue } from '../services/taskPlanning/epicTrackingIssue.js';
import { claimPendingIssueCommand, issueCommandJobFields, carryClaimedIssueCommand, type ClaimedIssueCommand } from '../plugins/issueCommandIntent.js';

export type { DetectedIssue };

// Cache resolved label-applier per issue to avoid N+1 timeline API calls on
// every poll cycle. Keyed by "owner/repo#number:updatedAt:labels" so the entry
// is invalidated whenever the issue changes.
const labelApplierCache = new Map<string, { evidence: TriggerEvidence; expiresAt: number }>();
const LABEL_APPLIER_CACHE_MAX = 500;
// Stale evidence (no reapplication after the stale marker) may only reflect
// timeline lag behind the issue's updatedAt, so it is rechecked periodically.
const STALE_EVIDENCE_CACHE_TTL_MS = 5 * 60 * 1000;

function getLabelApplierCacheKey(opts: { owner: string; repo: string; issueNumber: number; updatedAt: string; targetLabels: string[]; appliedMarkers?: string[] }): string {
    return `${opts.owner}/${opts.repo}#${opts.issueNumber}:${opts.updatedAt}:${opts.targetLabels.join(',')}:${(opts.appliedMarkers ?? []).join(',')}`;
}

interface GitHubIssue {
    id: number;
    number: number;
    title: string;
    html_url: string;
    labels: Array<{ name: string } | string>;
    created_at: string;
    updated_at: string;
    pull_request?: unknown;
    user?: { id: number; login: string } | null;
}

async function resolveLabelApplierCached(opts: {
    octokit: PaginatedOctokitInstance;
    owner: string;
    repo: string;
    issueNumber: number;
    updatedAt: string;
    targetLabels: string[];
    staleMarkers: string[];
    appliedMarkers?: string[];
    log?: Logger;
}): Promise<TriggerEvidence | null> {
    const cacheKey = getLabelApplierCacheKey(opts);
    const cached = labelApplierCache.get(cacheKey);
    if (cached !== undefined && cached.expiresAt > Date.now()) return cached.evidence;

    try {
        // Let API errors propagate to here. Errors must NOT be cached because
        // the cache key only rotates when the issue's updatedAt changes, which
        // would stall the issue indefinitely after a transient failure.
        const result = await readTriggerApplicationEvidence(opts);
        // Only cache resolved actors. A missing actor from a successful timeline
        // lookup means the labeled event isn't visible yet (GitHub timeline
        // eventual consistency). Caching it would stall the issue until
        // updatedAt changes, since that's the only thing that rotates the cache key.
        if (result.actor !== null) {
            // FIFO eviction — oldest-inserted key is dropped (not LRU).
            labelApplierCache.delete(cacheKey);
            if (labelApplierCache.size >= LABEL_APPLIER_CACHE_MAX) {
                const first = labelApplierCache.keys().next().value;
                if (first !== undefined) labelApplierCache.delete(first);
            }
            labelApplierCache.set(cacheKey, {
                evidence: result,
                expiresAt: result.staleSinceApplied || result.orderingUnverified || result.appliedMarkerUnseen ? Date.now() + STALE_EVIDENCE_CACHE_TTL_MS : Infinity,
            });
        }
        return result;
    } catch (err) {
        // Transient API error (rate limit, network blip). Return null but do NOT
        // cache so the issue is retried on the next poll cycle. The caller fails
        // closed when actor identity is required for whitelist authorization.
        opts.log?.warn(
            { owner: opts.owner, repo: opts.repo, issueNumber: opts.issueNumber, error: (err as Error).message },
            'Timeline API lookup failed — actor unknown. Will retry on next poll.'
        );
        return null;
    }
}

const BOT_LOGIN_PATTERN = /\[bot\]$/i;

function issueSeatConsumed(issue: DetectedIssue): boolean {
    const actor = issue.triggeredBy?.trim();
    return Boolean(actor && !BOT_LOGIN_PATTERN.test(actor));
}

/**
 * The seat the queued work consumes. A recovered plugin command is the command
 * author's request, classified as its own intake would have (its label was
 * applied by ProPR's bot); ordinary work is the label applier's.
 */
function queuedSeatConsumed(issue: DetectedIssue, command: ClaimedIssueCommand | null, carried: boolean): boolean {
    return carried && command?.intent.seatConsumed !== undefined ? command.intent.seatConsumed : issueSeatConsumed(issue);
}

function excludeLabelsFor(triggers: string[]): string[] {
    return triggers.flatMap(label => [`${label}-processing`, `${label}-done`, `${label}-cancelled`]);
}

// Restoration evidence must show an application ordered after every stale
// marker, including each currently applied one.
function provesTriggerReapplied(evidence: TriggerEvidence | null): boolean {
    return Boolean(evidence?.actor) && !evidence?.staleSinceApplied && !evidence?.orderingUnverified && !evidence?.appliedMarkerUnseen;
}

// The trigger admission selects; restoration evidence must be for this trigger.
// A producer's verified renewed trigger wins while it is still configured and
// present, so the job records the trigger that requested it; otherwise the
// first configured trigger present is used.
function admissionTrigger(labels: string[], triggers: string[], renewed?: string): string | undefined {
    if (renewed && triggers.includes(renewed) && labels.includes(renewed)) return renewed;
    return triggers.find(label => labels.includes(label));
}

type PollingEvidenceReader = (targetLabels: string[], staleFor?: string) => Promise<TriggerEvidence | null>;

/**
 * Timeline evidence for a polled issue and the trigger whose application
 * requested it, so admission records that trigger rather than the first
 * configured one present. `stale` without a `renewedTrigger` is not restorable.
 */
async function pollingTriggerEvidence(labels: string[], triggers: string[], read: PollingEvidenceReader): Promise<{ stale: boolean; evidence: TriggerEvidence | null; renewedTrigger?: string }> {
    const present = triggers.filter(label => labels.includes(label));
    const stale = !!present[0] && hasStaleTriggerLabels(labels, present[0], triggers);
    if (!stale) {
        const evidence = await read(triggers);
        if (present.length < 2) return { stale, evidence };
        // Several triggers without a stale marker (e.g. a closure obligation
        // settled without publishing one): the request is the latest
        // application of a present trigger. The latest application of any
        // trigger may be of one since removed, so present ones are reread.
        const appliedPresent = (found: TriggerEvidence | null) => present.find(label => label.toLowerCase() === found?.appliedLabel);
        return { stale, evidence, renewedTrigger: appliedPresent(evidence) ?? appliedPresent(await read(present)) };
    }
    // Restoration needs an application of the trigger admission will use;
    // another trigger's newer (possibly removed) application is not renewed
    // intent for it. Another present trigger applied after the stale markers
    // is a new request of its own.
    const evidence = await read([present[0]], present[0]);
    if (provesTriggerReapplied(evidence)) return { stale, evidence, renewedTrigger: present[0] };
    for (const other of present.slice(1)) {
        if (!hasStaleTriggerLabels(labels, other, triggers)) continue;
        const otherEvidence = await read([other], other);
        if (provesTriggerReapplied(otherEvidence)) return { stale, evidence: otherEvidence, renewedTrigger: other };
    }
    return { stale, evidence };
}

// A closure whose `-cancelled` marker failed to publish still withdraws intent:
// reopening alone must not admit the issue. Settlement failures fail closed.
async function settleIssueWithdrawalCleanup(issue: DetectedIssue, redisClient: Redis, log: Logger): Promise<CleanupVerdict> {
    try {
        return await settleWithdrawalCleanups(redisClient, target => target.number === issue.number
            && `${target.repoOwner}/${target.repoName}`.toLowerCase() === `${issue.repoOwner}/${issue.repoName}`.toLowerCase());
    } catch (error) {
        log.warn({ issueNumber: issue.number, error: (error as Error).message }, 'Could not settle retained cancellation exclusion; skipping issue');
        return { idle: true };
    }
}

/** Deletes the issue's dedupe window only while it still holds this delivery's correlation ID. */
/**
 * The data of the issue's job, the evidence a claimed plugin command reads:
 * the job of the issue's dispatch while the queue holds it, the data its live
 * dispatch record committed for its add otherwise, or a job queued before
 * dispatch records under the issue's old job ID.
 */
async function issueDispatchJobData(issue: Pick<DetectedIssue, 'repoOwner' | 'repoName' | 'number'>): Promise<unknown> {
    const queue = await getIssueQueue();
    const row = await readIssueDispatch(db, issue.repoOwner, issue.repoName, issue.number);
    if (!row) return (await queue.getJob(legacyIssueJobId(issue.repoOwner, issue.repoName, issue.number)))?.data;
    const job = await queue.getJob(row.job_id);
    if (job) return job.data;
    return isLiveDispatch(row) && row.job_data ? JSON.parse(row.job_data) as unknown : undefined;
}

const RELEASE_OWNED_DEDUPE_SCRIPT = "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end";

// Trust the configured GitHub App bot as well as actors on the user whitelist.
function authorizeTrigger(issue: DetectedIssue, repository: string, log: Logger): boolean {
    if (isAuthorizedIssueTriggerActor(issue.triggeredBy)) return true;
    log.warn(
        { issueNumber: issue.number, repository, triggeredBy: issue.triggeredBy ?? null, source: issue.source },
        issue.triggeredBy
            ? 'Trigger actor not in whitelist, skipping'
            : 'No triggeredBy on issue — skipping (fail closed). Check that all DetectedIssue producers populate triggeredBy.',
    );
    return false;
}

async function logIssueDetectedActivity(redisClient: Redis, issue: DetectedIssue, timestamp: number, log: Logger): Promise<void> {
    try {
        const activity = {
            id: `activity-${timestamp}-${issue.id}`,
            type: 'issue_created',
            timestamp: new Date().toISOString(),
            repository: `${issue.repoOwner}/${issue.repoName}`,
            issueNumber: issue.number,
            description: `New issue #${issue.number} detected for matrix processing`,
            status: 'info'
        };
        await redisClient.lpush('system:activity:log', JSON.stringify(activity));
        await redisClient.ltrim('system:activity:log', 0, 999);
    } catch (activityError) {
        log.warn({ error: (activityError as Error).message }, 'Failed to log activity');
    }
}

async function resolvePrimaryProcessingLabels(): Promise<string[]> {
    const labels = getPrimaryProcessingLabels();
    if (labels.length > 0) return labels;
    await loadPrimaryProcessingLabelsFromConfig();
    return getPrimaryProcessingLabels();
}

export async function processDetectedIssue(
    issue: DetectedIssue, correlationId: string, redisClient: Redis,
    readBlocker?: () => Promise<AgentIntakeBlocker | null>,
): Promise<DeliveryDisposition> {
    const correlatedLogger: Logger = logger.withCorrelation(correlationId);
    const repoFullName = `${issue.repoOwner}/${issue.repoName}`;

    const primaryProcessingLabels = await resolvePrimaryProcessingLabels();
    const allExcludeLabels = excludeLabelsFor(primaryProcessingLabels);

    // Check for processing labels BEFORE acquiring dedup lock
    // This ensures invalid events don't block subsequent valid events
    let triggeringLabel = admissionTrigger(issue.labels, primaryProcessingLabels, issue.renewedTrigger);

    if (!triggeringLabel) {
        correlatedLogger.info({
            issueNumber: issue.number,
            repository: repoFullName,
            issueLabels: issue.labels,
            expectedLabels: primaryProcessingLabels
        }, 'Issue does not have any primary processing label, skipping');
        return { status: 'ignored', reason: 'no_processing_label' };
    }

    if (!authorizeTrigger(issue, repoFullName, correlatedLogger)) {
        return { status: 'ignored', reason: 'user_not_allowed' };
    }

    // An epic's tracking issue is never work, even when someone labels it. An undecidable lookup
    // throws before the dedupe window, so the delivery is redelivered / repolled, not discarded.
    if (await isEpicTrackingIssue(repoFullName, issue.number, { log: correlatedLogger })) {
        correlatedLogger.info({ issueNumber: issue.number, repository: repoFullName }, 'Issue is an epic tracking issue, skipping');
        return { status: 'ignored', reason: 'epic_tracking_issue' };
    }

    const blocker = await readBlocker?.();
    if (blocker) {
        return skipAgentIntake(redisClient, { repository: repoFullName, number: issue.number, kind: 'issue' }, blocker);
    }

    // Only a trigger reapplication is renewed intent. Unrelated label events
    // fall through to the exclude check, which keeps cancelled issues idle.
    if (issue.triggerReapplied && hasStaleTriggerLabels(issue.labels, triggeringLabel, primaryProcessingLabels)) {
        const labels = await restoreIssueTrigger({ repoOwner: issue.repoOwner, repoName: issue.repoName, number: issue.number, kind: 'issue', triggeringLabel });
        if (!labels) return { status: 'ignored', reason: 'intent_not_current' };
        issue = { ...issue, labels };
    }

    if (allExcludeLabels.some(excludeLabel => issue.labels.includes(excludeLabel))) {
        correlatedLogger.debug({ issueNumber: issue.number, repository: repoFullName }, 'Issue has exclude labels, skipping');
        return { status: 'ignored', reason: 'issue_has_terminal_label' };
    }

    const cleanup = await settleIssueWithdrawalCleanup(issue, redisClient, correlatedLogger);
    if (cleanup.idle) return { status: 'ignored', reason: 'intent_not_current' };
    // Settlement released the closure obligation on fresh evidence of a trigger
    // applied after the closure. That trigger requested this job unless the
    // producer verified an application of its own.
    triggeringLabel = admissionTrigger(issue.labels, primaryProcessingLabels, issue.renewedTrigger ?? cleanup.renewedTrigger) ?? triggeringLabel;

    // Deduplicate rapid-fire webhook events (e.g., multiple labels added at once)
    // Use Redis SET NX with TTL to ensure only one job is queued per issue within the window
    // This runs AFTER label validation to prevent invalid events from blocking valid ones
    const dedupeKey = `issue:dedup:${issue.repoOwner}:${issue.repoName}:${issue.number}`;
    const dedupeTTL = 30; // seconds - enough time for label events to consolidate
    const acquired = await redisClient.set(dedupeKey, correlationId, 'EX', dedupeTTL, 'NX');

    if (!acquired) {
        correlatedLogger.debug({
            issueNumber: issue.number,
            repository: repoFullName,
            dedupeKey
        }, 'Issue processing already triggered recently, skipping duplicate');
        return { status: 'ignored', reason: 'duplicate_delivery' };
    }

    correlatedLogger.info({
        issueId: issue.id,
        issueNumber: issue.number,
        issueTitle: issue.title,
        issueUrl: issue.url,
        repository: repoFullName,
        labels: issue.labels,
        triggeringLabel
    }, 'Detected eligible issue');

    correlatedLogger.info({
        issueId: issue.id,
        issueNumber: issue.number,
        repository: repoFullName,
        triggeringLabel
    }, 'Enqueueing parent job for matrix dispatch');

    const storedJobData = (): Promise<unknown> => issueDispatchJobData(issue);

    // A plugin command that published this issue's label but failed to queue
    // its job: the label starts the job carrying that command, not ordinary work.
    // It is claimed before the add, so a refusal of the command either retires
    // it first (this label then queues ordinary work) or finds it started. A
    // claim another label path is still carrying into its job leaves this
    // label nothing to queue: ordinary work would take the command's job ID.
    // That claim is a reservation, not a job: its process may have stopped
    // before the add, in which case nothing else wakes the command once the
    // lease runs out. So this delivery is not acknowledged (the relay makes it
    // again, and the poller comes back), and the dedupe window it took is
    // released, so that redelivery reaches the claim again and either finds
    // the job queued or reclaims the command.
    const { status: claimStatus, claimed: pendingCommand } = await claimPendingIssueCommand(redisClient, issue, { storedJobData });
    if (claimStatus === 'in_flight') {
        correlatedLogger.info({ issueNumber: issue.number, repository: repoFullName }, 'A plugin command claimed for this issue is still being queued; leaving the delivery for later');
        await redisClient.eval(RELEASE_OWNED_DEDUPE_SCRIPT, 1, dedupeKey, correlationId).catch((releaseError: unknown) => {
            correlatedLogger.warn({ issueNumber: issue.number, repository: repoFullName, error: (releaseError as Error).message }, 'Could not release the issue dedupe window; the redelivery waits for it to run out');
        });
        throw new Error(`A plugin command claimed for issue ${repoFullName}#${issue.number} is still being queued; the label delivery is settled by a later delivery`);
    }

    try {
        const timestamp = Date.now();
        const issueJob = {
            repoOwner: issue.repoOwner,
            repoName: issue.repoName,
            number: issue.number,
            ...(issue.triggeredById ? { userId: issue.triggeredById } : {}),
            triggeringLabel,
            correlationId: generateCorrelationId(),
            ...issueCommandJobFields(pendingCommand),
        };

        // The issue's dispatch record decides whether this trigger starts a run; each run's job has an ID of its own.
        const dispatch: { result?: IssueDispatchResult } = {};
        const enqueue = async (): Promise<void> => {
            dispatch.result = await enqueueIssueDispatch(
                { owner: issue.repoOwner, repo: issue.repoName, issueNumber: issue.number, data: issueJob },
                {
                    queue: await getIssueQueue() as DispatchQueue,
                    retryAdd: add => withRetry(add, { ...retryConfigs.redis, correlationId }, `add_issue_to_queue_${issue.number}`),
                },
            );
        };
        // A dispatch already queued or running keeps its own data: a claimed command
        // is kept only once the issue's dispatch job carries it.
        const carried = await carryClaimedIssueCommand(redisClient, pendingCommand, { add: enqueue, queued: issueJob, storedJobData }, correlatedLogger);
        const dispatched = dispatch.result;
        if (dispatched?.outcome === 'already_queued') {
            correlatedLogger.debug({ issueNumber: issue.number, repository: repoFullName, jobId: dispatched.jobId }, 'A dispatch of this issue is already queued or running, skipping duplicate');
            return { status: 'ignored', reason: 'job_already_queued' };
        }
        const jobId = dispatched?.jobId;

        await logIssueDetectedActivity(redisClient, issue, timestamp, correlatedLogger);

        correlatedLogger.info({
            jobId,
            issueNumber: issue.number,
            repository: repoFullName,
            issueCorrelationId: issueJob.correlationId
        }, 'Successfully added parent job to processing queue');
        return { status: 'accepted', billing: { seatConsumed: queuedSeatConsumed(issue, pendingCommand, carried) } };

    } catch (error) {
        handleError(error, `Failed to add issue ${issue.number} to queue`, { correlationId });
        throw error;
    }
}

export async function fetchIssuesForRepo(
    octokit: PaginatedOctokitInstance, repoFullName: string, correlationId: string,
    recovery?: { issueNumbers: ReadonlySet<number>; includeOtherIssues?: boolean; onNoLongerEligible: (numbers: number[]) => Promise<void> },
): Promise<DetectedIssue[]> {
    const correlatedLogger: Logger = logger.withCorrelation(correlationId);
    const [owner, repo] = repoFullName.split('/');

    if (!owner || !repo) {
        correlatedLogger.warn({ repo: repoFullName }, 'Invalid repository format. Skipping.');
        return [];
    }

    const primaryProcessingLabels = getPrimaryProcessingLabels();
    const allExcludeLabels = excludeLabelsFor(primaryProcessingLabels);

    const fetchWithRetry = (): Promise<GitHubIssue[]> => withRetry(
        async () => {
            const allIssues: GitHubIssue[] = [];

            for (const primaryLabel of primaryProcessingLabels) {
                const issues = await octokit.paginate('GET /repos/{owner}/{repo}/issues', {
                    owner,
                    repo,
                    state: 'open',
                    labels: primaryLabel,
                    per_page: 100,
                    sort: 'created',
                    direction: 'desc'
                }) as GitHubIssue[];

                for (const issue of issues) {
                    if (!allIssues.find(i => i.id === issue.id)) {
                        allIssues.push(issue);
                    }
                }
            }

            const filteredIssues = allIssues.filter(issue => {
                if (issue.pull_request || (recovery && !recovery.includeOtherIssues && !recovery.issueNumbers.has(issue.number))) return false;

                const labelNames = issue.labels.map(label =>
                    typeof label === 'string' ? label : label.name
                );

                // Cancelled requests, and requests whose processing marker
                // survived failed cleanup, need to reach timeline evidence and
                // restoration. Done markers still block.
                const trigger = admissionTrigger(labelNames, primaryProcessingLabels);
                const restorable = !!trigger && hasStaleTriggerLabels(labelNames, trigger, primaryProcessingLabels);
                return !allExcludeLabels.some(excludeLabel => labelNames.includes(excludeLabel)
                    && (!restorable || excludeLabel.endsWith('-done')));
            });

            const pullRequestCount = allIssues.filter(issue => issue.pull_request).length;

            correlatedLogger.debug({
                repo: repoFullName,
                totalIssues: allIssues.length,
                pullRequests: pullRequestCount,
                filteredIssues: filteredIssues.length,
                excludedLabels: allExcludeLabels
            }, 'Filtered issues (excluding PRs and labels)');

            return filteredIssues;
        },
        { ...retryConfigs.githubApi, correlationId },
        `fetch_issues_${repoFullName}`
    );

    try {
        const items = await fetchWithRetry();

        correlatedLogger.info({
            repo: repoFullName,
            count: items.length
        }, `Found ${items.length} matching issues.`);

        const detected: DetectedIssue[] = [];
        const hasWhitelist = getGithubUserWhitelist().length > 0;

        // Resolve label appliers with bounded concurrency to avoid N+1
        // sequential timeline API calls when many issues match at once.
        const MAX_CONCURRENT_TIMELINE = 5;
        if (recovery) {
            const eligible = new Set(items.map(item => item.number));
            await recovery.onNoLongerEligible([...recovery.issueNumbers].filter(number => !eligible.has(number)));
        }
        for (let i = 0; i < items.length; i += MAX_CONCURRENT_TIMELINE) {
            const batch = items.slice(i, i + MAX_CONCURRENT_TIMELINE);
            const results = await Promise.all(batch.map(async (issue) => {
                const labels = issue.labels.map(l => typeof l === 'string' ? l : l.name);
                const { stale, evidence, renewedTrigger } = await pollingTriggerEvidence(labels, primaryProcessingLabels, (targetLabels, staleFor) => resolveLabelApplierCached({
                    octokit, owner, repo, issueNumber: issue.number, updatedAt: issue.updated_at,
                    targetLabels,
                    staleMarkers: staleFor ? staleTriggerMarkers(staleFor, primaryProcessingLabels) : [],
                    appliedMarkers: staleFor ? labels : [],
                    log: correlatedLogger
                }));
                // Reopening a cancelled issue is not renewed intent: restoration
                // requires the trigger to have been reapplied after its stale
                // `-processing`/`-cancelled` marker, matching webhook-mode behaviour.
                // A marker still applied but not yet visible in the timeline
                // leaves that ordering unproven, so restoration waits.
                if (stale && !renewedTrigger) {
                    correlatedLogger.debug({ issueNumber: issue.number, repository: repoFullName }, 'Stale issue has no trigger reapplication after its stale marker — skipping');
                    return null;
                }
                const labelApplier = evidence?.actor ?? null;
                if (labelApplier === null) {
                    if (hasWhitelist) {
                        correlatedLogger.warn(
                            { issueNumber: issue.number, repository: repoFullName },
                            'Could not determine label applier — skipping issue (fail closed). Will retry on timeline lookup failures; if the label event is too old to appear in the recent timeline window, remove and re-apply the processing label, or raise LABEL_APPLIER_TIMELINE_MAX_PAGES.'
                        );
                        return null;
                    }
                    correlatedLogger.warn(
                        { issueNumber: issue.number, repository: repoFullName },
                        'Could not determine label applier — processing without stable user ownership because no whitelist is configured.'
                    );
                }
                const triggeredBy = labelApplier?.login ?? issue.user?.login;
                return {
                    id: issue.id,
                    number: issue.number,
                    title: issue.title,
                    url: issue.html_url,
                    repoOwner: owner,
                    repoName: repo,
                    labels,
                    createdAt: issue.created_at,
                    updatedAt: issue.updated_at,
                    ...(triggeredBy ? { triggeredBy } : {}),
                    ...(labelApplier ? { triggeredById: labelApplier.userId } : {}),
                    source: 'polling' as const,
                    // The stale-marker gate above already required newer trigger evidence.
                    ...(stale ? { triggerReapplied: true } : {}),
                    ...(renewedTrigger ? { renewedTrigger } : {})
                };
            }));
            detected.push(...results.filter(issue => issue !== null));
        }
        return detected;
    } catch (error) {
        const err = error as Error & { status?: number };
        handleError(error, `fetch_issues_${repoFullName}`, { correlationId });

        if (err.status === 403 && err.message && err.message.includes('rate limit')) {
            correlatedLogger.warn('GitHub API rate limit likely exceeded. Consider increasing polling interval.');
        }

        return [];
    }
}
