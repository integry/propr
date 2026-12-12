import { createHash, randomUUID } from 'node:crypto';
import type { Knex } from 'knex';

interface Report {
    dispatch_id: string;
    repository: string;
    issue_number: number;
    started_at: number | null;
    reason: string;
    measurement: string | null;
    delivered_at: number | null;
    send_claim: string | null;
    last_checked_at: number | null;
}

type Target = { repository: string; issueNumber: number };
export interface IssueDispatchReportTransport {
    /** True only when the marker belongs to a comment authored by this app. */
    hasMarker(target: Target, marker: string): Promise<boolean>;
    /** A rejection can be an ambiguous transport failure. Return 'rejected'
     * only when GitHub definitively rejected the write before accepting it. */
    post(target: Target, body: string): Promise<'accepted' | 'rejected'>;
}

const TABLE = 'issue_dispatch_refusal_reports';
const RECEIPTS = 'issue_dispatch_refusal_receipts';

function fingerprint(report: Report): string {
    return createHash('sha256').update(JSON.stringify([
        report.dispatch_id, report.repository, report.issue_number, report.send_claim,
    ])).digest('hex');
}

async function nonDeliveryAttested(database: Knex, report: Report): Promise<boolean> {
    const receipt = await database(RECEIPTS).where({ dispatch_id: report.dispatch_id, claim_fingerprint: fingerprint(report) })
        .first('reference', 'recorded_at');
    return typeof receipt?.reference === 'string' && !!receipt.reference.trim() && Number.isSafeInteger(receipt.recorded_at);
}

export async function inspectHeldRefusals(database: Knex) {
    const held = await database<Report>(TABLE).whereNull('delivered_at').whereNotNull('send_claim');
    return Promise.all(held.map(async report => ({
        dispatchId: report.dispatch_id, repository: report.repository, issueNumber: report.issue_number,
        claim: fingerprint(report), nonDeliveryAttested: await nonDeliveryAttested(database, report),
    })));
}

/** Only after externally fencing every publisher and positively proving the
 * request was not sent. Do not clear the claim or discharge the report here. */
export async function attestRefusalNotSent(
    database: Knex, input: { dispatchId: string; claim: string; reference: string },
): Promise<boolean> {
    if (!/^[0-9a-f]{64}$/.test(input.claim) || !input.reference.trim() || input.reference.length > 300) return false;
    return database.transaction(async trx => {
        // Take the SQLite writer lock before inspecting the current claim.
        if (await trx('issue_dispatch_mode').where({ id: 1, mode: 'durable' }).update({ mode: 'durable' }) !== 1) return false;
        const report = await trx<Report>(TABLE).where({ dispatch_id: input.dispatchId }).whereNull('delivered_at').first();
        if (!report?.send_claim || fingerprint(report) !== input.claim || await nonDeliveryAttested(trx, report)) return false;
        await trx(RECEIPTS).insert({
            dispatch_id: report.dispatch_id, claim_fingerprint: input.claim, reference: input.reference.trim(), recorded_at: Date.now(),
        });
        return true;
    });
}

export function formatIssueDispatchReport(report: Pick<Report, 'reason' | 'measurement' | 'started_at'>, marker: string): string {
    return [
        '**ProPR could not continue because the worker disk is nearly full.**',
        report.reason,
        ...(report.started_at !== null ? [] : ['No execution start was recorded for this dispatch.']),
        ...(report.measurement ? ['Measured at the last refusal:', report.measurement] : []),
        'After freeing disk space, remove and reapply the processing label or retry the plan issue. Do not delete the failed queue job.',
        marker,
    ].join('\n\n');
}

/**
 * Sweep independently of the current issue owner. An unknown POST is never
 * automatically sent again: another process can read it back by its marker.
 * A definitive GitHub rejection or a fenced, exact operator proof of
 * non-delivery permits reattempt after a fresh marker read. An unresolved POST remains
 * visible instead of falsely reporting that a comment was delivered.
 */
export async function publishIssueDispatchRefusalReports(
    database: Knex,
    transport: IssueDispatchReportTransport,
    { now = Date.now, limit = 50 }: { now?: () => number; limit?: number } = {},
): Promise<{ delivered: number; ambiguous: number; rejected: number; errors: number }> {
    const reports = await database<Report>(TABLE).whereNull('delivered_at')
        .orderBy('last_checked_at').orderBy('dispatch_id').limit(limit);
    const result = { delivered: 0, ambiguous: 0, rejected: 0, errors: 0 };
    for (const report of reports) {
        const row = () => database<Report>(TABLE).where({
            dispatch_id: report.dispatch_id, repository: report.repository, issue_number: report.issue_number,
        }).whereNull('delivered_at');
        const target = { repository: report.repository, issueNumber: report.issue_number };
        const marker = `<!-- propr-dispatch-refusal:${report.dispatch_id} -->`;
        try {
            await row().update({ last_checked_at: now() });
            // Never authorize a retry from a read that predates the operator's proof.
            const retry = !!report.send_claim && await nonDeliveryAttested(database, report);
            const found = await transport.hasMarker(target, marker);
            if (found === true) {
                result.delivered += await row().update({ delivered_at: now() });
                continue;
            }
            if (found !== false || (report.send_claim !== null && !retry)) {
                result.ambiguous++;
                continue;
            }
            const claim = randomUUID();
            // Rotate the exact claim once. Any new ambiguous failure requires
            // independent evidence; concurrent sweepers cannot reuse this receipt.
            const candidate = row().where({ send_claim: report.send_claim });
            if (retry) candidate.whereExists(database('issue_dispatch_mode').where({ id: 1, mode: 'durable' }).select('id'));
            if (!await candidate.update({ send_claim: claim })) continue;
            const status = await transport.post(target, formatIssueDispatchReport(report, marker));
            if (status === 'rejected') {
                result.rejected += await row().where({ send_claim: claim }).update({ send_claim: null });
                continue;
            }
            result.delivered += await row().where({ send_claim: claim }).update({ delivered_at: now() });
        } catch {
            // Keep the claim if the POST may have landed. A subsequent read
            // can settle it after either a lost response or a failed DB write.
            result.errors++;
        }
    }
    return result;
}
