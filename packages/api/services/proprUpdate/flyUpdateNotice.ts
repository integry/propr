import type { Knex } from 'knex';
import type { FlyUpdateNotifier } from './reconcileAtBoot.js';

/**
 * One Inbox notification (a system failure) per Fly update outcome nobody
 * watched, to every durable administrator (#4118): an update the rollback
 * guard rolled back by itself, or a rollback it could not finish.
 */
export function notifyAdministratorsOfFlyUpdate(database: Knex): FlyUpdateNotifier {
  return async ({ key, title, body }) => {
    const rows = await database('instance_members').distinct('github_user_id').where({ role: 'admin' }) as { github_user_id?: unknown }[];
    const recipients = rows.flatMap(row => (typeof row.github_user_id === 'string' ? [{ userId: row.github_user_id, pushEnabled: true }] : []));
    if (!recipients.length) return;
    const { createNotificationEvent } = await import('@propr/core');
    await createNotificationEvent({
      deduplicationKey: key,
      kind: 'system_failure', severity: 'error',
      target: { type: 'system_failure', component: 'updates.fly', correlationId: key },
      title,
      body: body.slice(0, 1500),
      actions: ['dismiss'], metadata: { source: 'fly-update' },
    }, recipients);
  };
}
