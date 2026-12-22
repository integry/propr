import * as githubAuth from '../auth/githubAuth.js';
import { createHash } from 'node:crypto';
import { supportsConnectIssueLabelReceipt, type ConnectIssueLabelBinding } from '../daemon/connectIssueLedgerReceipt.js';
import { processWebhookEvent } from '../webhook/webhookHandler.js';
import { ISSUE_LABEL_DEFERRAL_CAPABILITY } from './routingDeliveryInterest.js';
import { createIssueLabelOfferHandler, finishConnectLabelAdmission, parseIssueLabelAttempt } from './routingIssueLabelDeferral.js';
import { normalizeDisposition, type DeliveryDisposition, type RoutingDelivery, type RoutingFrame, type RoutingWebSocketIntakeServiceOptions } from './routingWebSocketProtocol.js';

type LiveDispatch = (payload: unknown, correlationId: string, deliveryId: string | undefined, binding?: ConnectIssueLabelBinding) => Promise<DeliveryDisposition>;
export type IssueLabelSettings = NonNullable<ReturnType<typeof issueLabelSettings>>;
export function issueLabelSettings(options: RoutingWebSocketIntakeServiceOptions) {
    const installationId = String(options.installationId ?? process.env.GH_INSTALLATION_ID ?? '');
    // An own-App installation and the Connect relay App can monitor the same
    // repository under different installation IDs. Do not opt it into this protocol.
    if ((options.issueLabelAuthMode ?? githubAuth.githubInstallationAuthMode) !== 'relay') return;
    if (!/^[1-9]\d*$/.test(installationId) || !Number.isSafeInteger(Number(installationId))) return;
    if (options.dispatch && !options.issueLabelOfferHandler) return;
    const dispatchLive: LiveDispatch = async (payload, correlation, deliveryId, binding) => normalizeDisposition(options.dispatch
        ? await options.dispatch(payload, 'issues', correlation, deliveryId)
        : await processWebhookEvent(payload, 'issues', correlation, binding ? { connectDelivery: binding } : deliveryId));
    return {
        installationId, dispatchLive, handler: options.issueLabelOfferHandler ?? createIssueLabelOfferHandler(),
        supported: options.issueLabelDeferralSupported ?? supportsConnectIssueLabelReceipt,
    };
}

export function classifyIssueLabelOffer(
    frame: RoutingFrame, delivery: RoutingDelivery, eventType: string, advertised: boolean,
): 'invalid' | undefined | { attempt: number; key: string } {
    if (frame.issueLabelDeferral === undefined) return;
    const attempt = parseIssueLabelAttempt(frame.issueLabelDeferral);
    if (!advertised || attempt === undefined || eventType !== 'issues' || delivery.payload?.mode !== 'inline'
        || typeof delivery.payload.rawPayload !== 'string') return 'invalid';
    // Scope the in-memory ACK too: neither a new tenant nor a different body
    // may reuse an earlier delivery's billing. No raw payload is retained.
    const digest = createHash('sha256').update(delivery.payload.rawPayload).digest('hex');
    return { attempt, key: JSON.stringify([ISSUE_LABEL_DEFERRAL_CAPABILITY, delivery.deliveryId, delivery.installationId, delivery.repositoryName, digest]) };
}

export async function resolveIssueLabelOffer(
    settings: IssueLabelSettings, attempt: number, inputs: { delivery: RoutingDelivery; correlationId: string; payload: unknown },
): Promise<{ disposition: DeliveryDisposition } | { retryAtMs: number }> {
    const result = await settings.handler({ attempt, installationId: settings.installationId, ...inputs });
    if (!('live' in result)) return result;
    if (attempt !== 0) return { disposition: { status: 'ignored', reason: 'invalid_issue_label_offer' } };
    const run = () => settings.dispatchLive(inputs.payload, inputs.correlationId, inputs.delivery.deliveryId, result.binding);
    return result.binding ? finishConnectLabelAdmission(result.binding, attempt, run) : { disposition: await run() };
}
