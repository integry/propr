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
            const [{ getAuthenticatedOctokit }, { getBotUsername }] = await Promise.all([
                import('../auth/githubAuth.js'), import('../daemon/configLoader.js'),
            ]);
            const octokit = await getAuthenticatedOctokit();
            const bot = getBotUsername()?.toLowerCase();
            if (!bot) throw new Error('Could not verify the authenticated app login for dispatch reporting');
            const comments = await octokit.paginate('GET /repos/{owner}/{repo}/issues/{issue_number}/comments', {
                ...splitRepository(repository), issue_number: issueNumber, per_page: 100,
            });
            return comments.some(comment => comment.user?.login?.toLowerCase() === bot && comment.body?.split('\n').includes(marker));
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

/** Run under the worker's existing task recovery lease. Missing Redis jobs
 * or stale heartbeats are not used to infer process exit. This sweep applies
 * only facts already committed to SQLite. */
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
    const reports = await publishIssueDispatchRefusalReports(database, transport, { now, limit });
    return { settled, settlementErrors, reports };
}
