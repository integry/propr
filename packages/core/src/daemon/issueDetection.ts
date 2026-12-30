import { Redis } from 'ioredis';
import type { Logger } from 'pino';
import { GitHubRateLimitError } from '../auth/githubRateLimit.js';
import { withConnectLabelPreAdmissionRead } from './connectIssueLedgerReceipt.js';
import * as githubAuth from '../auth/githubAuth.js';
import type { PaginatedOctokitInstance } from '../auth/githubAuth.js';
import logger, { generateCorrelationId } from '../utils/logger.js';
import { handleError } from '../utils/errorHandler.js';
import { withRetry, retryConfigs } from '../utils/retryHandler.js';
import { admitDurableDetectedIssue, authorizeTrigger, issueUpdateJobFields, queuedSeatConsumed } from './durableIssueDetection.js';
import { db } from '../db/connection.js';
import { readIssueDispatchMode } from '../queue/issueDispatchCutover.js';
import { getIssueQueue } from '../queue/taskQueue.js';
import { getPrimaryProcessingLabels, isMonitoredRepository, loadPrimaryProcessingLabelsFromConfig } from './configLoader.js';
import { getGithubUserWhitelist } from '../utils/userWhitelist.js';
import type { DetectedIssue } from '../webhook/webhookHandler.js';
import { restoreIssueTrigger, settleWithdrawalCleanups } from '../services/taskIntent.js';
import type { CleanupVerdict } from '../services/withdrawalCleanup.js';
import { excludeLabelsFor, hasStaleTriggerLabels, readTriggerApplicationEvidence } from './triggerApplicationEvidence.js';
import { resolveLabelApplierCached } from './labelApplierCache.js';
import { pollingTriggerEvidence, waitingForRetry, hasLiveIssueJob, pollReceipt } from './pollingTriggerEvidence.js';
import { retainPausedConnectIssueLabel, skipAgentIntake, type AgentIntakeBlocker, type DeferredIssueLabel } from '../intake/agentIntakeReadiness.js';
import type { DeliveryDisposition } from '../intake/routingWebSocketProtocol.js';
import { EpicTrackingIssueLookupError, isEpicTrackingIssue } from '../services/taskPlanning/epicTrackingIssue.js';
import { claimPendingIssueCommand, issueCommandJobFields, carryClaimedIssueCommand } from '../plugins/issueCommandIntent.js';

export type { DetectedIssue };

interface GitHubIssue {
    body?: string | null;
    id: number;
    number: number;
    title: string;
    state?: string;
    html_url: string;
    labels: Array<{ name: string } | string>;
    created_at: string;
    updated_at: string;
    pull_request?: unknown;
    user?: { id: number; login: string } | null;
}

// The trigger admission selects; restoration evidence must be for this trigger.
// A producer's verified renewed trigger wins while it is still configured and
// present, so the job records the trigger that requested it; otherwise the
// first configured trigger present is used.
function admissionTrigger(labels: string[], triggers: string[], renewed?: string): string | undefined {
    if (renewed && triggers.includes(renewed) && labels.includes(renewed)) return renewed;
    return triggers.find(label => labels.includes(label));
}

// Capture the original body before queueing, regardless of the transport.
function detectedIssueSource(issue: GitHubIssue, eventIntake?: boolean): Pick<DetectedIssue, 'source' | 'issueBodySnapshot'> {
    return eventIntake
        ? { source: 'webhook-recovery', issueBodySnapshot: { body: issue.body ?? null } }
        : { source: 'polling', ...(issue.body !== undefined ? { issueBodySnapshot: { body: issue.body } } : {}) };
}

function detectedPollIssue(issue: GitHubIssue, origin: { owner: string; repo: string; labels: string[]; durable: boolean; eventIntake?: boolean; fresh?: boolean; primaryProcessingLabels: string[] },
    { evidence, stale, renewedTrigger }: Awaited<ReturnType<typeof pollingTriggerEvidence>>): DetectedIssue {
    const { owner, repo, labels, durable, eventIntake, fresh, primaryProcessingLabels } = origin;
    const labelApplier = evidence?.actor;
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
        ...detectedIssueSource(issue, eventIntake),
        ...(triggeredBy ? { triggeredBy } : {}),
        ...(labelApplier ? { triggeredById: labelApplier.userId } : {}),
        ...(fresh && evidence?.appliedAt !== undefined && evidence.appliedLabel === admissionTrigger(labels, primaryProcessingLabels, renewedTrigger)?.toLowerCase()
            ? { triggerAppliedAt: evidence.appliedAt, recoveredTriggerEventId: evidence.activeApplicationId } : {}),
        ...(!durable ? { legacyPollEventId: evidence?.activeApplicationId ?? null } : {}),
        // The stale-marker gate above already required newer trigger evidence.
        ...(stale ? { triggerReapplied: true } : {}),
        ...(renewedTrigger ? { renewedTrigger } : {})
    };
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
const RELEASE_OWNED_DEDUPE_SCRIPT = "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end";

function checkEpicTrackingForAdmission(issue: DetectedIssue, repository: string, log: Logger) {
    return withConnectLabelPreAdmissionRead(issue.connectLabelReceipt, () =>
        isEpicTrackingIssue(repository, issue.number, { log }).catch((error: unknown) => {
            // This specific wrapper can only be thrown when the pending epic's GET failed,
            // before a tracking issue was recovered or any dispatch was accepted.
            if (issue.connectLabelReceipt && error instanceof EpicTrackingIssueLookupError
                && error.cause instanceof GitHubRateLimitError) throw error.cause;
            throw error;
        }));
}

async function retainPausedDetection(
    issue: DetectedIssue, redis: Redis, readBlocker: () => Promise<AgentIntakeBlocker | null>,
): Promise<DeliveryDisposition | undefined> {
    const blocker = await readBlocker();
    if (!blocker) return;
    if (issue.connectLabelReceipt) return issue.recoveredTriggerEventId ? { status: 'blocked', reason: blocker }
        : retainPausedConnectIssueLabel(redis, issue.connectLabelReceipt, blocker);
    if (issue.recoveredTriggerEventId) return { status: 'ignored', reason: blocker };
    return skipAgentIntake(redis, { repository: `${issue.repoOwner}/${issue.repoName}`, number: issue.number, kind: 'issue' }, blocker);
}

export async function processDetectedIssue(
    issue: DetectedIssue, correlationId: string, redisClient: Redis,
    readBlocker?: () => Promise<AgentIntakeBlocker | null>,
): Promise<DeliveryDisposition> {
    const correlatedLogger: Logger = logger.withCorrelation(correlationId);
    const repoFullName = `${issue.repoOwner}/${issue.repoName}`;
    if (issue.recoveredTriggerEventId && !isMonitoredRepository(repoFullName)) return { status: 'ignored', reason: 'repository_not_monitored' };

    let primaryProcessingLabels = getPrimaryProcessingLabels();
    if (primaryProcessingLabels.length === 0) {
        await loadPrimaryProcessingLabelsFromConfig();
        primaryProcessingLabels = getPrimaryProcessingLabels();
    }

    // Check for processing labels BEFORE acquiring dedup lock
    // This ensures invalid events don't block subsequent valid events
    const triggeringLabel = admissionTrigger(issue.labels, primaryProcessingLabels, issue.renewedTrigger);

    if (!triggeringLabel) {
        correlatedLogger.info({ issueNumber: issue.number, repository: repoFullName, issueLabels: issue.labels, expectedLabels: primaryProcessingLabels },
            'Issue does not have any primary processing label, skipping');
        return { status: 'ignored', reason: 'no_processing_label' };
    }

    if (!authorizeTrigger(issue, repoFullName, correlatedLogger)) {
        return { status: 'ignored', reason: 'user_not_allowed' };
    }

    // An epic's tracking issue is never work, even when someone labels it. An undecidable lookup
    // throws before the dedupe window, so the delivery is redelivered / repolled, not discarded.
    if (await checkEpicTrackingForAdmission(issue, repoFullName, correlatedLogger)) {
        correlatedLogger.info({ issueNumber: issue.number, repository: repoFullName }, 'Issue is an epic tracking issue, skipping');
        return { status: 'ignored', reason: 'epic_tracking_issue' };
    }

    const checkPause = readBlocker && (() => retainPausedDetection(issue, redisClient, readBlocker));
    const paused = await checkPause?.();
    if (paused) return paused;

    const mode = await readIssueDispatchMode(db);
    if (mode === 'transition') throw new Error('Issue dispatch is paused for cutover');
    const connect = !!(issue.connectLabelReceipt || issue.requiresDurableIssueDispatch);
    if (connect && mode !== 'durable') {
        // The socket might have negotiated before an operator switched dispatch modes.
        throw new Error('Connect issue label recovery requires durable issue dispatch');
    }
    if (mode === 'durable') {
        return admitDurableDetectedIssue(db, redisClient, issue, {
            trigger: triggeringLabel, triggers: primaryProcessingLabels, beforeReserve: connect ? checkPause : undefined,
        });
    }

    return processLegacyDetectedIssue(issue, correlationId, redisClient, { primaryProcessingLabels, triggeringLabel });
}

async function processLegacyDetectedIssue(
    issue: DetectedIssue, correlationId: string, redisClient: Redis,
    { primaryProcessingLabels, triggeringLabel }: { primaryProcessingLabels: string[]; triggeringLabel: string },
): Promise<DeliveryDisposition> {
    const correlatedLogger = logger.withCorrelation(correlationId);
    const repoFullName = `${issue.repoOwner}/${issue.repoName}`;
    const allExcludeLabels = excludeLabelsFor(primaryProcessingLabels);
    // Only a trigger reapplication is renewed intent. Unrelated label events
    // fall through to the exclude check, which keeps cancelled issues idle.
    const waiting = waitingForRetry(issue, triggeringLabel);
    if (issue.triggerReapplied && (waiting || hasStaleTriggerLabels(issue.labels, triggeringLabel, primaryProcessingLabels))) {
        const labels = await restoreIssueTrigger({ repoOwner: issue.repoOwner, repoName: issue.repoName, number: issue.number, kind: 'issue', triggeringLabel }, { restoreWaiting: waiting });
        if (!labels) return { status: 'ignored', reason: 'intent_not_current' };
        issue = { ...issue, labels };
    }

    if (allExcludeLabels.some(excludeLabel => issue.labels.includes(excludeLabel)) || waitingForRetry(issue, triggeringLabel)) {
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
        correlatedLogger.debug({ issueNumber: issue.number, repository: repoFullName, dedupeKey }, 'Issue processing already triggered recently, skipping duplicate');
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

    const queue = await getIssueQueue();
    if (await hasLiveIssueJob(queue, issue)) {
        correlatedLogger.debug({ issueNumber: issue.number, repository: repoFullName }, 'An issue job is already queued or running, skipping duplicate');
        return { status: 'ignored', reason: 'job_already_queued' };
    }

    correlatedLogger.info({ issueId: issue.id, issueNumber: issue.number, repository: repoFullName, triggeringLabel }, 'Enqueueing parent job for matrix dispatch');

    // Use consistent jobId without timestamp for deduplication - BullMQ will reject duplicates
    const jobId = `issue-${issue.repoOwner}-${issue.repoName}-${issue.number}`;
    const storedJobData = async (): Promise<unknown> => (await (await getIssueQueue()).getJob(jobId))?.data;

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
        const receipt = await pollReceipt(redisClient, issue, !!pendingCommand);
        if (!receipt) return { status: 'ignored', reason: 'duplicate_delivery' };
        const timestamp = Date.now();
        const issueJob = {
            ...receipt,
            ...(!pendingCommand && { intakePlanning: { issue: { ...issue, renewedTrigger: triggeringLabel }, triggers: primaryProcessingLabels } }),
            legacyProcessingMarkers: primaryProcessingLabels.map(label => `${label}-processing`),
            repoOwner: issue.repoOwner,
            repoName: issue.repoName,
            number: issue.number,
            ...issueUpdateJobFields(issue, timestamp),
            ...(issue.triggeredById ? { userId: issue.triggeredById } : {}),
            triggeringLabel,
            correlationId: generateCorrelationId(),
            ...issueCommandJobFields(pendingCommand),
        };

        const addToQueueWithRetry = (): Promise<unknown> => withRetry(
            async () => (await getIssueQueue()).add('processGitHubIssue', issueJob, {
                jobId,
                attempts: 3,
                backoff: { type: 'exponential', delay: 2000 },
                removeOnComplete: true, // Allow new job with same ID after completion
                removeOnFail: true,     // Allow retry by re-adding label after failure
            }),
            { ...retryConfigs.redis, correlationId },
            `add_issue_to_queue_${issue.number}`
        );

        // An add whose ID is taken keeps the existing job (e.g. one delayed for a
        // retry), so the claim is kept only once the stored job carries the command.
        const carried = await carryClaimedIssueCommand(redisClient, pendingCommand, { add: addToQueueWithRetry, queued: issueJob, storedJobData }, correlatedLogger);

        try {
            const activity = {
                id: `activity-${timestamp}-${issue.id}`,
                type: 'issue_created',
                timestamp: new Date().toISOString(),
                repository: repoFullName,
                issueNumber: issue.number,
                description: `New issue #${issue.number} detected for matrix processing`,
                status: 'info'
            };
            await redisClient.lpush('system:activity:log', JSON.stringify(activity));
            await redisClient.ltrim('system:activity:log', 0, 999);
        } catch (activityError) {
            const err = activityError as Error;
            correlatedLogger.warn({ error: err.message }, 'Failed to log activity');
        }

        correlatedLogger.info({ jobId, issueNumber: issue.number, repository: repoFullName, issueCorrelationId: issueJob.correlationId },
            'Successfully added parent job to processing queue');
        return { status: 'accepted', billing: { seatConsumed: queuedSeatConsumed(issue, pendingCommand, carried) } };

    } catch (error) {
        handleError(error, `Failed to add issue ${issue.number} to queue`, { correlationId });
        throw error;
    }
}

export async function fetchIssuesForRepo(
    octokit: PaginatedOctokitInstance, repoFullName: string, correlationId: string,
    recovery?: { issueNumbers: ReadonlySet<number>; includeOtherIssues?: boolean; eventIntake?: boolean; onNoLongerEligible: (numbers: number[]) => Promise<void> },
): Promise<DetectedIssue[]> {
    const correlatedLogger: Logger = logger.withCorrelation(correlationId);
    const [owner, repo] = repoFullName.split('/');

    if (!owner || !repo) {
        correlatedLogger.warn({ repo: repoFullName }, 'Invalid repository format. Skipping.');
        return [];
    }

    const primaryProcessingLabels = getPrimaryProcessingLabels();
    const fetchWithRetry = (durable: boolean): Promise<GitHubIssue[]> => withRetry(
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

                return hasEligibleIssueLabels(issue, primaryProcessingLabels, durable);
            });

            const pullRequestCount = allIssues.filter(issue => issue.pull_request).length;

            correlatedLogger.debug({
                repo: repoFullName,
                totalIssues: allIssues.length,
                pullRequests: pullRequestCount,
                filteredIssues: filteredIssues.length,
                excludedLabels: excludeLabelsFor(primaryProcessingLabels)
            }, 'Filtered issues (excluding PRs and labels)');

            return filteredIssues;
        },
        { ...retryConfigs.githubApi, correlationId },
        `fetch_issues_${repoFullName}`
    );

    try {
        const durable = await readIssueDispatchMode(db) === 'durable';
        const items = await fetchWithRetry(durable);

        correlatedLogger.info({ repo: repoFullName, count: items.length }, `Found ${items.length} matching issues.`);

        const detected: DetectedIssue[] = [];

        // Resolve label appliers with bounded concurrency to avoid N+1
        // sequential timeline API calls when many issues match at once.
        const MAX_CONCURRENT_TIMELINE = 5;
        if (recovery) {
            const eligible = new Set(items.map(item => item.number));
            await recovery.onNoLongerEligible([...recovery.issueNumbers].filter(number => !eligible.has(number)));
        }
        for (let i = 0; i < items.length; i += MAX_CONCURRENT_TIMELINE) {
            const batch = items.slice(i, i + MAX_CONCURRENT_TIMELINE);
            const results = await Promise.all(batch.map(async issue => (await evaluateIssueLabelEvidence(issue, {
                octokit, owner, repo, durable, eventIntake: recovery?.eventIntake, primaryProcessingLabels, log: correlatedLogger,
            })).detected));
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

function issueLabelNames(issue: GitHubIssue): string[] {
    return issue.labels.map(label => typeof label === 'string' ? label : label.name);
}

function hasEligibleIssueLabels(issue: GitHubIssue, triggers: string[], durable: boolean): boolean {
    // Durable renewal can supersede a done marker, but only with a strictly
    // later, still-active timeline receipt. Legacy could only restore stale work.
    if (durable) return true;
    const labels = issueLabelNames(issue);
    const trigger = admissionTrigger(labels, triggers);
    const restorable = !!trigger && hasStaleTriggerLabels(labels, trigger, triggers);
    return !excludeLabelsFor(triggers).some(exclude => labels.includes(exclude) && (!restorable || exclude.endsWith('-done')));
}

async function evaluateIssueLabelEvidence(issue: GitHubIssue, origin: {
    octokit: PaginatedOctokitInstance; owner: string; repo: string; durable: boolean; eventIntake?: boolean; fresh?: boolean;
    primaryProcessingLabels: string[]; boundTrigger?: string; log: Logger;
}): Promise<{ detected: DetectedIssue | null; superseded?: boolean }> {
    const { octokit, owner, repo, durable, fresh, primaryProcessingLabels, log } = origin;
    const labels = issueLabelNames(issue);
    // Discovery selects among configured triggers; a Connect recovery proves the one
    // named by its receipt. Exclusions still come from all configured triggers.
    const candidates = origin.boundTrigger ? [origin.boundTrigger] : primaryProcessingLabels;
    const evidence = await pollingTriggerEvidence(labels, candidates, (targetLabels, staleMarkers = []) => {
        const input = { octokit, owner, repo, issueNumber: issue.number, targetLabels, staleMarkers, appliedMarkers: staleMarkers.length ? labels : [] };
        return fresh ? readTriggerApplicationEvidence({ ...input, checkApplicationTime: true })
            : resolveLabelApplierCached({ ...input, updatedAt: issue.updated_at, log });
    }, durable ? excludeLabelsFor(primaryProcessingLabels).filter(marker => labels.includes(marker)) : undefined);
    if (evidence.stale && !evidence.renewedTrigger) {
        // Reopening is not renewed intent. An applied marker not visible in
        // the timeline means ordering is unproven, not that it was superseded.
        log.debug({ issueNumber: issue.number, repository: `${owner}/${repo}` }, 'Stale issue has no trigger reapplication after its stale marker — skipping');
        const applied = evidence.evidence;
        return { detected: null, superseded: applied?.staleSinceApplied && !applied.orderingUnverified && !applied.appliedMarkerUnseen };
    }
    if (!evidence.evidence?.actor) {
        const hasWhitelist = getGithubUserWhitelist().length > 0;
        log.warn({ issueNumber: issue.number, repository: `${owner}/${repo}` }, hasWhitelist
            ? 'Could not determine label applier — skipping issue (fail closed). Will retry on timeline lookup failures; if the label event is too old to appear in the recent timeline window, remove and re-apply the processing label, or raise LABEL_APPLIER_TIMELINE_MAX_PAGES.'
            : 'Could not determine label applier — reporting the issue without stable user ownership; ordinary polling waits for timeline evidence.');
        if (hasWhitelist) return { detected: null };
    }
    if (origin.boundTrigger && evidence.evidence?.activeApplicationId) evidence.renewedTrigger = origin.boundTrigger;
    return { detected: detectedPollIssue(issue, { ...origin, labels }, evidence) };
}

/** Recover exact observations only, never inspect arbitrary issues in the repo. */
export async function fetchDeferredDirectIssue(
    octokit: PaginatedOctokitInstance, repository: string, receipt: DeferredIssueLabel, correlationId: string,
): Promise<DetectedIssue | 'retry' | 'discard'> {
    if (receipt.reason !== 'connect_intake_paused') return fetchDeferredIssueApplication(octokit, repository, receipt, { correlationId });
    if (githubAuth.githubInstallationAuthMode !== 'relay' || receipt.installationId !== process.env.GH_INSTALLATION_ID
        || await readIssueDispatchMode(db) !== 'durable') return 'retry';
    const [owner, repo] = repository.split('/');
    if (!owner || !repo || !getPrimaryProcessingLabels().includes(receipt.trigger)) return 'discard';
    const { data } = await octokit.request('GET /repos/{owner}/{repo}', { owner, repo });
    if (data.id !== receipt.repositoryId || data.full_name.toLowerCase() !== repository) return 'discard';
    const issue = await fetchDeferredIssueApplication(octokit, repository, receipt, { correlationId });
    return typeof issue === 'object' ? { ...issue, requiresDurableIssueDispatch: true } : issue;
}

function matchesDeferredIssue(issue: GitHubIssue, receipt: DeferredIssueLabel): boolean {
    return issue.id === receipt.issueId && issue.number === receipt.number && issue.state === 'open' && !issue.pull_request
        && issueLabelNames(issue).includes(receipt.trigger);
}

export async function fetchDeferredIssueApplication(
    octokit: PaginatedOctokitInstance, repository: string, receipt: DeferredIssueLabel,
    { correlationId, negotiatedRetry }: { correlationId: string; negotiatedRetry?: true },
): Promise<DetectedIssue | 'retry' | 'discard'> {
    const [owner, repo] = repository.split('/');
    const primaryProcessingLabels = getPrimaryProcessingLabels();
    if (!owner || !repo || !primaryProcessingLabels.includes(receipt.trigger)) return 'discard';
    const response = await octokit.request('GET /repos/{owner}/{repo}/issues/{issue_number}', { owner, repo, issue_number: receipt.number });
    const issue = response.data as GitHubIssue;
    if (!matchesDeferredIssue(issue, receipt)) return 'discard';
    const durable = await readIssueDispatchMode(db) === 'durable';
    const boundConnectApplication = negotiatedRetry || receipt.reason === 'connect_intake_paused';
    if (!durable && boundConnectApplication) return 'retry';
    if (!hasEligibleIssueLabels(issue, primaryProcessingLabels, durable)) return 'discard';
    const { detected, superseded } = await evaluateIssueLabelEvidence(issue, {
        octokit, owner, repo, durable, eventIntake: true, fresh: true, primaryProcessingLabels, log: logger.withCorrelation(correlationId),
        boundTrigger: boundConnectApplication ? receipt.trigger : undefined,
    });
    if (!detected) return superseded ? 'discard' : 'retry';
    if (detected.triggerAppliedAt === null) return 'discard';
    const at = Date.parse(detected.triggerAppliedAt ?? '');
    if (at > receipt.observedAt) return 'discard';
    if (at !== receipt.observedAt || !detected.recoveredTriggerEventId) return 'retry';
    return admissionTrigger(detected.labels, primaryProcessingLabels, detected.renewedTrigger) === receipt.trigger
        && detected.triggeredById === receipt.senderId ? detected : 'discard';
}
