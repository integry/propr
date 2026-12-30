import logger from '../../utils/logger.js';
import { epicTrackingIssueMarker, epicCreationMarker, errorStatus, positiveInteger, type TrackingIssueLog as Log, type TrackingIssueRequest } from './epicTrackingIssueStore.js';

const BRIEF_MAX_LENGTH = 600;

/** The plan's brief shortened to one paragraph. */
export function summarizeEpicBrief(brief: string | null | undefined, maxLength = BRIEF_MAX_LENGTH): string {
    if (typeof brief !== 'string') return '';
    const paragraph = brief.split(/\n\s*\n/).map(part => part.replace(/^#+\s*/gm, '').replace(/\s+/g, ' ').trim()).find(Boolean) ?? '';
    if (paragraph.length <= maxLength) return paragraph;
    const cut = paragraph.slice(0, maxLength - 1);
    const lastSpace = cut.lastIndexOf(' ');
    return `${(lastSpace > maxLength / 2 ? cut.slice(0, lastSpace) : cut).trimEnd()}…`;
}

export interface EpicTrackingIssueBodyInput {
    /** The plan, written as a hidden marker so an unrecorded creation can be found again. */
    draftId?: string;
    creationMarker?: string;
    brief: string | null | undefined;
    issues: ReadonlyArray<{ number: number; done?: boolean }>;
    epicPrNumber: number | null;
}

export function buildEpicTrackingIssueBody({ draftId, creationMarker, brief, issues, epicPrNumber }: EpicTrackingIssueBodyInput): string {
    const summary = summarizeEpicBrief(brief);
    const taskList = issues.length
        ? issues.map(issue => `- [${issue.done ? 'x' : ' '}] #${issue.number}`).join('\n')
        : '_No issues yet._';
    return [
        ...(summary ? [summary, ''] : []),
        '### Issues',
        taskList,
        '',
        `**Epic PR:** ${epicPrNumber ? `#${epicPrNumber}` : '_not opened yet_'}`,
        '',
        '---',
        '*Tracking issue created by ProPR. It is not processed: labels and comments on it start no task. ProPR closes it when the plan lands.*',
        ...(draftId ? [epicTrackingIssueMarker(draftId)] : []),
        ...(creationMarker ? [epicCreationMarker(creationMarker)] : []),
    ].join('\n');
}

export interface SubIssueAttachResult {
    attached: number[];
    /** The sub-issues API answered 404 or 403: the task list in the body is the fallback. */
    unavailable: boolean;
}

function subIssuesUnavailable(error: unknown): boolean {
    const status = errorStatus(error);
    const headers = (error as { response?: { headers?: Record<string, string> } })?.response?.headers;
    return (status === 404 || status === 403) && (error as Error)?.name !== 'McpError' &&
        headers?.['x-ratelimit-remaining'] !== '0' && !headers?.['retry-after'];
}

async function verifyExistingParent(request: TrackingIssueRequest, { owner, repo, trackingIssue, issueNumber }: { owner: string; repo: string; trackingIssue: number; issueNumber: number }, log: Log): Promise<boolean> {
    // A refused attachment can also mean the child belongs to another parent.
    try {
        const parent = await request('GET /repos/{owner}/{repo}/issues/{issue_number}/parent', { owner, repo, issue_number: issueNumber });
        const { url } = parent.data as { url?: unknown };
        if (typeof url !== 'string') return false;
        const parsed = new URL(url);
        return parsed.origin === 'https://api.github.com' && parsed.pathname.toLowerCase() === `/repos/${owner}/${repo}/issues/${trackingIssue}`.toLowerCase();
    } catch (readError) {
        log.debug({ trackingIssue, issueNumber, error: (readError as Error)?.message }, 'Could not verify the current parent');
        return false;
    }
}

/**
 * Attaches each issue as a sub-issue of the tracking issue
 * (`POST /repos/{owner}/{repo}/issues/{issue_number}/sub_issues` with the child's REST `id` as
 * `sub_issue_id`). Stops at the first 404/403 from that endpoint; other failures skip one issue.
 */
export async function attachEpicSubIssues(
    request: TrackingIssueRequest,
    { owner, repo, trackingIssue, issueNumbers }: { owner: string; repo: string; trackingIssue: number; issueNumbers: readonly number[] },
    log: Log = logger,
): Promise<SubIssueAttachResult> {
    const attached: number[] = [];
    for (const issueNumber of issueNumbers) {
        let childId: number | null;
        try {
            const child = await request('GET /repos/{owner}/{repo}/issues/{issue_number}', { owner, repo, issue_number: issueNumber });
            childId = positiveInteger((child.data as { id?: unknown })?.id);
        } catch (error) {
            log.warn({ owner, repo, trackingIssue, issueNumber, error: (error as Error)?.message }, 'Could not read a plan issue to attach it to the epic tracking issue');
            continue;
        }
        if (childId === null) continue;
        try {
            await request('POST /repos/{owner}/{repo}/issues/{issue_number}/sub_issues', { owner, repo, issue_number: trackingIssue, sub_issue_id: childId });
            attached.push(issueNumber);
        } catch (error) {
            const status = errorStatus(error);
            if (subIssuesUnavailable(error)) {
                log.warn({ owner, repo, trackingIssue, status, error: (error as Error)?.message },
                    'GitHub sub-issues are unavailable for this repository; the epic tracking issue keeps its task list instead');
                return { attached, unavailable: true };
            }
            if (status === 422) {
                if (await verifyExistingParent(request, { owner, repo, trackingIssue, issueNumber }, log)) attached.push(issueNumber);
                continue;
            }
            log.warn({ owner, repo, trackingIssue, issueNumber, status, error: (error as Error)?.message }, 'Could not attach a plan issue as a sub-issue of the epic tracking issue');
        }
    }
    return { attached, unavailable: false };
}

/** Adds a link to the tracking issue to an existing epic PR body, once. */
export async function linkTrackingIssueInEpicPR(
    request: TrackingIssueRequest, { owner, repo, epicPrNumber, trackingIssue }: { owner: string; repo: string; epicPrNumber: number; trackingIssue: number }, log: Log,
): Promise<void> {
    try {
        const pull = await request('GET /repos/{owner}/{repo}/pulls/{pull_number}', { owner, repo, pull_number: epicPrNumber });
        const data = pull.data as { body?: string | null; state?: string };
        if (data.state && data.state !== 'open') return;
        const body = data.body ?? '';
        const line = epicTrackingIssueLine(trackingIssue);
        if (body.includes(line)) return;
        await request('PATCH /repos/{owner}/{repo}/pulls/{pull_number}', { owner, repo, pull_number: epicPrNumber, body: `${body.trimEnd()}\n\n${line}` });
    } catch (error) {
        log.warn({ owner, repo, epicPrNumber, trackingIssue, error: (error as Error)?.message }, 'Could not link the epic tracking issue from the epic PR body');
    }
}

/** The epic PR body line that links the tracking issue. */
export function epicTrackingIssueLine(trackingIssue: number): string {
    return `**Tracking issue:** #${trackingIssue}`;
}

