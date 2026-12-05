import { db } from '../../db/connection.js';
import { formatUsd } from '../../budget/runCostCap.js';
import { planLabel, repositoryNotificationsEnabled } from './epicQueueBlockedNotify.js';
import type { PlanSpendPause } from './planSpendCeiling.js';

/** Deduplicates the card per pause: a repeated delivery of the same pause adds nothing. */
export function planSpendCeilingNotificationKey(pause: Pick<PlanSpendPause, 'draftId' | 'pausedAt'>): string {
  return `plan-spend-ceiling:${pause.draftId}:${pause.pausedAt}`;
}

/**
 * One Inbox notification of kind `plan` for the plan's owner: the plan was paused because
 * its spend reached its ceiling. It names both amounts and targets the plan (its link opens
 * the plan in Planner Studio). Skipped when the repository has notifications turned off.
 */
export async function notifyPlanSpendCeilingPause(pause: PlanSpendPause, { database = db } = {}): Promise<void> {
  const { draft } = pause;
  if (!draft.repository || typeof draft.user_id !== 'string' || !draft.user_id) return;
  if (!await repositoryNotificationsEnabled(draft.repository)) return;
  const { NotificationService } = await import('../notificationService.js');
  await new NotificationService({ database }).createNotificationEvent({
    deduplicationKey: planSpendCeilingNotificationKey(pause),
    kind: 'plan',
    severity: 'warning',
    target: { type: 'plan', repository: draft.repository, draftId: pause.draftId },
    title: 'Plan paused: spend ceiling reached',
    body: `${planLabel(draft, 'Your plan')} has spent ${formatUsd(pause.spentUsd)} of its ${formatUsd(pause.ceilingUsd)} spend ceiling, `
      + 'so no new issue starts. Running tasks and open pull requests continue. Raise or clear the ceiling, then resume the plan.',
    actions: ['dismiss'],
    metadata: { event: 'plan.paused', reason: 'spend_ceiling', spentUsd: pause.spentUsd, ceilingUsd: pause.ceilingUsd },
    occurredAt: new Date(Math.min(Date.parse(pause.pausedAt), Date.now())),
  }, [{ userId: draft.user_id, pushEnabled: true }]);
}
