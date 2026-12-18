import { createHash } from 'node:crypto';

const ACTIONS_LOGIN = 'github-actions[bot]';
const ACTIONS_ACTOR_ID = 41898282;
const SHA = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const NAMES = '[A-Za-z0-9_.-]+';
const ACTIONS_FOOTER = new RegExp(
    `^\\*\\*\\[View Workflow\\]\\(https://github\\.com/(${NAMES})/(${NAMES})/actions/runs/([1-9][0-9]*)\\)\\*\\*$`,
);
const ISSUE_URL = new RegExp(`^https://api\\.github\\.com/repos/(${NAMES})/(${NAMES})/issues/([1-9][0-9]*)$`);
const APP_HEADING = /^CI failed: \S[^\r\n]*\r?\n\r?\nPlease investigate and fix (?:this CI failure|these CI failures)\.(?:\r?\n|$)/;
const BUILD_HEADING = '<!-- propr-build-check-results -->\n### Checks Failed\nValidation failed during setup, tests, CLI packaging, linting, or build checks.\n';
const SUITE_HEADING = /^<!-- propr-full-test-results -->\n### Full Test Suite Results\n\nValidation (?:failed during: |did not complete successfully \()/;
const RECEIPT_MARKER = /^<!-- propr:ci-failure-followup key="[a-f0-9]{64}" -->$/;
const HEAD_MARKER = /^<!-- propr:ci-failure-head sha="([a-f0-9]+)" -->$/;
const CONTROL_MARKER = /<!--\s*propr:ci-failure-(?:followup|head)\b/u;
const BUILD_PATH = '.github/workflows/pr-build-check.yml';
const SUITE_PATH = '.github/workflows/pr-test-on-label.yml';

export interface AutomaticCiScope {
    owner: string;
    repo: string;
    prNumber: number;
}

export type AutomaticCiReport = {
    scope: AutomaticCiScope;
    commentId: number;
    authorId: number;
    revision: string;
    /** GitHub edit time for monotonic spool ordering; revision hashes the exact raw body. */
    updatedAt: number;
} & (
    { origin: 'propr-app'; headSha: string }
    | { origin: 'github-actions'; runId: number; workflowPath: typeof BUILD_PATH | typeof SUITE_PATH }
);

interface ExplicitIntent {
    hasExplicitCommand: boolean;
    hasExplicitModel: boolean;
}

interface AutomaticCiComment {
    id?: unknown;
    body?: unknown;
    user?: { id?: unknown; login?: unknown; type?: unknown } | null;
    issue_url?: unknown;
    updated_at?: unknown;
}

export type AutomaticCiHeadProof = { status: 'current'; headSha: string } | { status: 'stale' } | { status: 'unverified' };

/** The installation-scoped client already used by the intake or worker. */
export interface AutomaticCiEvidenceClient {
    request(route: string, parameters: Record<string, unknown>): Promise<{ data: unknown }>;
}

function record(value: unknown): Record<string, unknown> | undefined {
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function positiveId(value: unknown): value is number {
    return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function isSha(value: unknown): value is string {
    return typeof value === 'string' && (value.length === 40 || value.length === 64) && SHA.test(value);
}

function sameRepository(owner: string, repo: string, scope: AutomaticCiScope): boolean {
    return owner.toLowerCase() === scope.owner.toLowerCase() && repo.toLowerCase() === scope.repo.toLowerCase();
}

/** A terminal marker block, including reports edited by the producer to add a receipt after the head line. */
function readProprHead(body: string): string | undefined {
    if (!APP_HEADING.test(body)) return;
    const lines = body.trimEnd().split(/\r?\n/);
    let head: string | undefined;
    let receipts = 0;
    while (lines.length > 0) {
        const last = lines.at(-1)!;
        if (RECEIPT_MARKER.test(last)) receipts += 1;
        else {
            const sha = HEAD_MARKER.exec(last)?.[1];
            if (!isSha(sha)) break;
            if (head) return; // A second head is ambiguous even if the two values agree.
            head = sha;
        }
        lines.pop();
    }
    if (receipts && head && lines.at(-1) === '' && !CONTROL_MARKER.test(lines.join('\n'))) return head;
}

function readActionsFooter(body: string, scope: AutomaticCiScope): Pick<Extract<AutomaticCiReport, { origin: 'github-actions' }>, 'runId' | 'workflowPath'> | undefined {
    const normalized = body.replaceAll('\r\n', '\n');
    const workflowPath = normalized.startsWith(BUILD_HEADING) ? BUILD_PATH : SUITE_HEADING.test(normalized) ? SUITE_PATH : undefined;
    if (!workflowPath) return;
    const lines = normalized.trimEnd().split('\n');
    const artifactLine = workflowPath === SUITE_PATH ? lines.pop() : undefined;
    const footer = ACTIONS_FOOTER.exec(lines.pop() ?? '');
    if (!footer || !sameRepository(footer[1], footer[2], scope)) return;
    const runId = Number(footer[3]);
    if (!positiveId(runId)) return;
    if (workflowPath === SUITE_PATH && artifactLine !== `[View uploaded artifacts](https://github.com/${footer[1]}/${footer[2]}/actions/runs/${footer[3]}#artifacts)`) return;
    return { runId, workflowPath };
}

function boundComment(scope: AutomaticCiScope, comment: AutomaticCiComment) {
    const { user, body, id, issue_url: issueUrl, updated_at: updated } = comment;
    if (!positiveId(scope.prNumber) || !positiveId(id) || !positiveId(user?.id)
        || user.type !== 'Bot' || typeof user.login !== 'string'
        || typeof body !== 'string' || body.length > 65_536) return;
    const updatedAt = typeof updated === 'string' ? Date.parse(updated) : NaN;
    if (!positiveId(updatedAt)) return;
    const issue = typeof issueUrl === 'string' ? ISSUE_URL.exec(issueUrl) : null;
    if (!issue || issue[0] !== issueUrl || !sameRepository(issue[1], issue[2], scope) || issue[3] !== String(scope.prNumber)) return;

    return { body, id, updated, updatedAt, authorId: user.id, login: user.login };
}

/**
 * Call only after the normal intake gates, on the raw author/body from a verified
 * issue_comment delivery or authenticated GitHub response. Neither a body marker
 * nor the result of this helper grants authorization, and legacy intake is unchanged.
 */
export function classifyAutomaticCiReport(
    scope: AutomaticCiScope,
    comment: AutomaticCiComment,
    intent: ExplicitIntent & { eventType: string },
    configuredAppLogins: ReadonlySet<string>,
): AutomaticCiReport | undefined {
    if (intent.eventType !== 'issue_comment' || intent.hasExplicitCommand || intent.hasExplicitModel) return;
    const bound = boundComment(scope, comment);
    if (!bound) return;
    const { body, id, updated, updatedAt, authorId, login } = bound;
    const revision = createHash('sha256').update(JSON.stringify([updated, body])).digest('hex');
    const identity = { scope: { ...scope }, commentId: id, authorId, revision, updatedAt };
    if (login === ACTIONS_LOGIN) {
        if (authorId !== ACTIONS_ACTOR_ID) return;
        const actions = readActionsFooter(body, scope);
        if (actions) return { ...identity, origin: 'github-actions', ...actions };
        return;
    }

    // Only the existing instance-configured own-bot allowlist is accepted from a
    // GitHub-authenticated author. GitHub never lets a human choose a [bot] login.
    if (!configuredAppLogins.has(login) || !login.endsWith('[bot]')) return;
    const headSha = readProprHead(body);
    if (headSha) return { ...identity, origin: 'propr-app', headSha };
}

/** Re-read the exact comment under the installation. The raw body is not prompt text. Never follow a comment URL. */
// eslint-disable-next-line max-params -- Keep installation, actor allowlist, and raw intent callback explicit.
export async function rereadAutomaticCiReport(
    scope: AutomaticCiScope,
    commentId: number,
    github: AutomaticCiEvidenceClient,
    configuredAppLogins: ReadonlySet<string>,
    explicitIntent: (rawBody: string) => ExplicitIntent,
): Promise<{ evidence: AutomaticCiReport; body: string; author: string } | undefined> {
    if (!positiveId(scope.prNumber) || !positiveId(commentId)) return;
    try {
        const { data } = await github.request('GET /repos/{owner}/{repo}/issues/comments/{comment_id}', {
            owner: scope.owner, repo: scope.repo, comment_id: commentId,
        });
        const comment = record(data);
        if (!comment || comment.id !== commentId || typeof comment.body !== 'string') return;
        const user = record(comment.user);
        if (typeof user?.login !== 'string') return;
        const evidence = classifyAutomaticCiReport(scope, { ...comment, user },
            { ...explicitIntent(comment.body), eventType: 'issue_comment' }, configuredAppLogins);
        if (evidence) return { evidence, body: comment.body, author: user.login };
    } catch {
        // Deleted, moved, inaccessible or unavailable: not evidence for the collector.
    }
}

function openPrWithHead(value: unknown, scope: AutomaticCiScope) {
    const pr = record(value);
    const head = record(pr?.head);
    const base = record(pr?.base);
    const baseRepo = record(base?.repo);
    if (pr?.state !== 'open' || pr.number !== scope.prNumber || !positiveId(pr.id)
        || !positiveId(baseRepo?.id) || typeof baseRepo.full_name !== 'string'
        || baseRepo.full_name.toLowerCase() !== `${scope.owner}/${scope.repo}`.toLowerCase()
        || !isSha(head?.sha) || !isSha(base?.sha)
        || typeof head.ref !== 'string' || typeof base.ref !== 'string') return;
    return {
        id: pr.id, number: scope.prNumber, repoId: baseRepo.id, headSha: head.sha, headRef: head.ref,
        baseSha: base.sha, baseRef: base.ref, headRepoId: record(head.repo)?.id, mergeSha: pr.merge_commit_sha,
    };
}

type OpenPr = NonNullable<ReturnType<typeof openPrWithHead>>;

async function getOpenPr(scope: AutomaticCiScope, github: AutomaticCiEvidenceClient): Promise<OpenPr | undefined> {
    if (!positiveId(scope.prNumber)) return;
    const { data } = await github.request('GET /repos/{owner}/{repo}/pulls/{pull_number}', {
        owner: scope.owner, repo: scope.repo, pull_number: scope.prNumber,
    });
    return openPrWithHead(data, scope);
}

/** A trusted snapshot; absent, closed, inaccessible and unknown are not proof of a new head. */
export async function readAutomaticCiOpenPRHead(scope: AutomaticCiScope, github: AutomaticCiEvidenceClient): Promise<{ headSha: string; headRef: string } | undefined> {
    try {
        const pr = await getOpenPr(scope, github);
        if (pr) return { headSha: pr.headSha, headRef: pr.headRef };
    } catch { return undefined; }
}

function verifiedActionsRunSha(value: unknown, report: Extract<AutomaticCiReport, { origin: 'github-actions' }>, pr: OpenPr): string | undefined {
    const run = record(value);
    if (run?.id !== report.runId || run.event !== 'pull_request' || run.path !== report.workflowPath
        || (run.status !== 'in_progress' && !(run.status === 'completed' && run.conclusion === 'failure'))
        || record(run.repository)?.id !== pr.repoId || record(run.head_repository)?.id !== pr.repoId
        || pr.headRepoId !== pr.repoId || run.head_branch !== pr.headRef || !isSha(run.head_sha)
        || !Array.isArray(run.pull_requests) || run.pull_requests.length !== 1) return;
    if (matchesActionsAssociation(run.pull_requests[0], pr)) return run.head_sha;
}

function matchesActionsAssociation(value: unknown, pr: OpenPr): boolean {
    const associated = record(value);
    const head = record(associated?.head);
    const base = record(associated?.base);
    return associated?.id === pr.id && associated.number === pr.number
        && head?.sha === pr.headSha && head.ref === pr.headRef && record(head.repo)?.id === pr.repoId
        && base?.ref === pr.baseRef && record(base.repo)?.id === pr.repoId;
}

/**
 * Confirm the report belongs to the current PR head. A different authenticated
 * PR head proves an exact ProPR report stale; failed reads are only unverified.
 * The run's branch or current PR head alone can never pin an old report.
 * For a synthetic merge SHA, GitHub must also return its exact live merge object
 * with the current base and PR head as ordered parents.
 */
export async function resolveAutomaticCiHead(
    report: AutomaticCiReport, github: AutomaticCiEvidenceClient, options?: { expectedBranch?: string },
): Promise<AutomaticCiHeadProof> {
    const { owner, repo } = report.scope;
    const unverified = { status: 'unverified' } as const;
    try {
        const parameters = { owner, repo };
        const pr = await getOpenPr(report.scope, github);
        if (!pr || (options?.expectedBranch && pr.headRef !== options.expectedBranch)) return unverified;
        const current = { status: 'current', headSha: pr.headSha } as const;
        if (report.origin === 'propr-app') {
            if (!isSha(report.headSha)) return unverified;
            return pr.headSha === report.headSha ? current : { status: 'stale' };
        }

        if (!positiveId(report.runId)) return unverified;
        const { data: run } = await github.request('GET /repos/{owner}/{repo}/actions/runs/{run_id}', { ...parameters, run_id: report.runId });
        const runSha = verifiedActionsRunSha(run, report, pr);
        if (!runSha) return unverified;
        if (runSha === pr.headSha) return current;
        if (runSha !== pr.mergeSha) return unverified;
        if (await verifySyntheticMerge(report.scope, github, runSha, pr)) return current;
    } catch {
        // Missing/unsupported/transient GitHub evidence is not permission to coalesce.
    }
    return unverified;
}

async function verifySyntheticMerge(scope: AutomaticCiScope, github: AutomaticCiEvidenceClient, runSha: string, pr: OpenPr): Promise<boolean> {
    const { data } = await github.request('GET /repos/{owner}/{repo}/git/commits/{commit_sha}', { owner: scope.owner, repo: scope.repo, commit_sha: runSha });
    const merge = record(data);
    return merge?.sha === runSha && Array.isArray(merge.parents) && merge.parents.length === 2
        && record(merge.parents[0])?.sha === pr.baseSha && record(merge.parents[1])?.sha === pr.headSha;
}
