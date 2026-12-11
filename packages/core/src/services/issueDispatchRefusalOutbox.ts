import { randomUUID } from 'node:crypto';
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
 * A definitive GitHub rejection permits reattempt. An unresolved POST remains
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
        const row = () => database<Report>(TABLE).where({ dispatch_id: report.dispatch_id }).whereNull('delivered_at');
        const target = { repository: report.repository, issueNumber: report.issue_number };
        const marker = `<!-- propr-dispatch-refusal:${report.dispatch_id} -->`;
        try {
            await row().update({ last_checked_at: now() });
            if (await transport.hasMarker(target, marker)) {
                result.delivered += await row().update({ delivered_at: now() });
                continue;
            }
            if (report.send_claim) {
                result.ambiguous++;
                continue;
            }
            const claim = randomUUID();
            if (!await row().whereNull('send_claim').update({ send_claim: claim })) continue;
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
