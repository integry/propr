import type { Redis } from 'ioredis';
import { GitHubRateLimitError } from '../auth/githubRateLimit.js';
import { retainDeferredIssueLabel, skipAgentIntake, type AgentIntakeBlocker } from '../intake/agentIntakeReadiness.js';
import { isIssuesLabeledEvent } from './webhookPayloadGuards.js';
import type { IssuesEvent, IssuesLabeledEvent } from '@octokit/webhooks-types';
import { withConnectLabelPreAdmissionRead, type ConnectIssueLabelBinding } from '../daemon/connectIssueLedgerReceipt.js';
import { db } from '../db/connection.js';
import { readIssueDispatchMode } from '../queue/issueDispatchCutover.js';
import { restoreIssueTrigger } from '../services/taskIntent.js';
import { normalizeMonitoredRepositoryName } from '../daemon/configLoader.js';
import { isAuthorizedIssueTriggerActor } from '../daemon/issueTriggerAuthorization.js';
import { hasStaleTriggerLabels, readCurrentIssueLabels, readCurrentTriggerEvidence, type TriggerEvidence } from '../daemon/triggerApplicationEvidence.js';
import { loadPrimaryProcessingLabels } from '../config/configManager.js';
import type { DeliveryDisposition } from '../intake/routingWebSocketProtocol.js';

/**
 * A stale delivery of the original application must not restart cancelled
 * work. Either the timeline shows an authorized application after the latest
 * stale marker, or this delivery's own event postdates that marker (the new
 * labeled event may not be visible in the timeline yet). An application found
 * only across an unscanned timeline gap does not establish that ordering, and
 * neither timeline nor delivery time can be ordered against a currently
 * applied marker whose application the timeline does not show yet.
 */
function isRenewedApplication(evidence: TriggerEvidence, deliveredAt: string | undefined): boolean {
    if (evidence.appliedMarkerUnseen) return false;
    if (evidence.actor && !evidence.staleSinceApplied && !evidence.orderingUnverified) return isAuthorizedIssueTriggerActor(evidence.actor.login);
    const delivered = deliveredAt ? Date.parse(deliveredAt) : NaN;
    const marked = evidence.staleMarkedAt ? Date.parse(evidence.staleMarkedAt) : NaN;
    return delivered > marked;
}

const payloadLabelNames = (payload: IssuesLabeledEvent): string[] =>
    payload.issue.labels?.map(label => typeof label === 'string' ? label : label.name) ?? [];

/** While intake is paused, record a possible renewal for later evidence
 * checks. Never restore labels or accept work from the payload alone. */
export async function shouldRecheckPausedTrigger(payload: IssuesLabeledEvent): Promise<boolean> {
    const triggers = await loadPrimaryProcessingLabels();
    const labels = payloadLabelNames(payload);
    if (!triggers.some(trigger => labels.includes(trigger))) return false;
    if (!triggers.some(trigger => labels.includes(`${trigger}-done`))) return true;
    const name = payload.label?.name;
    return !!name && labels.includes(name) && triggers.includes(name) && await readIssueDispatchMode(db) === 'durable';
}

/** Connect holds a failed delivery for its own ACK. Direct webhook IDs stay reserved
 * even on processing failure, so preserve the observation for a live-state check. */
async function retainRateLimitedTrigger(
    payload: IssuesLabeledEvent, error: GitHubRateLimitError, redis: Pick<Redis, 'zadd'>,
): Promise<DeliveryDisposition | null> {
    const { issue, sender } = payload;
    if (issue.pull_request || issue.state !== 'open' || !isAuthorizedIssueTriggerActor(sender?.login)
        || !Number.isSafeInteger(sender?.id) || !Number.isSafeInteger(issue.id) || !Number.isSafeInteger(issue.number)) return null;
    const trigger = payload.label?.name;
    const observedAt = Date.parse(issue.updated_at);
    if (!trigger || !Number.isFinite(observedAt) || !(await loadPrimaryProcessingLabels()).includes(trigger)
        || !issue.labels?.some(label => (typeof label === 'string' ? label : label.name) === trigger)) return null;
    await retainDeferredIssueLabel(redis, {
        kind: 'issue', repository: normalizeMonitoredRepositoryName(payload.repository.full_name), number: issue.number,
        issueId: issue.id, trigger, senderId: String(sender.id), observedAt, retryAt: error.retryAt, reason: 'github_rate_limited',
    });
    return { status: 'ignored', reason: 'github_rate_limited' };
}

export async function recoverDirectTriggerFailure(payload: IssuesEvent, error: unknown, redis: Pick<Redis, 'zadd'> | null): Promise<DeliveryDisposition> {
    if (redis && error instanceof GitHubRateLimitError && isIssuesLabeledEvent(payload)) {
        const retained = await retainRateLimitedTrigger(payload, error, redis);
        if (retained) return retained;
    }
    throw error;
}

export async function handlePausedIssueTrigger(payload: IssuesEvent, blocker: AgentIntakeBlocker, redis: () => Redis): Promise<DeliveryDisposition> {
    // Record eligible triggers before any handler can restore labels, post
    // a follow-up, or begin a GitHub-side transition.
    if (isIssuesLabeledEvent(payload) && !payload.issue.pull_request
        && payload.issue.state !== 'closed' && isAuthorizedIssueTriggerActor(payload.sender?.login)) {
        if (await shouldRecheckPausedTrigger(payload)) {
            return skipAgentIntake(redis(),
                { repository: payload.repository.full_name, number: payload.issue.number, kind: 'issue' }, blocker);
        }
    }
    return { status: 'ignored', reason: blocker };
}

/** Resolves current issue labels for a label event, restoring stale `-processing`/`-cancelled` labels first for a trigger event. */
export async function resolveIssueTriggerLabels(
    payload: IssuesLabeledEvent,
    owner: string,
    repo: string,
    connectLabelReceipt?: ConnectIssueLabelBinding,
): Promise<{ labels: string[]; triggerReapplied: boolean; renewedTrigger?: string } | DeliveryDisposition> {
    const labels = payloadLabelNames(payload);
    const labelName = payload.label?.name;
    if (payload.issue.pull_request) return { labels, triggerReapplied: false };
    const triggers = await loadPrimaryProcessingLabels();
    if (!labelName || !triggers.includes(labelName)) {
        if (connectLabelReceipt) return { status: 'ignored', reason: 'no_processing_label' };
        // Unrelated label events are not renewed intent, but they can still
        // reach admission. A delayed payload may predate a cancellation, so
        // admission must see the current state and exclusion markers.
        const current = await readCurrentIssueLabels({ owner, repo, issueNumber: payload.issue.number });
        if (!current.open) return { status: 'ignored', reason: 'intent_not_current' };
        return { labels: current.labels, triggerReapplied: false };
    }
    const mode = await readIssueDispatchMode(db);
    if (connectLabelReceipt && mode !== 'durable') return { status: 'blocked', reason: 'issue_label_durable_admission_unavailable' };
    if (mode === 'transition') throw new Error('Issue dispatch is paused for cutover');
    if (mode === 'durable') return durableLabels(payload, owner, repo, connectLabelReceipt);
    const current = await readCurrentTriggerEvidence({ owner, repo, issueNumber: payload.issue.number }, labelName, triggers);
    // The applied trigger is the one this request stands on: admission records
    // it, so removing it later cancels the work even when another configured
    // trigger is also present.
    if (!current.evidence && !hasStaleTriggerLabels(labels, labelName, triggers)) return { labels, triggerReapplied: true, renewedTrigger: labelName };
    if (!isAuthorizedIssueTriggerActor(payload.sender?.login)) return { status: 'ignored', reason: 'user_not_allowed' };
    if (!current.labels.includes(labelName) || current.evidence && !isRenewedApplication(current.evidence, payload.issue.updated_at)) {
        return { status: 'ignored', reason: 'intent_not_current' };
    }
    const restored = await restoreIssueTrigger({ repoOwner: owner, repoName: repo, number: payload.issue.number, kind: 'issue', triggeringLabel: labelName });
    return restored ? { labels: restored, triggerReapplied: true, renewedTrigger: labelName } : { status: 'ignored', reason: 'intent_not_current' };
}

async function durableLabels(payload: IssuesLabeledEvent, owner: string, repo: string, binding?: ConnectIssueLabelBinding): Promise<{ labels: string[]; triggerReapplied: boolean; renewedTrigger?: string } | DeliveryDisposition> {
    // This single GitHub read precedes restoration, labels and reservation.
    const current = await withConnectLabelPreAdmissionRead(binding, () => readCurrentIssueLabels({ owner, repo, issueNumber: payload.issue.number }));
    const trigger = payload.label?.name;
    return trigger && current.open && current.labels.includes(trigger) ? { labels: current.labels, triggerReapplied: true, renewedTrigger: trigger }
        : { status: 'ignored' as const, reason: 'intent_not_current' };
}
