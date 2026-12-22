import { getAuthenticatedOctokit } from '../auth/githubAuth.js';
import { GitHubRateLimitError } from '../auth/githubRateLimit.js';
import { loadPrimaryProcessingLabels } from '../config/configManager.js';
import { ConnectIssueLabelPreAdmissionCooldown, readConnectIssueLabelReceipt, supportsConnectIssueLabelReceipt, type ConnectIssueLabelBinding } from '../daemon/connectIssueLedgerReceipt.js';
import { isMonitoredRepository } from '../daemon/configLoader.js';
import { fetchDeferredIssueApplication } from '../daemon/issueDetection.js';
import { isAuthorizedIssueTriggerActor } from '../daemon/issueTriggerAuthorization.js';
import { admitVerifiedConnectIssue, retainConnectIssueIfPaused, type DetectedIssue } from '../webhook/webhookHandler.js';
import type { DeferredIssueLabel } from './agentIntakeReadiness.js';
import type { DeliveryDisposition, RoutingDelivery } from './routingWebSocketProtocol.js';

/** The hub alone persists and schedules the retry. Only a fresh live offer (attempt 0)
 * may pass through to ordinary webhook dispatch; a retry's body is an identity witness. */
export type IssueLabelOfferResult = { live: true; binding?: ConnectIssueLabelBinding } | { retryAtMs: number } | { disposition: DeliveryDisposition };
interface Offer {
    attempt: number; installationId: string; delivery: RoutingDelivery; payload: unknown; correlationId: string;
}
export type IssueLabelOfferHandler = (offer: Offer) => Promise<IssueLabelOfferResult>;

const record = (value: unknown): Record<string, unknown> | undefined =>
    value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
const id = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v > 0;
const ignored = (reason: string): IssueLabelOfferResult => ({ disposition: { status: 'ignored', reason } });
const blocked = (reason: string): IssueLabelOfferResult => ({ disposition: { status: 'blocked', reason } });

export function parseIssueLabelAttempt(value: unknown): number | undefined {
    const offer = record(value);
    return offer?.version === 1 && typeof offer.attempt === 'number' && Number.isInteger(offer.attempt)
        && offer.attempt >= 0 && offer.attempt <= 3 ? offer.attempt : undefined;
}

function scopedRepository(body: Record<string, unknown>, { delivery, installationId }: Offer) {
    const repo = record(body.repository), installed = record(body.installation)?.id;
    const repository = typeof repo?.full_name === 'string' ? repo.full_name.toLowerCase() : '';
    if (!id(installed) || String(installed) !== installationId || String(delivery.installationId) !== installationId
        || !id(repo?.id) || !/^[a-z0-9_.-]+\/[a-z0-9_.-]+$/.test(repository) || typeof delivery.repositoryName !== 'string'
        || delivery.repositoryName.toLowerCase() !== repository || typeof delivery.deliveryId !== 'string'
        || !delivery.deliveryId || delivery.deliveryId.length > 200) return;
    return { repository, repositoryId: repo.id, installationId, deliveryId: delivery.deliveryId };
}

function labeledIssue(body: Record<string, unknown>) {
    const issue = record(body.issue), trigger = record(body.label)?.name;
    if (!id(issue?.id) || !id(issue.number) || issue.pull_request || issue.state !== 'open' || typeof trigger !== 'string' || !trigger
        || !Array.isArray(issue.labels) || !issue.labels.some(label => (typeof label === 'string' ? label : record(label)?.name) === trigger)) return;
    const observedAt = typeof issue.updated_at === 'string' ? Date.parse(issue.updated_at) : NaN;
    if (Number.isFinite(observedAt)) return { issueId: issue.id, number: issue.number, trigger, observedAt };
}

/** Never turn a malformed or wrongly scoped envelope into permission to process its body. */
function observation(offer: Offer) {
    const body = record(offer.payload);
    if (body?.action !== 'labeled') return;
    const repo = scopedRepository(body, offer), issue = labeledIssue(body), sender = record(body.sender);
    if (!repo || !issue || !id(sender?.id) || typeof sender.login !== 'string') return;
    const binding: ConnectIssueLabelBinding = { ...repo, ...issue, senderId: String(sender.id) };
    const receipt: DeferredIssueLabel = {
        kind: 'issue', repository: repo.repository, ...issue, senderId: binding.senderId, retryAt: 0, reason: 'github_rate_limited',
    };
    return { receipt, binding, actor: sender.login };
}

interface Dependencies {
    prior: typeof readConnectIssueLabelReceipt;
    supported: typeof supportsConnectIssueLabelReceipt;
    monitored: typeof isMonitoredRepository;
    authorized: typeof isAuthorizedIssueTriggerActor;
    triggers: typeof loadPrimaryProcessingLabels;
    client: typeof getAuthenticatedOctokit;
    readIssue: typeof fetchDeferredIssueApplication;
    admit: (issue: DetectedIssue, correlationId: string) => Promise<DeliveryDisposition>;
    retainIfPaused?: typeof retainConnectIssueIfPaused;
    now: () => number;
}

const defaults: Dependencies = {
    prior: readConnectIssueLabelReceipt, supported: supportsConnectIssueLabelReceipt, monitored: isMonitoredRepository, authorized: isAuthorizedIssueTriggerActor, triggers: loadPrimaryProcessingLabels,
    client: getAuthenticatedOctokit, readIssue: fetchDeferredIssueApplication, admit: admitVerifiedConnectIssue, retainIfPaused: retainConnectIssueIfPaused, now: Date.now,
};

/** No generic dispatcher failure is retryable: only the specifically marked pre-reservation
 * read for this binding can propose another attempt. Recheck the committed receipt in case
 * a concurrent delivery won between the earlier lookup and this failed read. */
export async function finishConnectLabelAdmission(
    binding: ConnectIssueLabelBinding, attempt: number, run: () => Promise<DeliveryDisposition>,
    { prior = readConnectIssueLabelReceipt, now = Date.now } = {},
): Promise<{ disposition: DeliveryDisposition } | { retryAtMs: number }> {
    try {
        const disposition = await run();
        return { disposition: disposition.status === 'accepted' ? disposition : await prior(binding) ?? disposition };
    } catch (error) {
        if (!(error instanceof ConnectIssueLabelPreAdmissionCooldown) || error.binding !== binding
            || !Number.isSafeInteger(error.retryAt) || error.retryAt <= now()) throw error;
        const committed = await prior(binding);
        if (committed) return { disposition: committed };
        return attempt < 3 ? { retryAtMs: error.retryAt }
            : { disposition: { status: 'blocked', reason: 'issue_label_deferral_exhausted' } };
    }
}

export function createIssueLabelOfferHandler(deps = defaults): IssueLabelOfferHandler {
    return async offer => {
        const original = observation(offer);
        if (!original) return ignored('invalid_issue_label_identity');
        const { receipt, binding, actor } = original;
        // A lost ACK can outlive the label or the socket. Only the exact receipt
        // committed with this delivery's reservation may repeat its billing.
        const prior = await deps.prior(binding);
        if (prior) return { disposition: prior };
        if (!await deps.supported()) return blocked('issue_label_durable_admission_unavailable');
        if (!deps.monitored(receipt.repository)) return ignored('repository_not_monitored');
        // A live non-trigger label may still update other ProPR workflows.
        if (!(await deps.triggers()).includes(receipt.trigger)) return offer.attempt === 0 ? { live: true } : ignored('no_processing_label');
        if (!deps.authorized(actor)) return ignored('user_not_allowed');

        if (offer.attempt === 0) {
            const retained = await deps.retainIfPaused?.(binding);
            if (retained) return { disposition: await deps.prior(binding) ?? retained };
        }
        return verifyOffer(offer, deps, original);
    };
}

async function verifyOffer(
    offer: Offer, deps: Dependencies, { receipt, binding }: NonNullable<ReturnType<typeof observation>>,
): Promise<IssueLabelOfferResult> {
    let issue: Awaited<ReturnType<typeof fetchDeferredIssueApplication>>;
    try {
        // First read is scoped to the configured installation and repo, before
        // any journal, label mutation or admission. A renamed/recreated repo
        // cannot inherit the observation, even if it now has the same name.
        const octokit = await deps.client();
        const [owner, repo] = receipt.repository.split('/');
        const { data } = await octokit.request('GET /repos/{owner}/{repo}', { owner, repo });
        if (data.id !== binding.repositoryId || data.full_name.toLowerCase() !== receipt.repository) return ignored('issue_label_repository_changed');
        if (offer.attempt === 0) return { live: true, binding };
        issue = await deps.readIssue(octokit, receipt.repository, receipt, { correlationId: offer.correlationId, negotiatedRetry: true });
    } catch (error) {
        if (error instanceof GitHubRateLimitError && error.installationId === offer.installationId
            && Number.isSafeInteger(error.retryAt) && error.retryAt > deps.now()) {
            const committed = await deps.prior(binding);
            if (committed) return { disposition: committed };
            return offer.attempt < 3 ? { retryAtMs: error.retryAt } : blocked('issue_label_deferral_exhausted');
        }
        const status = Number(record(error)?.status);
        if ([404, 410].includes(status)) return ignored('issue_label_unavailable');
        if (error instanceof GitHubRateLimitError || [401, 403].includes(status)) return blocked('issue_label_evidence_unavailable');
        // Unknown/temporary read failures keep ordinary no-ACK semantics;
        // never log the provider's raw error or acquire a cooldown obligation.
        throw new Error('Connect issue label evidence read failed');
    }
    if (issue === 'discard') return ignored('intent_not_current');
    if (issue === 'retry' || !issue.recoveredTriggerEventId) return blocked('issue_label_evidence_unavailable');
    // Downstream failures may follow a reservation. They are never converted
    // into a new cooldown request. Preserve the authoritative admission ACK.
    return finishConnectLabelAdmission(binding, offer.attempt,
        () => deps.admit({ ...issue, connectLabelReceipt: binding }, offer.correlationId), deps);
}
