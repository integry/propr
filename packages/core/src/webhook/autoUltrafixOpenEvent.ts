import type { PullRequestEvent } from '@octokit/webhooks-types';
import type { Redis } from 'ioredis';
import { isAuthorizedIssueTriggerActor } from '../daemon/issueTriggerAuthorization.js';
import { isEpicBranch } from '../services/epicPRService.js';
import { handleEpicPullRequestEvent } from './epicPullRequestEvent.js';
import { autoUltrafixOpenIdentity, type AutoUltrafixOpenReceipt } from './autoUltrafixOpenIdentity.js';
import type logger from '../utils/logger.js';

export function isAutoUltrafixActorAuthorized(actor: string): boolean {
    return isAuthorizedIssueTriggerActor(actor)
        && !(process.env.GITHUB_USER_BLACKLIST ?? '').split(',').some(login => login.trim().toLowerCase() === actor.toLowerCase());
}

const isTriggerAction = (action: string): action is 'opened' | 'ready_for_review' | 'labeled' =>
    action === 'opened' || action === 'ready_for_review' || action === 'labeled';

async function hasManagedTrigger(action: string, label: string | undefined, labels: Array<{ name: string }>): Promise<boolean> {
    const { hasValidTriggerLabel } = await import('../config/configManager.js');
    if (action === 'labeled' && (!label || !await hasValidTriggerLabel([label], { fresh: true }))) return false;
    return hasValidTriggerLabel(labels, { fresh: true });
}

async function eventReceipt(payload: PullRequestEvent, deliveryId: string | undefined): Promise<AutoUltrafixOpenReceipt | undefined> {
    const { action, sender, pull_request: pull, repository } = payload;
    if (!isTriggerAction(action)) return;
    if (!deliveryId || deliveryId.length > 200 || !sender?.login || !isAutoUltrafixActorAuthorized(sender.login)) return;
    if (!pull || pull.draft || !pull.head?.ref || isEpicBranch(pull.head.ref)) return;
    const identity = autoUltrafixOpenIdentity(pull);
    if (!identity || repository.id !== identity.repositoryId || repository.full_name !== identity.repository) return;
    const triggerLabel = action === 'labeled' && 'label' in payload ? payload.label?.name : undefined;
    if (!await hasManagedTrigger(action, triggerLabel, pull.labels)) return;
    return { ...identity, source: 'webhook', action, actor: sender.login, deliveryId, ...(triggerLabel && { triggerLabel }) };
}

async function handleAutomaticUltrafixOpenEvent(payload: PullRequestEvent, context: {
    deliveryId?: string; correlationId: string; correlatedLogger: ReturnType<typeof logger.withCorrelation>; redis: () => Redis;
}): Promise<void> {
    try {
        const receipt = await eventReceipt(payload, context.deliveryId);
        if (!receipt) return;
        const { autoStartUltrafixFromWebhook } = await import('./commentEventHandler.js');
        const [owner, repo] = receipt.repository.split('/');
        await autoStartUltrafixFromWebhook({ owner, repo, pullRequestNumber: receipt.pr, receipt,
            correlationId: context.correlationId, correlatedLogger: context.correlatedLogger }, context.redis);
    } catch (error) {
        context.correlatedLogger.warn({ err: error, repository: payload.repository?.full_name }, 'Automatic Ultrafix start failed');
    }
}

/** Keep the existing epic handling independent of an automatic-open refusal/failure. */
export async function handleEpicAndAutoUltrafixOpenEvent(payload: PullRequestEvent, context: Parameters<typeof handleAutomaticUltrafixOpenEvent>[1]): Promise<void> {
    await handleAutomaticUltrafixOpenEvent(payload, context);
    await handleEpicPullRequestEvent(payload, context.correlationId, context.correlatedLogger);
}
