import type { Logger } from 'pino';
import type { Knex } from 'knex';
import type { Redis } from 'ioredis';
import { getAuthenticatedOctokit } from '../auth/githubAuth.js';
import type { DeliveryDisposition } from '../intake/routingWebSocketProtocol.js';
import { issueCommandIntentKey, readIssueCommandIntent, type ClaimedIssueCommand } from '../plugins/issueCommandIntent.js';
import type { IssueJobData } from '../queue/taskQueue.types.js';
import { issueDispatchLedger } from '../queue/issueDispatchLedger.js';
import { githubDispatchIdentity, reserveIssueIngress } from '../services/issueDispatchIngress.js';
import { findIssueSubmission } from '../services/taskSubmissionService.js';
import { generateCorrelationId } from '../utils/logger.js';
import type { DetectedIssue } from '../webhook/webhookHandler.js';
import { connectIssueLabelReceiptRow, readConnectIssueLabelReceipt, withConnectLabelPreAdmissionRead } from './connectIssueLedgerReceipt.js';
import { isAuthorizedIssueTriggerActor } from './issueTriggerAuthorization.js';
import { ManualPlanOccurrenceChanged, prepareDurableManualPlan } from './durableManualPlanStart.js';
import { prepareDurableSubmissionRelabel } from './durableSubmissionRelabel.js';
import { excludeLabelsFor, readCurrentIssueLabels, readTriggerApplicationEvidence, type TriggerEvidence } from './triggerApplicationEvidence.js';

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
export function queuedSeatConsumed(issue: DetectedIssue, command: ClaimedIssueCommand | null, carried: boolean): boolean {
    return carried && command?.intent.seatConsumed !== undefined ? command.intent.seatConsumed : issueSeatConsumed(issue);
}

// Trust the configured GitHub App bot as well as actors on the user whitelist.
export function authorizeTrigger(issue: DetectedIssue, repository: string, log: Logger): boolean {
    if (isAuthorizedIssueTriggerActor(issue.triggeredBy)) return true;
    log.warn(
        { issueNumber: issue.number, repository, triggeredBy: issue.triggeredBy ?? null, source: issue.source },
        issue.triggeredBy
            ? 'Trigger actor not in whitelist, skipping'
            : 'No triggeredBy on issue — skipping (fail closed). Check that all DetectedIssue producers populate triggeredBy.',
    );
    return false;
}

/** The trigger-time body and the boundary after which issue updates go through authorized intake. */
export function issueUpdateJobFields(issue: DetectedIssue, timestamp: number): Pick<IssueJobData, 'approvedIntakeSpecification' | 'pollingOnly' | 'issueBodySnapshot' | 'issueUpdatesSince'> {
    return {
        ...(issue.approvedIntakeSpecification && { approvedIntakeSpecification: issue.approvedIntakeSpecification }),
        ...(issue.source === 'polling' ? { pollingOnly: true } : {}),
        ...(issue.issueBodySnapshot ? { issueBodySnapshot: issue.issueBodySnapshot } : {}),
        issueUpdatesSince: Date.parse(issue.updatedAt) || timestamp,
    };
}

function noWork(reason: string): DeliveryDisposition {
    return { status: 'ignored', reason };
}

function verifiedReceipt(evidence: TriggerEvidence): string {
    // The issue can lead the timeline. Let the relay retry instead of
    // accepting a synthetic ID or assuming an unseen marker is older.
    if (!evidence.activeApplicationId || evidence.appliedMarkerUnseen) {
        throw new Error('Current GitHub label application has no verified timeline receipt');
    }
    return evidence.activeApplicationId;
}

function verifyLabelApplication(issue: DetectedIssue, evidence: TriggerEvidence) {
    const timelineEvent = verifiedReceipt(evidence);
    // The label may have been replaced between the recovery scan and reservation.
    if (issue.recoveredTriggerEventId && (timelineEvent !== issue.recoveredTriggerEventId || evidence.appliedAt !== issue.triggerAppliedAt)) return noWork('intent_not_current');
    const actor = evidence.actor;
    if (!actor || !isAuthorizedIssueTriggerActor(actor.login)) return noWork('user_not_allowed');
    if (evidence.staleSinceApplied) {
        // The timestamp can justify a retry, never admission. The latest
        // visible application may still be the one before this delivery.
        if (issue.source === 'webhook' && evidence.staleMarkedAt && Date.parse(issue.updatedAt) > Date.parse(evidence.staleMarkedAt)) {
            throw new Error('GitHub timeline has not caught up with the trigger webhook');
        }
        return noWork('intent_not_current');
    }
    if (issue.source === 'webhook' && issue.triggeredById !== actor.userId) return noWork('intent_not_current');
    return { actor, timelineEvent };
}

function validatedConnectBinding(issue: DetectedIssue, trigger: string) {
    const binding = issue.connectLabelReceipt;
    if (binding && (binding.issueId !== issue.id || binding.number !== issue.number
        || binding.repository !== `${issue.repoOwner}/${issue.repoName}`.toLowerCase()
        || binding.trigger !== trigger || binding.senderId !== issue.triggeredById
        || (issue.recoveredTriggerEventId && binding.observedAt !== Date.parse(issue.triggerAppliedAt ?? '')))) {
        throw new Error('Connect issue label admission does not match the delivery binding');
    }
    return binding;
}

function verifyConnectApplication(binding: NonNullable<DetectedIssue['connectLabelReceipt']>, evidence: TriggerEvidence) {
    const appliedAt = Date.parse(evidence.appliedAt ?? '');
    if (!Number.isFinite(appliedAt) || appliedAt < binding.observedAt) {
        // The webhook may arrive before the current application is visible on the timeline.
        throw new Error('Current GitHub label application has no matching timestamp');
    }
    if (appliedAt !== binding.observedAt || evidence.actor?.userId !== binding.senderId) return noWork('intent_not_current');
    return undefined;
}

async function verifiedAdmissionTrigger(issue: DetectedIssue, redis: Pick<Redis, 'get'>,
    { trigger, triggers, binding }: { trigger: string; triggers: string[]; binding?: DetectedIssue['connectLabelReceipt'] }) {
    const { repoOwner, repoName, number } = issue;
    const target = { owner: repoOwner, repo: repoName, issueNumber: number };
    const octokit = await getAuthenticatedOctokit();
    const current = await readCurrentIssueLabels(target, octokit, binding?.issueId ?? (issue.requiresDurableIssueDispatch ? issue.id : undefined));
    if (!current.open || !current.labels.includes(trigger)) return noWork('intent_not_current');
    const exclusions = excludeLabelsFor(triggers);
    const markers = current.labels.filter(label => exclusions.includes(label));
    if (markers.length && (!issue.triggerReapplied || (issue.renewedTrigger && issue.renewedTrigger !== trigger))) {
        return noWork('intent_not_current');
    }
    const data = { repoOwner, repoName, number, triggeringLabel: trigger, correlationId: generateCorrelationId() };
    if (await readIssueCommandIntent(redis, issueCommandIntentKey(repoOwner, repoName, number))) {
        return noWork('explicit_issue_intent_requires_own_reservation');
    }
    // A trigger webhook alone does not establish renewal: the same
    // authorized sender's original delivery can arrive after cancellation.
    const evidence = await readTriggerApplicationEvidence({
        ...target, octokit, targetLabels: [trigger], staleMarkers: markers, appliedMarkers: markers,
        checkApplicationTime: !!issue.recoveredTriggerEventId || !!binding,
    });
    const refused = binding && verifyConnectApplication(binding, evidence);
    if (refused) return refused;
    const application = verifyLabelApplication(issue, evidence);
    if ('status' in application) return application;
    return { ...application, octokit, exclusions, markers, current, data };
}

async function preReservationRefusal(
    plan: Awaited<ReturnType<typeof prepareDurableManualPlan>> | undefined,
    checkPause?: () => Promise<DeliveryDisposition | undefined>,
): Promise<DeliveryDisposition | undefined> {
    if (plan === null) return noWork('plan_occurrence_ambiguous_or_not_ready');
    // A worker can become unavailable during timeline/submission lookups.
    return checkPause?.();
}

/** The ordinary label path. Mutations of GitHub labels, plans, plugin
 * intents, or submissions belong to an accepted dispatch (never this
 * producer). Paths with their own reservation are not adopted here. */
export async function admitDurableDetectedIssue(
    database: Knex,
    redis: Pick<Redis, 'get'>,
    issue: DetectedIssue,
    { trigger, triggers, beforeReserve }: {
        trigger: string; triggers: string[]; beforeReserve?: () => Promise<DeliveryDisposition | undefined>;
    },
): Promise<DeliveryDisposition> {
    const binding = validatedConnectBinding(issue, trigger);
    const acknowledged = binding && await readConnectIssueLabelReceipt(binding, database);
    if (acknowledged) return acknowledged;
    const ledger = issueDispatchLedger(database);
    const observedGeneration = await ledger.readGeneration(githubDispatchIdentity(issue.id));
    const verified = await withConnectLabelPreAdmissionRead(binding, () => verifiedAdmissionTrigger(issue, redis, { trigger, triggers, binding }));
    if ('status' in verified) return verified;
    const { actor, timelineEvent, octokit, exclusions, markers, current, data } = verified;
    const seatConsumed = !BOT_LOGIN_PATTERN.test(actor.login);
    const { repoOwner, repoName, number } = issue;

    const submission = await findIssueSubmission(data, database);
    if (submission && BOT_LOGIN_PATTERN.test(actor.login)) return noWork('explicit_issue_intent_requires_own_reservation');
    const retry = submission ? await withConnectLabelPreAdmissionRead(binding, () =>
        prepareDurableSubmissionRelabel(database, submission, { issueId: issue.id, timelineEvent, triggers, octokit })
    ) : undefined;
    if (retry === null) return noWork('submission_relabel_not_fresh');

    const plan = !submission && !BOT_LOGIN_PATTERN.test(actor.login)
        ? await prepareDurableManualPlan(database, { repository: `${repoOwner}/${repoName}`.toLowerCase(), issueNumber: number, labels: current.labels }) : undefined;
    const refusal = await preReservationRefusal(plan, beforeReserve);
    if (refusal) return refusal;
    try {
        const admitted = await reserveIssueIngress(ledger, {
            issueId: issue.id, observedGeneration, ...retry, ...plan,
            source: { kind: 'label', timelineEvent },
            connectLabelReceipt: binding && connectIssueLabelReceiptRow(binding, seatConsumed),
            data: {
                ...data, ...issueUpdateJobFields(issue, Date.now()), userId: actor.userId, durableTriggerEventId: timelineEvent,
                ...(!submission && !plan?.occurrence && { intakePlanning: { issue: { ...issue, triggeredBy: actor.login, triggeredById: actor.userId, renewedTrigger: trigger }, triggers } }),
                durableTriggerExclusions: exclusions,
                durableRouteLabels: current.labels.filter(label => !markers.includes(label)),
                ...(markers.length ? { durableLabels: { add: [], remove: markers } } : {}),
            },
        });
        if (admitted.outcome === 'replay' && binding) {
            // Another receiver may have committed between our first read and reserve.
            // A polling or different-delivery claim of the same timeline event does not bill here.
            const receipt = await readConnectIssueLabelReceipt(binding, database);
            if (receipt) return receipt;
        }
        if (admitted.outcome !== 'accepted') return noWork(`dispatch_${admitted.outcome}`);
        return { status: 'accepted', billing: { seatConsumed } };
    } catch (error) {
        if (error instanceof ManualPlanOccurrenceChanged) return noWork('plan_occurrence_changed');
        throw error;
    }
}

type DurableTrigger = Pick<IssueJobData,
    'repoOwner' | 'repoName' | 'number' | 'triggeringLabel' | 'durableTriggerEventId' | 'durableTriggerExclusions' | 'durableLabels'
>;

export async function isDurableIssueTriggerStillCurrent(data: DurableTrigger): Promise<boolean> {
    return await readDurableIssueTriggerWithdrawal(data) === null;
}

/** Verify the receipt immediately before the matrix. A stale label is not a
 * closure: only a live read of the exact reserved GitHub issue can close its plan. */
export async function readDurableIssueTriggerWithdrawal(data: DurableTrigger, issue?: string): Promise<'cancelled_issue_closed' | 'intent_not_current' | null> {
    const octokit = await getAuthenticatedOctokit();
    const target = { owner: data.repoOwner, repo: data.repoName, issueNumber: data.number };
    const current = await readCurrentIssueLabels(target, octokit);
    if (!current.open) return current.closedIssueId && githubDispatchIdentity(current.closedIssueId) === issue
        ? 'cancelled_issue_closed' : 'intent_not_current';
    if (!data.durableTriggerEventId) return null;
    if (!data.triggeringLabel || !current.labels.includes(data.triggeringLabel)) return 'intent_not_current';
    const remove = data.durableLabels?.remove ?? [];
    // A status added after admission, including a replacement of one we
    // planned to remove, must not be cleared or bypassed by a delayed parent.
    if (data.durableTriggerExclusions?.some(label => current.labels.includes(label) && !remove.includes(label))) return 'intent_not_current';
    const evidence = await readTriggerApplicationEvidence({
        ...target, octokit, targetLabels: [data.triggeringLabel], staleMarkers: remove, appliedMarkers: current.labels,
    });
    return verifiedReceipt(evidence) === data.durableTriggerEventId && !evidence.staleSinceApplied ? null : 'intent_not_current';
}
