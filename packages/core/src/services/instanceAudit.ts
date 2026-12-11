import type { Knex } from 'knex';
import type { InstanceRole } from '@propr/shared';

/** The audit table holds at most this many recent entries. */
export const INSTANCE_AUDIT_RETENTION_LIMIT = 10_000;

/**
 * Who acted or was acted upon. For instance members this is the GitHub user
 * (numeric id and username snapshot); for runners it is `runner:<id>` and the
 * runner's name, and for the instance itself `system` / `propr`.
 */
export interface InstanceAuditParty {
    id: string;
    username: string;
}

export interface InstanceAuditWrite {
    actor: InstanceAuditParty;
    target: InstanceAuditParty;
    action: string;
    previousRole?: InstanceRole | null;
    newRole?: InstanceRole | null;
}

/** The actor recorded for changes the instance makes on its own. */
export const INSTANCE_SYSTEM_AUDIT_ACTOR: InstanceAuditParty = { id: 'system', username: 'propr' };

/**
 * Append one entry to the instance audit log (`instance_role_audit`), the
 * trail of member management, runner enrolment and revocation. Write it in
 * the same transaction as the change it records. Older entries beyond
 * {@link INSTANCE_AUDIT_RETENTION_LIMIT} are removed.
 */
export async function writeInstanceAudit(
    trx: Knex | Knex.Transaction,
    { actor, target, action, previousRole = null, newRole = null }: InstanceAuditWrite
): Promise<void> {
    const insertedRows = await trx('instance_role_audit').insert({
        actor_github_user_id: actor.id,
        actor_github_username: actor.username,
        target_github_user_id: target.id,
        target_github_username: target.username,
        action,
        previous_role: previousRole,
        new_role: newRole
    }, ['id']);
    const insertedId = Number((insertedRows[0] as { id?: unknown } | undefined)?.id);
    if (Number.isSafeInteger(insertedId) && insertedId > INSTANCE_AUDIT_RETENTION_LIMIT) {
        await trx('instance_role_audit')
            .where('id', '<=', insertedId - INSTANCE_AUDIT_RETENTION_LIMIT)
            .delete();
    }
}
