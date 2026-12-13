import type { Knex } from 'knex';

const TABLE = 'shared_occurrences';

/**
 * Resolved GitHub evidence, not a webhook payload. Supply the canonical web
 * hostname, immutable repository ID and issue/PR number. Both delivery paths
 * must resolve a label application to its timeline event; a label name,
 * delivery ID or current label set cannot distinguish replay from reapply.
 * An edited issue comment needs an immutable edit ID, not just its body or
 * updated_at. If evidence is ambiguous, reconcile before calling this module.
 */
export interface SharedOccurrence {
    host: string;
    repositoryId: string;
    number: number;
    source:
        | { kind: 'label'; timelineEvent: string }
        | { kind: 'issue-comment'; commentId: string; revision: 'original' | { editId: string } };
}

export interface SharedOccurrenceReceipt {
    sequence: number;
    lane: string;
    occurrence: string;
}

function githubId(value: string): string {
    // Decimal strings throughout: do not round-trip GitHub IDs through Number.
    if (typeof value !== 'string' || !/^[1-9][0-9]{0,19}$/.test(value)) {
        throw new Error('Expected a positive decimal GitHub ID');
    }
    return value;
}

function sourceParts(source: SharedOccurrence['source']): string[] {
    switch (source.kind) {
        case 'label': return ['label', githubId(source.timelineEvent)];
        case 'issue-comment': {
            const id = githubId(source.commentId);
            if (source.revision === 'original') return ['issue-comment', id, 'original'];
            const edit = source.revision?.editId;
            if (typeof edit !== 'string' || !/^[A-Za-z0-9_+/=-]{1,256}$/.test(edit)) {
                throw new Error('Missing or invalid GitHub comment edit identity');
            }
            return ['issue-comment', id, 'edit', edit];
        }
        default: throw new Error('Unsupported shared occurrence');
    }
}

function scopeFor({ host, repositoryId }: Pick<SharedOccurrence, 'host' | 'repositoryId'>) {
    if (typeof host !== 'string' || host.length > 254 || !/^[a-zA-Z0-9.-]+$/.test(host)) {
        throw new Error('Invalid GitHub hostname');
    }
    const hostname = host.toLowerCase().replace(/\.$/, '');
    if (hostname.length > 253 || hostname.split('.').some(part => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(part))) {
        throw new Error('Invalid GitHub hostname');
    }
    return ['v1', hostname, githubId(repositoryId)];
}

export function sharedLane(target: Omit<SharedOccurrence, 'source'>): string {
    const { number } = target;
    if (!Number.isSafeInteger(number) || number < 1) throw new Error('Invalid issue or PR number');
    // Issues and PRs share one number namespace, even for issue_comment.
    return JSON.stringify([...scopeFor(target), number]);
}

function keys(input: SharedOccurrence) {
    return {
        lane: sharedLane(input),
        // Keep the lane out of the unique key: a target mismatch must not
        // turn a replay into a second observation in a different lane.
        occurrence: JSON.stringify([...scopeFor(input), ...sourceParts(input.source)]),
    };
}

/** Explicit provisioning for a separate shadow store, not an app DB migration. */
export async function createSharedOccurrenceJournal(db: Knex): Promise<void> {
    await db.schema.createTable(TABLE, table => {
        table.increments('sequence');
        table.text('occurrence').notNullable().unique();
        table.text('lane').notNullable();
        table.index(['lane', 'sequence']);
    });
}

/**
 * Passive, append-only observation on one coordinator SQLite database. Not a
 * lease, dispatch permit, or delivery ACK: no payload or recovery evidence is
 * stored here. Neither outcome grants permission to start work or write.
 */
export async function observeSharedOccurrence(
    db: Knex, input: SharedOccurrence,
): Promise<{ outcome: 'recorded' | 'replay'; receipt: SharedOccurrenceReceipt }> {
    const row = keys(input);
    // Write first. A single insert establishes order and uniqueness across
    // independent connections; gaps from ignored duplicates are harmless.
    const [inserted] = await db<SharedOccurrenceReceipt>(TABLE).insert(row).onConflict('occurrence').ignore().returning('*');
    if (inserted) return { outcome: 'recorded', receipt: inserted };
    const prior = await db<SharedOccurrenceReceipt>(TABLE).where({ occurrence: row.occurrence }).first();
    if (!prior || prior.lane !== row.lane) throw new Error('Inconsistent shared occurrence target');
    return { outcome: 'replay', receipt: prior };
}
