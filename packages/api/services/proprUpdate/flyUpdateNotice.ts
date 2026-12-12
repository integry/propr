import type { Knex } from 'knex';
import { parseBootstrapAdminUsernames } from '@propr/shared';
import type { FlyUpdateNotifier } from './reconcileAtBoot.js';

/**
 * One Inbox notification (a system failure) per Fly update outcome nobody
 * watched, to every administrator (#4118): an update the rollback guard
 * rolled back by itself, or a rollback it could not finish.
 *
 * Administrators are resolved as the rest of the app does: durable
 * `instance_members` admins, and the bootstrap administrators of
 * `PROPR_ADMIN_USERS` (which a Fly launch's setup writes, with no
 * `instance_members` row), by their GitHub id. When nobody resolves, the
 * notifier says so (false) and the record stays pending for the next boot.
 */
export function notifyAdministratorsOfFlyUpdate(database: Knex, options: {
  env?: NodeJS.ProcessEnv;
  /** GitHub id of a login; the cached profile, else GitHub. */
  resolveLogin?: (login: string) => Promise<{ id: string; login: string } | null>;
  log?: (message: string) => void;
  /** `createNotificationEvent` from @propr/core when not given. */
  send?: (event: Record<string, unknown>, recipients: { userId: string; pushEnabled: boolean }[]) => Promise<unknown>;
} = {}): FlyUpdateNotifier {
  const log = options.log ?? (message => console.warn(`[update] ${message}`));
  return async ({ key, title, body }) => {
    const userIds = new Set<string>();
    const rows = await database('instance_members').distinct('github_user_id').where({ role: 'admin' }) as { github_user_id?: unknown }[];
    for (const row of rows) if (typeof row.github_user_id === 'string' && row.github_user_id) userIds.add(row.github_user_id);
    const bootstrap = parseBootstrapAdminUsernames((options.env ?? process.env).PROPR_ADMIN_USERS);
    if (bootstrap.length) {
      const resolveLogin = options.resolveLogin ?? (async (login: string) => (await import('@propr/core')).resolveGitHubUserProfileByLogin(login));
      await Promise.all(bootstrap.map(async login => {
        const profile = await resolveLogin(login).catch(() => null);
        if (profile?.id && profile.login.toLowerCase() === login.toLowerCase()) userIds.add(profile.id);
        else log(`Could not resolve the administrator ${login} from PROPR_ADMIN_USERS to a GitHub account for the update notification.`);
      }));
    }
    if (!userIds.size) {
      log(`No administrator could be resolved to tell about the last Fly update ("${title}"); it is kept to notify at the next start.`);
      return false;
    }
    const send = options.send ?? (async (event, recipients) => {
      const { createNotificationEvent } = await import('@propr/core');
      return createNotificationEvent(event as unknown as Parameters<typeof createNotificationEvent>[0], recipients);
    });
    await send({
      deduplicationKey: key,
      kind: 'system_failure', severity: 'error',
      target: { type: 'system_failure', component: 'updates.fly', correlationId: key },
      title,
      body: body.slice(0, 1500),
      actions: ['dismiss'], metadata: { source: 'fly-update' },
    }, Array.from(userIds, userId => ({ userId, pushEnabled: true })));
    return true;
  };
}
