import type { Logger } from 'pino';
import type { Knex } from 'knex';
import type { Redis } from 'ioredis';
import { getAuthenticatedOctokit } from '../auth/githubAuth.js';
import type { DeliveryDisposition } from '../intake/routingWebSocketProtocol.js';
import { issueCommandIntentKey, readIssueCommandIntent, type ClaimedIssueCommand } from '../plugins/issueCommandIntent.js';
import { issueDispatchLedger } from '../queue/issueDispatchLedger.js';
import { githubDispatchIdentity, reserveIssueIngress } from '../services/issueDispatchIngress.js';
import { findIssueSubmission } from '../services/taskSubmissionService.js';
import { generateCorrelationId } from '../utils/logger.js';
import type { DetectedIssue } from '../webhook/webhookHandler.js';
import { isAuthorizedIssueTriggerActor } from './issueTriggerAuthorization.js';
import { ManualPlanOccurrenceChanged, prepareDurableManualPlan } from './durableManualPlanStart.js';
import { prepareDurableSubmissionRelabel } from './durableSubmissionRelabel.js';
import { readCurrentIssueLabels, readTriggerApplicationEvidence } from './triggerApplicationEvidence.js';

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

function noWork(reason: string): DeliveryDisposition {
    return { status: 'ignored', reason };
}

function eligibleLabel(labels: string[], trigger: string, allTriggers: string[]): boolean {
    return labels.includes(trigger)
        && !allTriggers.some(label => labels.includes(`${label}-done`) || labels.includes(`${label}-processing`)
            || labels.includes(`${label}-cancelled`));
}

/** The ordinary label path. Mutations of GitHub labels, plans, plugin
 * intents, or submissions belong to an accepted dispatch (never this
 * producer). Paths with their own reservation are not adopted here. */
export async function admitDurableDetectedIssue(
    database: Knex,
    redis: Pick<Redis, 'get'>,
    issue: DetectedIssue,
    { trigger, triggers }: { trigger: string; triggers: string[] },
): Promise<DeliveryDisposition> {
    const ledger = issueDispatchLedger(database);
    const observedGeneration = await ledger.readGeneration(githubDispatchIdentity(issue.id));
    const { repoOwner, repoName, number } = issue;
    const target = { owner: repoOwner, repo: repoName, issueNumber: number };
    const octokit = await getAuthenticatedOctokit();
    const current = await readCurrentIssueLabels(target, octokit);
    if (!current.open || !eligibleLabel(current.labels, trigger, triggers)) return noWork('intent_not_current');

    const data = { repoOwner, repoName, number, triggeringLabel: trigger, correlationId: generateCorrelationId() };
    if (await readIssueCommandIntent(redis, issueCommandIntentKey(repoOwner, repoName, number))) {
        return noWork('explicit_issue_intent_requires_own_reservation');
    }
    const evidence = await readTriggerApplicationEvidence({ ...target, octokit, targetLabels: [trigger], staleMarkers: [] });
    const actor = evidence.actor;
    if (!actor || !isAuthorizedIssueTriggerActor(actor.login)) return noWork('user_not_allowed');
    if (!evidence.activeApplicationId) {
        // A webhook may beat the timeline. Let the relay retry rather than
        // accept a synthetic event ID or record that this trigger was consumed.
        throw new Error('Current GitHub label application has no verified timeline receipt');
    }
    if (issue.source === 'webhook' && issue.triggeredById !== actor.userId) return noWork('intent_not_current');

    const submission = await findIssueSubmission(data, database);
    if (submission && BOT_LOGIN_PATTERN.test(actor.login)) return noWork('explicit_issue_intent_requires_own_reservation');
    const retry = submission ? await prepareDurableSubmissionRelabel(database, submission, {
        timelineEvent: evidence.activeApplicationId, triggers, octokit,
    }) : undefined;
    if (retry === null) return noWork('submission_relabel_not_fresh');

    const plan = !submission && !BOT_LOGIN_PATTERN.test(actor.login)
        ? await prepareDurableManualPlan(database, { repository: `${repoOwner}/${repoName}`.toLowerCase(), issueNumber: number, labels: current.labels }) : undefined;
    if (plan === null) return noWork('plan_occurrence_ambiguous_or_not_ready');
    try {
        const admitted = await reserveIssueIngress(ledger, {
            issueId: issue.id, observedGeneration, ...retry, ...plan,
            source: { kind: 'label', timelineEvent: evidence.activeApplicationId },
            data: { ...data, userId: actor.userId, durableTriggerEventId: evidence.activeApplicationId, durableRouteLabels: current.labels },
        });
        if (admitted.outcome !== 'accepted') return noWork(`dispatch_${admitted.outcome}`);
        return { status: 'accepted', billing: { seatConsumed: !BOT_LOGIN_PATTERN.test(actor.login) } };
    } catch (error) {
        if (error instanceof ManualPlanOccurrenceChanged) return noWork('plan_occurrence_changed');
        throw error;
    }
}

/** The transport may wait behind a restart; the trigger can be withdrawn
 * while it waits. Verify the same exact receipt just before the matrix. */
export async function isDurableIssueTriggerStillCurrent(data: {
    repoOwner: string; repoName: string; number: number; triggeringLabel?: string; durableTriggerEventId?: string;
}): Promise<boolean> {
    const octokit = await getAuthenticatedOctokit();
    const target = { owner: data.repoOwner, repo: data.repoName, issueNumber: data.number };
    const current = await readCurrentIssueLabels(target, octokit);
    if (!current.open) return false;
    if (!data.durableTriggerEventId) return true;
    if (!data.triggeringLabel || !current.labels.includes(data.triggeringLabel)) return false;
    const evidence = await readTriggerApplicationEvidence({
        ...target, octokit, targetLabels: [data.triggeringLabel], staleMarkers: [],
    });
    if (!evidence.activeApplicationId) throw new Error('GitHub has not exposed the current applied trigger receipt');
    return evidence.activeApplicationId === data.durableTriggerEventId;
}
