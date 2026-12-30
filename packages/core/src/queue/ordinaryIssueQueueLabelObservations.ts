import { createHash } from 'node:crypto';
import type { Knex } from 'knex';
import { resolveOrdinaryIssueQueueSettings } from '@propr/shared';
import { readIssueDispatchMode } from './issueDispatchCutover.js';
import { ordinaryWaitingIssueIds, readOrdinaryQueueRepositories } from './ordinaryIssueQueueLedger.js';

const TABLE = 'ordinary_issue_queue_label_observations';

export type OrdinaryObservedIssue = { id?: unknown; labels?: unknown; state?: unknown; pull_request?: unknown };
type LabelObservation = { issue: string; fingerprint: string | null };
type StoredObservation = { fingerprint: string | null; delivery?: string };
type ObservationSource = { workerRevision: number } | { webhookDelivery?: string } | { poll: true };

function fingerprint(issue: OrdinaryObservedIssue): string | null {
    if (!Array.isArray(issue.labels) || (issue.state !== 'open' && issue.state !== 'closed')) return null;
    const names: string[] = [];
    for (const label of issue.labels) {
        const name: unknown = typeof label === 'string' ? label : label && typeof label === 'object' && 'name' in label ? (label as { name: unknown }).name : null;
        if (typeof name !== 'string') return null;
        names.push(name.toLowerCase());
    }
    return createHash('sha256').update(JSON.stringify([issue.state, [...new Set(names)].sort()])).digest('hex');
}

function observation(issue: OrdinaryObservedIssue): LabelObservation | null {
    const id = issue.id;
    if (issue.pull_request || typeof id !== 'number' || !Number.isSafeInteger(id) || id <= 0) return null;
    return { issue: `github/issue/${id}`, fingerprint: fingerprint(issue) };
}

async function priorityEnabled(database: Knex, repository: string): Promise<boolean> {
    return resolveOrdinaryIssueQueueSettings(await readOrdinaryQueueRepositories(database), repository).priorityLabels.length > 0;
}

function mergeObservation(prior: StoredObservation | undefined, item: LabelObservation, source: ObservationSource): { value: StoredObservation; invalidates: boolean } {
    // Live worker reads establish a baseline before they can claim. Returning
    // to an old poll value is therefore still detectable.
    if ('workerRevision' in source) return { value: { ...prior, fingerprint: item.fingerprint }, invalidates: Boolean(prior && prior.fingerprint !== item.fingerprint) };
    if ('poll' in source) return { value: { ...prior, fingerprint: item.fingerprint }, invalidates: !prior || prior.fingerprint !== item.fingerprint || item.fingerprint === null };
    // A distinct label event is evidence of a change, even if a label sequence
    // returns to the preceding observed value.
    const delivery = source.webhookDelivery;
    return { value: { fingerprint: item.fingerprint, ...(delivery ? { delivery } : {}) },
        invalidates: !delivery || prior?.delivery !== delivery || prior.fingerprint !== item.fingerprint };
}

/** Existing authenticated issue observations, not additional GitHub reads.
 * Changed fingerprints and distinct webhook deliveries invalidate every old
 * wave. Worker initial baselines and unchanged polling snapshots do not. Out-of-order events
 * can only cause extra live rechecks, never provide admission authority. */
export async function recordOrdinaryQueueLabelObservations(database: Knex, repository: string, issues: readonly OrdinaryObservedIssue[], source: ObservationSource = { poll: true }): Promise<void> {
    const repo = repository.toLowerCase();
    const observed = issues.map(observation).filter((value): value is LabelObservation => value !== null);
    if (!observed.length || !await priorityEnabled(database, repo) || await readIssueDispatchMode(database) !== 'durable') return;
    const pending = await ordinaryWaitingIssueIds(database, repo);
    if (!observed.some(item => pending.has(item.issue))) return;

    await database.transaction(async trx => {
        // Acquire the writer lock before rereading policy, fingerprints and
        // pending identities. The same lock fences the eventual queue claim.
        await trx(TABLE).insert({ repository: repo, revision: 0, fingerprints: '{}' }).onConflict('repository').ignore();
        if (!await priorityEnabled(trx, repo) || await readIssueDispatchMode(trx) !== 'durable') return;
        const active = await ordinaryWaitingIssueIds(trx, repo);
        const row = await trx(TABLE).where({ repository: repo }).first<{ revision: number; fingerprints: string }>();
        if (!row || !Number.isSafeInteger(row.revision) || row.revision < 0 || row.revision >= Number.MAX_SAFE_INTEGER) throw new Error('Invalid ordinary issue label observation revision');
        // A delayed worker scan must not overwrite an already observed edit.
        if ('workerRevision' in source && source.workerRevision !== row.revision) return;
        const previous = JSON.parse(row.fingerprints) as Record<string, StoredObservation>;
        const next = Object.fromEntries(Object.entries(previous).filter(([id]) => active.has(id)));
        let changed = false;
        for (const item of observed) {
            if (!active.has(item.issue)) continue;
            const merged = mergeObservation(next[item.issue], item, source);
            next[item.issue] = merged.value;
            changed ||= merged.invalidates;
        }
        const encoded = JSON.stringify(next);
        if (changed || encoded !== row.fingerprints) await trx(TABLE).where({ repository: repo })
            .update({ revision: row.revision + (changed ? 1 : 0), fingerprints: encoded });
    });
}

/** Invoked after the existing monitored-repository webhook gate, even when
 * this label is not a processing trigger and produces no new dispatch. */
export async function recordOrdinaryQueueWebhookObservation(database: Knex, { repository, eventType, payload, deliveryId }: { repository: string | null; eventType: string; payload: unknown; deliveryId?: string }): Promise<void> {
    if (!repository || eventType !== 'issues' || !payload || typeof payload !== 'object') return;
    const event = payload as { action?: string; issue?: OrdinaryObservedIssue };
    if (!event.issue || !['labeled', 'unlabeled', 'closed', 'reopened'].includes(event.action ?? '')) return;
    await recordOrdinaryQueueLabelObservations(database, repository, [event.issue], { webhookDelivery: deliveryId });
}
