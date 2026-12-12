import type { Knex } from 'knex';
import { db } from '../db/connection.js';
import { issueDispatchLedger } from '../queue/issueDispatchLedger.js';
import { settleProjectedDispatch } from './issueDispatchProjection.js';
import { publishIssueDispatchRefusalReports, type IssueDispatchReportTransport } from './issueDispatchRefusalOutbox.js';

function splitRepository(repository: string): { owner: string; repo: string } {
    const [owner, repo, extra] = repository.split('/');
    if (!owner || !repo || extra !== undefined) throw new Error('Invalid repository in issue dispatch report');
    return { owner, repo };
}

function githubReportTransport(): IssueDispatchReportTransport {
    return {
        async hasMarker({ repository, issueNumber }, marker) {
            const [{ getAuthenticatedOctokit }, { detectVerifiedBotUsername }] = await Promise.all([
                import('../auth/githubAuth.js'), import('../daemon/configLoader.js'),
            ]);
            const octokit = await getAuthenticatedOctokit();
            const bot = (await detectVerifiedBotUsername()).toLowerCase();
            const comments = await octokit.paginate('GET /repos/{owner}/{repo}/issues/{issue_number}/comments', {
                ...splitRepository(repository), issue_number: issueNumber, per_page: 100,
            });
            const marked = comments.filter(comment => comment.body?.includes(marker));
            // A later follow-up can quote a refusal before its own final marker.
            if (marked.some(comment => comment.user?.login?.toLowerCase() === bot
                && comment.body?.trimEnd().split(/\r\n?|\n/).at(-1) === marker)) return true;
            // A changed bot identity or edited comment is not positive proof
            // of delivery, but neither can we safely authorize a second POST.
            if (marked.length) throw new Error('Unverified issue dispatch refusal marker');
            return false;
        },
        async post({ repository, issueNumber }, body) {
            const { getAuthenticatedOctokit } = await import('../auth/githubAuth.js');
            const octokit = await getAuthenticatedOctokit();
            try {
                await octokit.request('POST /repos/{owner}/{repo}/issues/{issue_number}/comments', {
                    ...splitRepository(repository), issue_number: issueNumber, body,
                });
                return 'accepted';
            } catch (error) {
                const { status } = error as { status?: number };
                if (status && [400, 401, 403, 404, 410, 422, 429].includes(status)) return 'rejected';
                throw error;
            }
        },
    };
}

/** Re-read draft state, never replay a stale terminal status into a newer
 * epic occurrence. The epic scheduler independently reconciles current rows.
 * The existing draft updater logs failures instead of throwing, so verify the
 * aggregate before acknowledging. Re-running after a crash is idempotent. */
export async function refreshSettledDispatchPlans(database: Knex, now = Date.now, limit = 50, refresh?: (draftId: string) => Promise<void>) {
    const receipts = await database('issue_dispatch_plan_refreshes').orderBy('checked_at').orderBy('dispatch_id')
        .limit(limit).select('dispatch_id', 'draft_id');
    let refreshed = 0;
    for (const receipt of receipts) {
        const target = () => database('issue_dispatch_plan_refreshes').where({ dispatch_id: receipt.dispatch_id });
        await target().update({ checked_at: now() });
        try {
            const update = refresh ?? (await import('./taskPlanning/draftStatus.js')).checkAndUpdateDraftStatus;
            await update(receipt.draft_id);
            const removed = await database.transaction(async trx => {
                const draft = await trx('task_drafts').where({ draft_id: receipt.draft_id }).first('status');
                if (draft) {
                    const statuses: string[] = await trx('plan_issues').where({ draft_id: receipt.draft_id }).pluck('status');
                    const activePr = statuses.some(status => ['under_review', 'in_refinement', 'refinement_processing'].includes(status));
                    if (statuses.length) {
                        if (statuses.every(status => status === 'merged') ? draft.status !== 'merged' : activePr
                            ? draft.status !== 'pr_created' : ['merged', 'pr_created'].includes(draft.status)) return 0;
                    }
                }
                return trx('issue_dispatch_plan_refreshes').where({ dispatch_id: receipt.dispatch_id }).delete();
            });
            refreshed += Number(removed);
        } catch { /* Leave the obligation for the next recovery pass. */ }
    }
    return refreshed;
}

/** Every worker runs this independently of the legacy task recovery lease.
 * SQLite transactions and compare-and-set guards fence concurrent sweeps.
 * Neither a missing Redis job nor a stale heartbeat proves process exit. */
export async function reconcileIssueDispatchEffects({
    database = db, transport = githubReportTransport(), now = Date.now, limit = 50,
}: { database?: Knex; transport?: IssueDispatchReportTransport; now?: () => number; limit?: number } = {}) {
    const ledger = issueDispatchLedger(database, now);
    let settled = 0;
    let settlementErrors = 0;
    for (const identity of await ledger.readyForSettlement(limit)) {
        try {
            if (await settleProjectedDispatch(ledger, identity, now)) settled++;
        } catch {
            settlementErrors++;
        }
    }
    const refreshedPlans = await refreshSettledDispatchPlans(database, now, limit);
    const reports = await publishIssueDispatchRefusalReports(database, transport, { now, limit });
    return { settled, settlementErrors, refreshedPlans, reports };
}
