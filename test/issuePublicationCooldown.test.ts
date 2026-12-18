import assert from 'node:assert/strict';
import { mock, test } from 'node:test';
import { GitHubRateLimitError } from '../packages/core/src/auth/githubRateLimit.js';
import type { IssuePublicationCheckpoint } from '@propr/core';

const snapshots: unknown[] = [];
let terminalHistory: { state: string; metadata: string } | undefined;
const promoteDrain = mock.fn(async () => undefined);
const applicationEvidence = mock.fn(async () => ({ activeApplicationId: 'original-application' }));
const auth = mock.fn();
const cleanupDrain = mock.fn(async () => undefined);
const markTaskComplete = mock.fn(async (_options: unknown) => undefined);
const warn = mock.fn();
const publishPlan = mock.fn(async () => undefined);
const assignPR = mock.fn(async () => undefined);
const logger = { warn, info: mock.fn(), debug: mock.fn() };

await mock.module('@propr/core', { namedExports: {
    GitHubRateLimitError,
    redactSecrets: (value: string) => value,
    sanitizeAgentReport: (value: string) => value,
    resolveAgentTerminationReason: () => undefined,
    safeUpdateLabels: mock.fn(),
    TaskStates: { PROCESSING: 'processing', CLAUDE_EXECUTION: 'claude_execution', POST_PROCESSING: 'post_processing', FAILED: 'failed', CANCELLED: 'cancelled', COMPLETED: 'completed' },
    getAuthenticatedOctokit: auth,
    isBookkeepingCancellation: () => false,
    releaseIssueUpdateDrain: cleanupDrain,
    promoteIssueUpdatePublication: promoteDrain,
    readTriggerApplicationEvidence: applicationEvidence,
    db: (table: string) => ({ where: () => ({
        update: async () => 1,
        orderBy: () => ({ first: async () => table === 'task_history' ? terminalHistory : undefined }),
    }) }),
}});
await mock.module('../src/jobs/issueJob/config.js', { namedExports: { redisClient: {} } });
await mock.module('../src/jobs/issueJob/completion.js', { namedExports: { markTaskComplete } });
await mock.module('../src/jobs/issueJobHelpers.js', { namedExports: { ensureEpicBaseBranchExists: async () => undefined } });
await mock.module('../src/jobs/noChangeCompletionObligation.js', { namedExports: { ownsAdmittedIssueRequest: async () => true } });
await mock.module('../src/jobs/issueJobPostProcessingHelpers.js', { namedExports: { handleCreatedPlanIssuePR: publishPlan } });
await mock.module('../src/jobs/issueJobAutoAssignment.js', { namedExports: { autoAssignCompletedPullRequest: assignPR } });

const { replayPendingPullRequest, resumeIssuePublication } = await import('../src/jobs/issuePublication.js');
const marker = '<!-- propr-issue-publication:abc123 -->';
const saved: IssuePublicationCheckpoint = {
    taskId: 'pinned-task', repository: 'owner/repo', issueNumber: 17,
    triggeringLabel: 'AI', prLabel: '', branch: '17/propr-fix', baseBranch: 'main', commit: { commitHash: 'a'.repeat(40), commitMessage: 'fix: complete work' },
    outcome: { success: true, summary: 'Completed implementation' }, request: { body: `Closes #17\n\n${marker}`, title: 'Fix', marker },
    retryAt: Date.now() + 10_000,
};
const validPull = {
    number: 41, state: 'open', title: 'Fix', body: saved.request.body, html_url: 'https://github.com/owner/repo/pull/41',
    head: { ref: saved.branch, sha: saved.commit.commitHash, repo: { full_name: 'owner/repo' } },
    base: { ref: saved.baseBranch, repo: { full_name: 'owner/repo' } },
};

function fixture() {
    applicationEvidence.mock.mockImplementation(async () => ({ activeApplicationId: 'original-application' }));
    const labels = new Set(['AI', 'AI-processing']);
    let found: typeof validPull | null = null;
    let limitCreate = false;
    let limitLabel = false;
    let stop = false;
    let stopAfterLabels = false;
    let failFinalRead = false;
    let boundReadError: Error | undefined;
    let useLocalRetry = false;
    let refuseReceipt = false;
    let refuseProgress = false;
    let terminalTask: { state: string; prResult: object } | null | undefined;
    terminalHistory = undefined;
    let branchSha = saved.commit.commitHash;
    let closeSource = false;
    let creates = 0;
    let agentCalls = 0;
    let lostResponse = false;
    let failCreate: Error | undefined;
    let stopOnReservation = false;
    let stopOnLastBranchRead = false;
    let branchReads = 0;
    const retryAt = Date.now() + 90_000;
    const requested: string[] = [];
    const handoffReasons: Array<string | undefined> = [];
    const completed = mock.fn(async () => undefined);
    const request = async (route: string, args: Record<string, unknown>) => {
        requested.push(route);
        switch (route) {
            case 'GET /repos/{owner}/{repo}/issues/{issue_number}':
                if (stopAfterLabels && !labels.has('AI')) stop = true;
                if (failFinalRead && !labels.has('AI')) throw new Error('injected final transport read failure');
                return { data: { state: closeSource ? 'closed' : 'open', labels: [...labels].map(name => ({ name })) } };
            case 'GET /repos/{owner}/{repo}/pulls': return { data: found ? [found] : [] };
            case 'GET /repos/{owner}/{repo}/pulls/{pull_number}':
                assert.equal(args.pull_number, 41);
                if (boundReadError) throw boundReadError;
                return { data: found };
            case 'GET /repos/{owner}/{repo}/git/ref/{ref}':
                if (++branchReads === 2 && stopOnLastBranchRead) stop = true;
                return { data: { object: { sha: branchSha } } };
            case 'POST /repos/{owner}/{repo}/pulls':
                if (limitCreate) throw new GitHubRateLimitError(retryAt);
                if (failCreate) throw failCreate;
                creates++;
                assert.equal(args.body, saved.request.body);
                assert.equal(args.head, saved.branch);
                assert.equal(args.base, saved.baseBranch);
                found = validPull;
                if (lostResponse) throw new Error('simulated dropped reply');
                return { data: found };
            case 'POST /repos/{owner}/{repo}/issues/{issue_number}/labels':
                if (limitLabel) throw new GitHubRateLimitError(retryAt);
                for (const label of args.labels as string[]) labels.add(label);
                return { data: {} };
            case 'DELETE /repos/{owner}/{repo}/issues/{issue_number}/labels/{name}':
                labels.delete(String(args.name));
                return { data: {} };
            default: assert.fail(`unexpected synthetic request: ${route}`);
        }
    };
    const job = {
        id: 'existing', data: { repoOwner: 'owner', repoName: 'repo', number: 17 },
        updateData: async (data: object) => {
            if (stopOnReservation && (data as { issuePublication?: IssuePublicationCheckpoint }).issuePublication?.unboundCreateRecovery === 'lookup_only') stop = true;
            if (refuseReceipt) { refuseReceipt = false; throw new Error('injected PR receipt persistence refusal'); }
            job.data = data as typeof job.data; snapshots.push(data);
        },
        updateProgress: async () => { if (refuseProgress) throw new Error('injected progress write refusal'); },
    };
    const ctx = {
        issueRef: { ...job.data, durableTriggerEventId: 'original-application' }, taskId: saved.taskId, correlatedLogger: logger, AI_PRIMARY_TAG: 'AI',
        AI_PROCESSING_TAG: 'AI-processing', AI_DONE_TAG: 'AI-done', modelName: 'mock',
        stateManager: {
            getTaskState: async () => terminalTask !== undefined ? terminalTask : ({
                taskId: saved.taskId, state: stop ? 'cancelled' : 'claude_execution',
                terminalReason: stop ? 'cancelled_by_user' : undefined,
                issueRef: { number: 17, repoOwner: 'owner', repoName: 'repo', processingLabelPending: false },
            }),
            updateTaskStateIfCurrent: async () => undefined,
            markTaskCancelled: completed,
        },
        lifecycle: {
            startWork: () => { agentCalls++; assert.fail('must not launch the agent'); },
            waitForRateLimit: async (next: object, when: number, reason?: string) => { handoffReasons.push(reason); snapshots.push(next); if (useLocalRetry) assert.ok(when >= Date.now() + 55_000); else assert.equal(when, retryAt); },
        },
    };
    const api = { request: request as never };
    auth.mock.mockImplementation(async () => api);
    const run = (savedCheckpoint = saved) => resumeIssuePublication(job as never, ctx as never, savedCheckpoint, async (_ctx, source) =>
        stop ? { status: 'cancelled', reason: 'cancelled_by_user' }
            : source.data.state === 'closed' ? { status: 'cancelled', reason: 'cancelled_issue_closed' }
            : !source.data.labels.some(label => label.name === 'AI' || label.name === 'AI-done') ? { status: 'cancelled', reason: 'cancelled_label_removed' } : null,
    );
    return {
        run, api, labels, requested, retryAt, handoffReasons, counts: () => ({ creates, agentCalls }),
        limitCreate: (value: boolean) => { limitCreate = value; }, limitLabel: (value: boolean) => { limitLabel = value; },
        changeBranch: (sha: string) => { branchSha = sha; }, setPull: (pull: typeof validPull) => { found = pull; },
        closeIssue: () => { closeSource = true; }, stopTask: () => { stop = true; }, dropReply: () => { lostResponse = true; },
        stopOnReservation: () => { stopOnReservation = true; },
        stopOnLastBranchRead: () => { stopOnLastBranchRead = true; },
        failRetryCreate: (failure: Error) => { useLocalRetry = true; failCreate = failure; },
        failBoundRead: (error?: Error) => { useLocalRetry = true; boundReadError = error; },
        failReadAfterSettle: () => { failFinalRead = true; },
        missProgress: () => { refuseProgress = true; },
        missReceipt: () => { useLocalRetry = true; refuseReceipt = true; },
        missPromotion: () => { useLocalRetry = true; promoteDrain.mock.mockImplementationOnce(async () => { throw new Error('simulated Redis write refusal'); }); },
        stopAfterSettle: () => { stopAfterLabels = true; },
        terminal: (task: { state: string; prResult: object } | null) => { terminalTask = task; },
    };
}

test('repeated cooldown defers only the existing publication; successful retry completes the same task and releases labels', async () => {
    snapshots.length = 0;
    markTaskComplete.mock.resetCalls();
    const f = fixture();
    f.limitCreate(true);
    assert.equal((await f.run()).status, 'requeued');
    assert.deepEqual([...f.labels], ['AI', 'AI-processing']);
    const first = (snapshots.at(-1) as { issuePublication: IssuePublicationCheckpoint }).issuePublication;
    assert.equal(first.taskId, saved.taskId);
    assert.equal(first.retryAt, f.retryAt);
    assert.equal(first.commit.commitHash, saved.commit.commitHash);
    f.limitCreate(false);
    assert.equal((await f.run(first)).status, 'complete_with_pr');
    assert.deepEqual(f.counts(), { creates: 1, agentCalls: 0 });
    assert.deepEqual([...f.labels], ['AI-done']);
    assert.equal(markTaskComplete.mock.callCount(), 1);
});

test('PR confirmed before a second cooldown is reused rather than being opened again', async () => {
    snapshots.length = 0;
    const f = fixture();
    f.limitLabel(true);
    assert.equal((await f.run()).status, 'requeued');
    const retry = (snapshots.at(-1) as { issuePublication: IssuePublicationCheckpoint }).issuePublication;
    assert.equal(retry.pullRequestNumber, 41);
    f.limitLabel(false);
    assert.equal((await f.run(retry)).status, 'complete_with_pr');
    assert.deepEqual(f.counts(), { creates: 1, agentCalls: 0 });
});

test('a bound PR remains the published result after its head advances and its body marker is removed', async () => {
    snapshots.length = 0;
    const f = fixture();
    f.limitLabel(true);
    assert.equal((await f.run()).status, 'requeued');
    const pending = (snapshots.at(-1) as { issuePublication: IssuePublicationCheckpoint }).issuePublication;
    assert.equal(pending.pullRequestNumber, 41);
    f.limitLabel(false);
    f.changeBranch('b'.repeat(40));
    f.setPull({ ...validPull, head: { ...validPull.head, sha: 'b'.repeat(40) }, body: 'Edited PR description' });
    f.requested.length = 0;
    assert.deepEqual(await f.run(pending), {
        status: 'complete_with_pr', reason: 'complete_with_pr:41', pullRequestNumber: 41, commit: saved.commit.commitHash,
    });
    assert.ok(!f.requested.includes('GET /repos/{owner}/{repo}/pulls') && !f.requested.includes('GET /repos/{owner}/{repo}/git/ref/{ref}'));
    assert.deepEqual(f.counts(), { creates: 1, agentCalls: 0 });
    assert.deepEqual([...f.labels], ['AI-done']);
});

test('a failed bound PR read defers its receipt and never touches labels before verification', async () => {
    snapshots.length = 0;
    const f = fixture();
    f.setPull(validPull);
    f.failBoundRead(Object.assign(new Error('temporary GitHub read failure'), { status: 503 }));
    const completionCount = markTaskComplete.mock.callCount();
    const held = await f.run({ ...saved, pullRequestNumber: 41 });
    assert.equal(held.status, 'requeued');
    assert.equal(held.reason, 'publication_verification_pending');
    assert.equal(held.pullRequestNumber, 41);
    assert.deepEqual(f.handoffReasons, ['publication_verification_pending']);
    assert.equal(markTaskComplete.mock.callCount(), completionCount);
    assert.deepEqual([...f.labels], ['AI', 'AI-processing']);
    assert.ok(!f.requested.some(route => /^(?:POST|PATCH|DELETE)/.test(route)));
    const pending = (snapshots.at(-1) as { issuePublication: IssuePublicationCheckpoint }).issuePublication;
    assert.equal(pending.pullRequestNumber, 41);
    f.failBoundRead();
    assert.equal((await f.run(pending)).reason, 'complete_with_pr:41');
    assert.deepEqual(f.counts(), { creates: 0, agentCalls: 0 });
});

test('a permanent bound PR mismatch finalizes the original receipt once without touching GitHub', async () => {
    const pending = { ...saved, pullRequestNumber: 41 };
    const mismatches = [
        { ...validPull, number: 42 },
        { ...validPull, head: { ...validPull.head, ref: 'other' } },
        { ...validPull, head: { ...validPull.head, repo: { full_name: 'owner/fork' } } },
        { ...validPull, base: { ...validPull.base, ref: 'other' } },
        { ...validPull, base: { ...validPull.base, repo: { full_name: 'owner/other' } } },
    ];
    for (const mismatch of mismatches) {
        const f = fixture();
        f.setPull(mismatch);
        assert.equal((await f.run(pending)).reason, 'partial_with_pr:41');
        assert.deepEqual(f.handoffReasons, []);
        assert.ok(!f.requested.some(route => /^(?:POST|PATCH|DELETE)/.test(route)));
        const last = markTaskComplete.mock.calls.at(-1)?.arguments[0] as { postProcessingResult: { pr: { number: number }; publicationHold: string } };
        assert.equal(last.postProcessingResult.pr.number, 41);
        assert.match(last.postProcessingResult.publicationHold, /Check the PR and issue labels/);
    }
});

test('closing the exact bound PR still withdraws with its recorded receipt, even after edits', async () => {
    const f = fixture();
    f.setPull({ ...validPull, head: { ...validPull.head, sha: 'b'.repeat(40) }, body: 'Edited PR description', state: 'closed' });
    assert.deepEqual(await f.run({ ...saved, pullRequestNumber: 41 }), {
        status: 'cancelled', reason: 'cancelled_pr_closed', pullRequestNumber: 41, commit: saved.commit.commitHash,
    });
    assert.deepEqual(f.counts(), { creates: 0, agentCalls: 0 });
});

test('transient bound verification has a finite budget carried only in the persisted receipt', async () => {
    let pending: IssuePublicationCheckpoint & { pullRequestNumber: number } = { ...saved, pullRequestNumber: 41 };
    for (let attempt = 1; attempt <= 3; attempt++) {
        const f = fixture(); // A new worker has no local retry counter.
        f.failBoundRead(Object.assign(new Error('GitHub returned an ambiguous 404'), { status: 404 }));
        const result = await f.run(pending);
        assert.equal(result.pullRequestNumber, 41);
        assert.ok(!f.requested.some(route => /^(?:POST|PATCH|DELETE)/.test(route)));
        if (attempt === 3) {
            assert.equal(result.reason, 'partial_with_pr:41');
            assert.deepEqual(f.handoffReasons, []);
            break;
        }
        assert.equal(result.reason, 'publication_verification_pending');
        assert.deepEqual(f.handoffReasons, ['publication_verification_pending']);
        pending = (snapshots.at(-1) as { issuePublication: typeof pending }).issuePublication;
        assert.equal(pending.pullRequestNumber, 41);
        assert.equal(pending.boundVerificationFailures, attempt);
    }
});

test('verified bound identity clears a retry counter before handing off later label cooldown', async () => {
    const f = fixture();
    f.setPull(validPull);
    f.limitLabel(true);
    assert.equal((await f.run({ ...saved, pullRequestNumber: 41, boundVerificationFailures: 2 })).reason, 'github_publication_rate_limit');
    const pending = (snapshots.at(-1) as { issuePublication: IssuePublicationCheckpoint }).issuePublication;
    assert.equal(pending.pullRequestNumber, 41);
    assert.equal(pending.boundVerificationFailures, undefined);
});

test('a local partial-publication terminal receipt remains authoritative after restart', async () => {
    const f = fixture();
    f.terminal(null);
    terminalHistory = { state: 'completed', metadata: JSON.stringify({ prResult: {
        status: 'partial_with_pr', prCreated: true, prNumber: 41, prUrl: validPull.html_url, commitResult: saved.commit,
        publicationHold: 'PR #41 was published; check the PR and issue labels.',
    } }) };
    assert.equal((await f.run({ ...saved, pullRequestNumber: 41 })).reason, 'partial_with_pr:41');
    assert.deepEqual(f.requested, []);
});

test('an already-recorded Stop takes precedence over any bound verification and preserves the PR', async () => {
    const f = fixture();
    f.stopTask();
    const completionCount = markTaskComplete.mock.callCount();
    assert.deepEqual(await f.run({ ...saved, pullRequestNumber: 41, boundVerificationFailures: 2 }), {
        status: 'cancelled', reason: 'cancelled_by_user', pullRequestNumber: 41, commit: saved.commit.commitHash,
    });
    assert.deepEqual(f.requested, []);
    assert.deepEqual(f.handoffReasons, []);
    assert.equal(markTaskComplete.mock.callCount(), completionCount);
});

test('ambiguous successful POST reconciles the exact marked PR', async () => {
    const f = fixture();
    f.dropReply();
    assert.equal((await f.run()).pullRequestNumber, 41);
    assert.deepEqual(f.counts(), { creates: 1, agentCalls: 0 });
});

test('changed branch and unrelated PR never create, label, or retarget another writer’s PR', async () => {
    const f = fixture();
    f.changeBranch('b'.repeat(40));
    await assert.rejects(replayPendingPullRequest(f.api, saved, { owner: 'owner', repo: 'repo', beforeWrite: async () => {}, prepareBase: async () => {} }), /no longer points/);
    f.setPull({ ...validPull, body: 'Not this task' });
    await assert.rejects(replayPendingPullRequest(f.api, saved, { owner: 'owner', repo: 'repo', beforeWrite: async () => {}, prepareBase: async () => {} }), /duplicate/);
    assert.deepEqual(f.counts(), { creates: 0, agentCalls: 0 });
    assert.ok(!f.requested.some(route => /^(?:POST|PATCH|DELETE)/.test(route)));
});

test('cancelled task, closed issue, and manually closed PR do not publish', async () => {
    const stopped = fixture();
    stopped.stopTask();
    assert.equal((await stopped.run()).reason, 'cancelled_by_user');
    assert.deepEqual(stopped.requested, []);
    const closedIssue = fixture();
    closedIssue.closeIssue();
    assert.equal((await closedIssue.run()).reason, 'cancelled_issue_closed');
    const withdrawn = fixture();
    withdrawn.labels.delete('AI');
    assert.equal((await withdrawn.run()).reason, 'cancelled_label_removed');
    assert.equal(withdrawn.counts().creates, 0);
    const closedPR = fixture();
    closedPR.setPull({ ...validPull, state: 'closed' });
    assert.equal((await closedPR.run()).reason, 'cancelled_pr_closed');
    assert.equal(closedPR.counts().creates, 0);
    assert.ok(!closedPR.labels.has('AI-processing'));
});


test('a fresh same-name trigger receipt is not the held implementation’s request', async () => {
    const f = fixture();
    applicationEvidence.mock.mockImplementation(async () => ({ activeApplicationId: 'new-application' }));
    assert.equal((await f.run()).reason, 'intent_not_current');
    assert.deepEqual(f.counts(), { creates: 0, agentCalls: 0 });
    assert.deepEqual([...f.labels], ['AI', 'AI-processing']);
    assert.ok(!f.requested.some(route => /^(?:POST|PATCH|DELETE)/.test(route)));
});


test('Stop after the PR and mandatory labels were written does not turn the request into success', async () => {
    const f = fixture();
    f.stopAfterSettle();
    const assignmentCount = assignPR.mock.callCount();
    const completionCount = markTaskComplete.mock.callCount();
    const result = await f.run();
    assert.equal(result.status, 'cancelled');
    assert.equal(result.reason, 'cancelled_by_user');
    assert.equal(result.pullRequestNumber, 41, 'report the publication that already landed');
    assert.equal(assignPR.mock.callCount(), assignmentCount);
    assert.equal(markTaskComplete.mock.callCount(), completionCount);
    assert.deepEqual(f.counts(), { creates: 1, agentCalls: 0 });
});

test('terminal task history is authoritative even when the secondary PR projection was lost', async () => {
    const f = fixture();
    f.terminal(null); // Redis can have been lost during restart.
    const receipt = {
        status: 'complete_with_pr', prCreated: true, prNumber: 41, prUrl: validPull.html_url, commitResult: saved.commit,
    };
    terminalHistory = { state: 'completed', metadata: JSON.stringify({ prResult: receipt }) };
    assert.deepEqual(await f.run({ ...saved, pullRequestNumber: 41 }), {
        status: 'complete_with_pr', reason: 'complete_with_pr:41', pullRequestNumber: 41, commit: saved.commit.commitHash,
    });
    assert.deepEqual(f.requested, []);
});

test('resume preserves both shapes of an exact terminal partial PR; an unrelated receipt is refused', async () => {
    const f = fixture();
    const receipt = { prCreated: true, prNumber: 41, prUrl: validPull.html_url, commitResult: saved.commit };
    const failed = { ...saved, outcome: { ...saved.outcome, success: false } };
    f.terminal({ state: 'failed', prResult: { ...receipt, status: 'claude_processing_failed' } });
    assert.equal((await f.run(failed)).reason, 'partial_with_pr:41');
    f.terminal({ state: 'completed', prResult: { ...receipt, status: 'partial_with_pr' } });
    assert.equal((await f.run({ ...failed, outcome: { ...failed.outcome, terminationReason: 'timeout' } })).reason, 'partial_with_pr:41');
    f.terminal({ state: 'failed', prResult: { ...receipt, status: 'claude_processing_failed', prUrl: 'https://github.com/owner/other/pull/41' } });
    await assert.rejects(() => f.run(failed), /no active originating task/);
    assert.deepEqual(f.requested, []);
});


test('a Redis drain promotion failure leaves the exact PR and late updates owed until retry', async () => {
    snapshots.length = 0;
    const f = fixture();
    f.missPromotion();
    assert.equal((await f.run()).status, 'requeued');
    assert.deepEqual([...f.labels], ['AI', 'AI-processing']);
    const retained = (snapshots.at(-1) as { issuePublication: IssuePublicationCheckpoint }).issuePublication;
    assert.equal(retained.pullRequestNumber, 41);
    assert.equal((await f.run(retained)).status, 'complete_with_pr');
    assert.deepEqual(f.counts(), { creates: 1, agentCalls: 0 });
});

test('a generic final source read failure only suppresses optional work on an already-confirmed PR', async () => {
    const f = fixture();
    f.failReadAfterSettle();
    const optionalCalls = assignPR.mock.callCount();
    assert.equal((await f.run()).status, 'complete_with_pr');
    assert.equal(assignPR.mock.callCount(), optionalCalls);
    assert.deepEqual(f.counts(), { creates: 1, agentCalls: 0 });
});


test('resumed PR receipt persistence refusal cannot fall through to labels or terminal success', async () => {
    snapshots.length = 0;
    const f = fixture();
    f.missReceipt();
    const previousPromotions = promoteDrain.mock.callCount();
    assert.equal((await f.run()).status, 'requeued');
    assert.equal(promoteDrain.mock.callCount(), previousPromotions);
    assert.deepEqual([...f.labels], ['AI', 'AI-processing']);
    const retained = (snapshots.at(-1) as { issuePublication: IssuePublicationCheckpoint }).issuePublication;
    assert.equal(retained.pullRequestNumber, 41);
    assert.equal((await f.run(retained)).status, 'complete_with_pr');
    assert.equal(promoteDrain.mock.callCount(), previousPromotions + 1);
    assert.deepEqual(f.counts(), { creates: 1, agentCalls: 0 });
});


test('durable hard cancellation overrides a stale active Redis task mirror before contacting GitHub', async () => {
    const f = fixture();
    terminalHistory = { state: 'cancelled', metadata: JSON.stringify({ terminalReason: 'cancelled_by_user' }) };
    assert.equal((await f.run()).reason, 'cancelled_by_user');
    assert.deepEqual(f.requested, []);
    assert.deepEqual(f.counts(), { creates: 0, agentCalls: 0 });
});


test('progress failure after terminal publication does not discard an exact PR receipt', async () => {
    const f = fixture();
    f.missProgress();
    assert.equal((await f.run()).reason, 'complete_with_pr:41');
    assert.deepEqual(f.counts(), { creates: 1, agentCalls: 0 });
});


const firstCreateUncertain: IssuePublicationCheckpoint = { ...saved, unboundCreateRecovery: 'retry_once' };
const createRoute = 'POST /repos/{owner}/{repo}/pulls';
const lookupRoute = 'GET /repos/{owner}/{repo}/pulls';

function lastSaved(): IssuePublicationCheckpoint {
    return (snapshots.at(-1) as { issuePublication: IssuePublicationCheckpoint }).issuePublication;
}

test('the first transient create gets one rechecked publication attempt with the original request', async () => {
    snapshots.length = 0;
    const f = fixture();
    assert.equal((await f.run(firstCreateUncertain)).status, 'complete_with_pr');
    const [reserved, bound] = snapshots.map(item => (item as { issuePublication: IssuePublicationCheckpoint }).issuePublication);
    assert.deepEqual(reserved, { ...firstCreateUncertain, unboundCreateRecovery: 'lookup_only' });
    assert.equal(bound.pullRequestNumber, 41);
    assert.equal(bound.unboundCreateRecovery, undefined);
    assert.ok(f.requested.indexOf(lookupRoute) < f.requested.indexOf(createRoute));
    assert.deepEqual(f.counts(), { creates: 1, agentCalls: 0 });
});

test('if the first 502 actually created the marked PR, deferred publication binds it without a second create', async () => {
    snapshots.length = 0;
    const f = fixture();
    f.setPull(validPull);
    assert.equal((await f.run(firstCreateUncertain)).status, 'complete_with_pr');
    assert.equal(lastSaved().pullRequestNumber, 41);
    assert.ok(!f.requested.includes(createRoute));
    assert.deepEqual(f.counts(), { creates: 0, agentCalls: 0 });
});

for (const lateReceipt of [false, true]) {
    test(`a lost retry response permits a final exact lookup, not another create (late receipt: ${lateReceipt})`, async () => {
        snapshots.length = 0;
        const f = fixture();
        f.failRetryCreate(Object.assign(new Error('socket reset'), { code: 'ECONNRESET' }));
        const deferred = await f.run(firstCreateUncertain);
        assert.equal(deferred.status, 'requeued');
        assert.equal(deferred.reason, 'publication_create_pending');
        assert.deepEqual([...f.labels], ['AI', 'AI-processing']);
        const held = lastSaved();
        assert.equal(held.unboundCreateRecovery, 'lookup_only');
        assert.deepEqual(held.request, saved.request);
        assert.deepEqual(f.handoffReasons, ['publication_create_pending']);
        if (lateReceipt) f.setPull(validPull);
        assert.equal((await f.run(held)).status, lateReceipt ? 'complete_with_pr' : 'publication_failed');
        assert.equal(f.requested.filter(route => route === createRoute).length, 1);
        assert.deepEqual(f.counts(), { creates: 0, agentCalls: 0 });
    });
}

test('Stop after the durable retry reservation wins before the second create', async () => {
    snapshots.length = 0;
    const f = fixture();
    f.stopOnReservation();
    assert.equal((await f.run(firstCreateUncertain)).status, 'cancelled');
    assert.equal(lastSaved().unboundCreateRecovery, 'lookup_only');
    assert.ok(!f.requested.includes(createRoute));
    assert.deepEqual([...f.labels], ['AI', 'AI-processing']);
});


test('a definitive rate limit on the reserved retry preserves replay after the window without losing the receipt', async () => {
    snapshots.length = 0;
    const f = fixture();
    f.limitCreate(true);
    assert.deepEqual(await f.run(firstCreateUncertain), { status: 'requeued', reason: 'publication_create_pending' });
    const stillRetryable = lastSaved();
    assert.equal(stillRetryable.unboundCreateRecovery, 'retry_once');
    assert.equal(stillRetryable.retryAt, f.retryAt);
    assert.deepEqual(stillRetryable.request, saved.request);
    f.limitCreate(false);
    assert.equal((await f.run(stillRetryable)).status, 'complete_with_pr');
    assert.deepEqual(f.counts(), { creates: 1, agentCalls: 0 });
});


test('Stop during the final GitHub branch lookup wins before the reserved create', async () => {
    snapshots.length = 0;
    const f = fixture();
    f.stopOnLastBranchRead();
    assert.equal((await f.run(firstCreateUncertain)).status, 'cancelled');
    assert.equal(lastSaved().unboundCreateRecovery, 'lookup_only');
    assert.equal(f.requested.filter(route => route === 'GET /repos/{owner}/{repo}/git/ref/{ref}').length, 2);
    assert.ok(!f.requested.includes(createRoute));
    assert.deepEqual([...f.labels], ['AI', 'AI-processing']);
});


test('restart before a first response still reserves one replay and cannot issue further creates', async () => {
    snapshots.length = 0;
    const f = fixture();
    f.failRetryCreate(Object.assign(new Error('retry response lost'), { status: 502 }));
    // This is the serialized snapshot retained before the initial outgoing POST.
    const orphaned = JSON.parse(JSON.stringify({ ...saved, retryAt: 0, unboundCreateRecovery: 'initial_unbound' }));
    assert.equal((await f.run(orphaned)).reason, 'publication_create_pending');
    const pending = lastSaved();
    assert.equal(pending.unboundCreateRecovery, 'lookup_only');
    assert.equal((await f.run(pending)).status, 'publication_failed');
    assert.equal(f.requested.filter(route => route === createRoute).length, 1);
});
