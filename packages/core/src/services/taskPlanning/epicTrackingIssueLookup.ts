import type { Knex } from 'knex';
import { db } from '../../db/connection.js';
import logger from '../../utils/logger.js';
import { CLAIM_KEY, CLOCK_SLACK_MS, CREATION_PENDING_KEY, EPIC_TRACKING_ISSUE_KEY, RETIRED_TRACKING_KEY, defaultRequest, epicTrackingIssueMarker, epicCreationMarker, parseContext, pendingCreationSince, pendingCreationMarker, retiredTrackingIdentities, settleRetiredTrackingIssue, storedEpicTrackingIssue, updateContext, withoutKeys, type TrackingIssueLog as Log, type TrackingIssueRequest } from './epicTrackingIssueStore.js';

const SAFE_CONTEXT_CONFIG = "CASE WHEN json_valid(context_config) THEN context_config ELSE '{}' END";

/**
 * Whether this issue is the tracking issue of a plan (which ProPR never treats as work).
 *
 * A plan of this repository whose creation is still pending (GitHub may have created the issue
 * while storing its number failed) is checked too: the issue is read from GitHub and, when it
 * carries that plan's marker and was created since the attempt, it is adopted as the plan's
 * tracking issue. While such a creation is pending and the issue cannot be read, the answer is
 * unknown: an {@link EpicTrackingIssueLookupError} is thrown so the intake starts no work yet
 * leaves the delivery unsettled (the relay redelivers it, the poller comes back), instead of
 * discarding a trigger that may be on ordinary work. Otherwise fails open.
 */
export async function isEpicTrackingIssue(
    repository: string, issueNumber: number,
    { database = db, log = logger, request }: { database?: Knex; log?: Log; request?: TrackingIssueRequest } = {},
): Promise<boolean> {
    if (!repository || !Number.isSafeInteger(issueNumber) || issueNumber <= 0) return false;
    let pending: Array<{ draftId: string; since: number; marker?: string; retired?: boolean }>;
    try {
        const inRepository = () => database('task_drafts').whereRaw('lower(repository) = ?', [repository.toLowerCase()]);
        const row = await inRepository()
            .whereRaw(`json_extract(${SAFE_CONTEXT_CONFIG}, '$.${EPIC_TRACKING_ISSUE_KEY}') = ?`, [issueNumber])
            .first('draft_id');
        if (row) return true;
        const rows = await inRepository().where(builder => builder
            .whereRaw(`json_extract(${SAFE_CONTEXT_CONFIG}, '$.${CREATION_PENDING_KEY}') IS NOT NULL`)
            .orWhereRaw(`json_extract(${SAFE_CONTEXT_CONFIG}, '$.${RETIRED_TRACKING_KEY}') IS NOT NULL`))
            .select('draft_id', 'context_config') as Array<{ draft_id: string; context_config: unknown }>;
        pending = [];
        for (const draft of rows) {
            const context = parseContext(draft.context_config);
            const retired = retiredTrackingIdentities(context);
            if (retired.some(entry => 'number' in entry && entry.number === issueNumber)) return true;
            const since = pendingCreationSince(context);
            if (since !== null && storedEpicTrackingIssue(context) === null) pending.push({ draftId: draft.draft_id, since, marker: pendingCreationMarker(context) });
            for (const entry of retired) if ('since' in entry) pending.push({ draftId: draft.draft_id, ...entry, retired: true });
        }
    } catch (error) {
        log.debug({ repository, issueNumber, error: (error as Error)?.message }, 'Could not check whether the issue is an epic tracking issue');
        return false;
    }
    if (!pending.length) return false;
    return await matchPendingCreation(repository, issueNumber, pending, { database, log, request });
}

/**
 * Whether an issue is an epic tracking issue could not be decided: a plan of the repository has an
 * unrecorded tracking issue creation and the issue could not be read. Retryable, not a verdict.
 */
export class EpicTrackingIssueLookupError extends Error {
    constructor(readonly repository: string, readonly issueNumber: number, options?: { cause?: unknown }) {
        super(`Could not tell whether ${repository}#${issueNumber} is an epic tracking issue (an unrecorded creation is pending); retry the delivery`, options);
        this.name = 'EpicTrackingIssueLookupError';
    }
}

/**
 * Reads the issue and adopts it when it is a pending creation's tracking issue. Throws
 * {@link EpicTrackingIssueLookupError} when it cannot be read.
 */
async function matchPendingCreation(
    repository: string, issueNumber: number, pending: ReadonlyArray<{ draftId: string; since: number; marker?: string; retired?: boolean }>,
    { database, log, request }: { database: Knex; log: Log; request?: TrackingIssueRequest },
): Promise<boolean> {
    const [owner, repo] = repository.split('/');
    let issue: { body?: unknown; created_at?: unknown; pull_request?: unknown };
    try {
        const response = await (request ?? await defaultRequest())('GET /repos/{owner}/{repo}/issues/{issue_number}', { owner, repo, issue_number: issueNumber });
        issue = (response.data ?? {}) as typeof issue;
    } catch (error) {
        log.warn({ repository, issueNumber, error: (error as Error)?.message },
            'An epic tracking issue creation is unrecorded and the issue could not be read; leaving the intake for a retry');
        throw new EpicTrackingIssueLookupError(repository, issueNumber, { cause: error });
    }
    if (issue.pull_request || typeof issue.body !== 'string') return false;
    const createdAt = typeof issue.created_at === 'string' ? Date.parse(issue.created_at) : NaN;
    const owning = pending.find(({ draftId, since, marker }) =>
        (issue.body as string).includes(epicTrackingIssueMarker(draftId)) && (!marker || (issue.body as string).includes(epicCreationMarker(marker))) && !(createdAt < since - CLOCK_SLACK_MS));
    if (!owning) return false;
    try {
        if (owning.retired) {
            await settleRetiredTrackingIssue(database, owning.draftId, owning, issueNumber);
            return true;
        }
        // Adopted only while the plan still has no tracking issue; storing it settles the pending creation.
        await updateContext(database, owning.draftId, context => storedEpicTrackingIssue(context) !== null ||
            pendingCreationSince(context) !== owning.since || pendingCreationMarker(context) !== owning.marker ? null
            : { ...withoutKeys(context, CLAIM_KEY, CREATION_PENDING_KEY), [EPIC_TRACKING_ISSUE_KEY]: issueNumber });
        log.info({ draftId: owning.draftId, repository, trackingIssue: issueNumber }, 'Recovered the epic tracking issue of an unrecorded creation at intake');
    } catch (error) {
        log.warn({ draftId: owning.draftId, repository, issueNumber, error: (error as Error)?.message }, 'Could not record the recovered epic tracking issue');
    }
    return true;
}
