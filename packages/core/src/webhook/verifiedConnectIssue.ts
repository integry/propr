import type { Redis } from 'ioredis';
import { retainPausedConnectIssueLabel } from '../intake/agentIntakeReadiness.js';
import { normalizeDisposition, type DeliveryDisposition } from '../intake/routingWebSocketProtocol.js';
import type { DetectedIssue, IssueProcessor, RepositoryFilter, WebhookHandlerOptions } from './webhookHandler.js';

import type { ConnectIssueLabelBinding } from '../daemon/connectIssueLedgerReceipt.js';

export type WebhookDelivery = string | { directDeliveryId: string } | { connectDelivery: ConnectIssueLabelBinding };
export function webhookDeliveryContext(delivery?: WebhookDelivery) {
    if (typeof delivery === 'object' && 'directDeliveryId' in delivery) return { direct: true, deliveryId: delivery.directDeliveryId };
    if (typeof delivery === 'object') return { direct: false, deliveryId: delivery.connectDelivery.deliveryId, connectLabelReceipt: delivery.connectDelivery };
    return { direct: false, deliveryId: delivery };
}

interface Handler {
    repositoryFilter: RepositoryFilter | null;
    readIntakeBlocker: WebhookHandlerOptions['readIntakeBlocker'];
    processDetectedIssue: IssueProcessor | null;
}

/** Recheck handler policy after remote reads; the registered processor verifies
 * cancellation, timeline identity and durable admission before reporting billing. */
export async function admitVerifiedIssue(issue: DetectedIssue, correlationId: string, handler: Handler): Promise<DeliveryDisposition> {
    if (!issue.recoveredTriggerEventId || !handler.repositoryFilter || !await handler.repositoryFilter(`${issue.repoOwner}/${issue.repoName}`)) {
        return { status: 'ignored', reason: 'repository_not_monitored' };
    }
    const blocker = await handler.readIntakeBlocker?.();
    if (blocker) return { status: 'blocked', reason: blocker };
    if (!handler.processDetectedIssue) throw new Error('Issue processor not initialized');
    return normalizeDisposition(await handler.processDetectedIssue(issue, correlationId));
}

/** Only called for an authenticated live offer. Preserve a pause even if
 * GitHub cannot be read yet. The receipt alone never authorizes admission. */
export async function retainPausedConnectObservation(
    binding: ConnectIssueLabelBinding,
    { repositoryFilter, readIntakeBlocker, redis }: Pick<Handler, 'repositoryFilter' | 'readIntakeBlocker'> & { redis: () => Redis },
): Promise<DeliveryDisposition | undefined> {
    const blocker = await readIntakeBlocker?.();
    if (!blocker) return;
    if (repositoryFilter && !await repositoryFilter(binding.repository)) return { status: 'ignored', reason: 'repository_not_monitored' };
    return retainPausedConnectIssueLabel(redis(), binding, blocker);
}
