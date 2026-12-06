import assert from 'node:assert/strict';
import { beforeEach, mock, test } from 'node:test';

/**
 * A completed epic whose finalization policy is `review` or `merge` gets the same system
 * `/ultrafix` command an implementation PR gets, posted once on the epic PR: an active loop,
 * a command already posted (found by its hidden marker) or a concurrent start leave it alone.
 */
const posted: Array<{ issue_number: number; body: string }> = [];
let existingComments: Array<{ id?: number; body: string; user: { type: string; login?: string } }> = [];
let failPost = false;
/** Runs while the comment POST is in flight, before GitHub answers (a user pausing the plan, say). */
let duringPost: (() => void) | null = null;
let failProcessing = false;
/** Runs in place of the comment handler for one dispatch (another delivery of the comment that got there first). */
let processingOverride: ((payload: { comment: { id: number; body: string } }) => Promise<unknown>) | null = null;
const processCommentEvent = mock.fn(async (payload: { comment: { id: number; body: string } }) => {
    if (failProcessing) throw new Error('process stopped');
    if (processingOverride) return processingOverride(payload);
    return { status: 'accepted' };
});

await mock.module('@propr/core', {
    namedExports: {
        getEpicExecutionQueue: mock.fn(async () => null),
        getBotUsername: () => 'propr-dev[bot]',
        getFollowupKeywords: () => [],
        findIssueSubmission: mock.fn(async () => undefined),
        findPlanIssueByRepoAndNumber: mock.fn(async () => undefined),
        gateAutoMergeArming: mock.fn(async () => ({ arm: false })),
        generateCompletionComment: mock.fn(async () => 'Completed.'),
        getAuthenticatedOctokit: mock.fn(async () => ({
            request: async (_route: string, body: { issue_number: number; body: string }) => {
                if (failPost) throw new Error('GitHub unavailable');
                duringPost?.();
                posted.push({ issue_number: body.issue_number, body: body.body });
                existingComments.push({ id: posted.length, body: body.body, user: { type: 'Bot', login: 'propr-dev[bot]' } });
                return { data: { id: posted.length, user: { login: 'propr-dev[bot]' } } };
            },
            paginate: async () => [...existingComments],
        })),
        linkPRToPlanIssue: mock.fn(async () => undefined),
        processCommentEvent,
        getPrimaryProcessingLabels: mock.fn(() => ['AI']),
        safeUpdateLabels: mock.fn(async () => ({ success: true, removed: [], added: [], errors: [] })),
        updatePlanIssueStatus: mock.fn(async () => true),
        PlanIssueStatus: { MERGED: 'merged' },
        getPlanIssuesByDraft: mock.fn(async () => []),
        db: mock.fn(() => { throw new Error('No database access expected'); }),
        logger: { withCorrelation: () => ({ info() {}, warn() {}, error() {}, debug() {} }) },
    },
});
await mock.module('../src/github/autoMergeOperations.js', { namedExports: { enableAutoMerge: mock.fn(async () => ({ success: true })) } });
await mock.module('../src/jobs/issueJob/config.js', { namedExports: { redisClient: {} } });

const { startEpicPRUltrafix, epicPRUltrafixMarker, epicPRUltrafixDispatchedKey, EPIC_PR_ULTRAFIX_REASON } = await import('../src/jobs/epicPrUltrafix.js');
const { getUltrafixStateKey } = await import('../src/jobs/ultrafixOrchestrationService.js');
const { epicPRUltrafixCommandKey } = await import('@propr/shared');

function fakeRedis() {
    const store = new Map<string, string>();
    return {
        store,
        get: async (key: string) => store.get(key) ?? null,
        set: async (key: string, value: string, ...args: unknown[]) => {
            if (args.includes('NX') && store.has(key)) return null;
            store.set(key, value);
            return 'OK';
        },
        del: async (key: string) => Number(store.delete(key)),
    };
}

const log = { info() {}, warn() {}, error() {}, debug() {} } as never;
const request = { owner: 'acme', repo: 'repo', prNumber: 77, draftId: 'draft-1', goal: null, maxCycles: null };
let redis: ReturnType<typeof fakeRedis>;

beforeEach(() => {
    posted.length = 0;
    existingComments = [];
    failPost = false;
    duringPost = null;
    failProcessing = false;
    processingOverride = null;
    processCommentEvent.mock.resetCalls();
    redis = fakeRedis();
});

const start = (overrides: Partial<typeof request> = {}) =>
    startEpicPRUltrafix({ ...request, ...overrides }, { redis: redis as never, log });

test('the epic PR gets one system /ultrafix command, with the finalization-policy line and a hidden marker', async () => {
    assert.equal(await start(), 'started');
    assert.equal(posted.length, 1);
    assert.equal(posted[0].issue_number, 77);
    assert.equal(posted[0].body,
        `/ultrafix\n${EPIC_PR_ULTRAFIX_REASON}\n\n${epicPRUltrafixMarker('draft-1', 77)}`);
    // The loop starts from the command; the marker never reaches its instructions.
    assert.equal(processCommentEvent.mock.callCount(), 1);
    assert.equal(processCommentEvent.mock.calls[0].arguments[0].comment.body, `/ultrafix\n${EPIC_PR_ULTRAFIX_REASON}`);
});

test('the command carries the plan goal and cycle limit when the plan has them', async () => {
    assert.equal(await start({ goal: 9, maxCycles: 4 }), 'started');
    assert.match(posted[0].body, /^\/ultrafix goal=9 max=4\n/);
});

test('a repeated finalization posts the command once', async () => {
    assert.equal(await start(), 'started');
    assert.equal(await start(), 'already_requested');
    // After the start claim expires (a restart, a redelivered webhook), the dispatched record still holds.
    redis.store.delete(`epic-pr-ultrafix:acme/repo#77:draft-1`);
    assert.equal(await start(), 'already_requested');
    assert.equal(posted.length, 1);
    assert.equal(processCommentEvent.mock.callCount(), 1);
});

test('concurrent finalizations post the command once', async () => {
    const outcomes = await Promise.all([start(), start(), start()]);
    // The losers cannot tell a claim holder that will dispatch from one that stops: they stay owed.
    assert.deepEqual(outcomes.sort(), ['pending', 'pending', 'started']);
    assert.equal(posted.length, 1);
    // Once the holder recorded its dispatch, a later finalization confirms it.
    assert.equal(await start(), 'already_requested');
});

test('a claim held by an attempt that stopped before posting keeps the start owed, and it starts after the claim expires', async () => {
    redis.store.set('epic-pr-ultrafix:acme/repo#77:draft-1', String(Date.now()));
    assert.equal(await start(), 'pending');
    assert.deepEqual(posted, []);
    // The claim expires: the owed finalization starts the loop.
    redis.store.delete('epic-pr-ultrafix:acme/repo#77:draft-1');
    assert.equal(await start(), 'started');
    assert.equal(posted.length, 1);
});

test('a finalizer that loses authority during the comment lookup posts nothing and releases its claim', async () => {
    let authorized = true;
    const listComments = async () => { authorized = false; return [...existingComments]; };
    const run = () => startEpicPRUltrafix({ ...request, canStart: async () => authorized },
        { redis: redis as never, log, listComments });
    assert.equal(await run(), 'deferred');
    assert.deepEqual(posted, []);
    assert.equal(processCommentEvent.mock.callCount(), 0);
    assert.equal(redis.store.has('epic-pr-ultrafix:acme/repo#77:draft-1'), false);
    assert.equal(redis.store.get(epicPRUltrafixDispatchedKey('acme', 'repo', 77, 'draft-1')), undefined);
    // Resumed: the owed finalization starts it.
    assert.equal(await startEpicPRUltrafix({ ...request, canStart: async () => true }, { redis: redis as never, log }), 'started');
    assert.equal(posted.length, 1);
});

test('a finalizer that loses authority during the lookup does not dispatch an already posted command', async () => {
    existingComments = [{ id: 501, body: `/ultrafix\n${EPIC_PR_ULTRAFIX_REASON}\n\n${epicPRUltrafixMarker('draft-1', 77)}`,
        user: { type: 'Bot', login: 'propr-dev[bot]' } }];
    assert.equal(await startEpicPRUltrafix({ ...request, canStart: async () => false }, { redis: redis as never, log }), 'deferred');
    assert.equal(processCommentEvent.mock.callCount(), 0);
    assert.equal(redis.store.has('epic-pr-ultrafix:acme/repo#77:draft-1'), false);
});

test('a plan paused while the command is being posted keeps the posted command undispatched and the start owed', async () => {
    let authorized = true;
    let registeredDuringPost = false;
    duringPost = () => {
        authorized = false;
        // Registered before the POST: comment intake leaves the command's webhook to finalization.
        registeredDuringPost = redis.store.has(epicPRUltrafixCommandKey('acme', 'repo', 77, 'draft-1'));
    };
    const run = () => startEpicPRUltrafix({ ...request, canStart: async () => authorized }, { redis: redis as never, log });
    assert.equal(await run(), 'deferred');
    assert.equal(registeredDuringPost, true);
    // The command is posted, but the loop is not started from it while the plan is paused.
    assert.equal(posted.length, 1);
    assert.equal(processCommentEvent.mock.callCount(), 0);
    assert.equal(redis.store.has('epic-pr-ultrafix:acme/repo#77:draft-1'), false);
    assert.equal(redis.store.get(epicPRUltrafixDispatchedKey('acme', 'repo', 77, 'draft-1')), undefined);
    // Still paused: the owed finalization runs again and dispatches nothing.
    duringPost = null;
    assert.equal(await run(), 'deferred');
    assert.equal(processCommentEvent.mock.callCount(), 0);
    // Resumed: the owed finalization starts the loop from that same comment, without a second post.
    authorized = true;
    assert.equal(await run(), 'started');
    assert.equal(posted.length, 1);
    assert.equal(processCommentEvent.mock.callCount(), 1);
    assert.equal(processCommentEvent.mock.calls[0].arguments[0].comment.id, 1);
    assert.equal(processCommentEvent.mock.calls[0].arguments[0].comment.body, `/ultrafix\n${EPIC_PR_ULTRAFIX_REASON}`);
    assert.equal(redis.store.get(epicPRUltrafixDispatchedKey('acme', 'repo', 77, 'draft-1')), '1');
});

test('an active Ultrafix loop on the epic PR is left alone', async () => {
    redis.store.set(getUltrafixStateKey('acme', 'repo', 77), JSON.stringify({ active: true, completionStatus: null }));
    assert.equal(await start(), 'loop_active');
    assert.deepEqual(posted, []);
});

test('a finished loop on the epic PR does not count as active', async () => {
    redis.store.set(getUltrafixStateKey('acme', 'repo', 77), JSON.stringify({ active: false, completionStatus: 'succeeded' }));
    assert.equal(await start(), 'started');
});

test('a marker in a comment that is not from a bot does not suppress the start', async () => {
    existingComments = [{ body: epicPRUltrafixMarker('draft-1', 77), user: { type: 'User' } }];
    assert.equal(await start(), 'started');
});

test('a failed post releases the claim so a later finalization can retry', async () => {
    failPost = true;
    await assert.rejects(start(), /GitHub unavailable/);
    failPost = false;
    assert.equal(await start(), 'started');
    assert.equal(posted.length, 1);
});

const marked = () => `/ultrafix\n${EPIC_PR_ULTRAFIX_REASON}\n\n${epicPRUltrafixMarker('draft-1', 77)}`;

test('a command posted but never dispatched (the process stopped) is dispatched from that comment on recovery', async () => {
    // GitHub accepted the comment; the process stopped before the loop was started from it.
    existingComments = [{ id: 501, body: marked(), user: { type: 'Bot', login: 'propr-dev[bot]' } }];
    assert.equal(await start(), 'started');
    assert.deepEqual(posted, []);
    assert.equal(processCommentEvent.mock.callCount(), 1);
    const dispatched = processCommentEvent.mock.calls[0].arguments[0].comment;
    assert.equal(dispatched.id, 501);
    // The marker never becomes loop instructions.
    assert.equal(dispatched.body, `/ultrafix\n${EPIC_PR_ULTRAFIX_REASON}`);
    // Once dispatched, a later finalization (even after its claim expires) starts nothing more.
    redis.store.delete(`epic-pr-ultrafix:acme/repo#77:draft-1`);
    assert.equal(await start(), 'already_requested');
    assert.equal(processCommentEvent.mock.callCount(), 1);
    assert.deepEqual(posted, []);
});

test('a dispatch that fails after posting is retried from the posted comment, without a second post', async () => {
    failProcessing = true;
    await assert.rejects(start(), /process stopped/);
    assert.equal(posted.length, 1);
    assert.equal(redis.store.get(epicPRUltrafixDispatchedKey('acme', 'repo', 77, 'draft-1')), undefined);
    failProcessing = false;
    assert.equal(await start(), 'started');
    assert.equal(posted.length, 1);
    assert.equal(processCommentEvent.mock.callCount(), 2);
    assert.equal(processCommentEvent.mock.calls[1].arguments[0].comment.id, 1);
});

test('a finished loop started from the posted command is not started again when only the dispatch record is missing', async () => {
    existingComments = [{ id: 501, body: marked(), user: { type: 'Bot', login: 'propr-dev[bot]' } }];
    redis.store.set(getUltrafixStateKey('acme', 'repo', 77),
        JSON.stringify({ active: false, completionStatus: 'succeeded', sourceCommentId: 501 }));
    assert.equal(await start(), 'already_requested');
    assert.equal(processCommentEvent.mock.callCount(), 0);
    assert.deepEqual(posted, []);
    assert.ok(redis.store.get(epicPRUltrafixDispatchedKey('acme', 'repo', 77, 'draft-1')));
});

const DUPLICATE = { status: 'ignored', reason: 'duplicate_delivery' };
const dispatchedRecord = () => redis.store.get(epicPRUltrafixDispatchedKey('acme', 'repo', 77, 'draft-1'));

test('a posted command another delivery got to first and then failed keeps the start owed, and recovery starts it', async () => {
    // Another delivery of the comment (an earlier attempt's dispatch still in flight; the webhook is
    // left to finalization) holds its processing claim, so this dispatch is a duplicate delivery; that
    // delivery then fails before starting the loop and releases its claim.
    processingOverride = async () => DUPLICATE;
    assert.equal(await start(), 'pending');
    assert.equal(posted.length, 1);
    assert.equal(dispatchedRecord(), undefined);
    assert.equal(redis.store.has('epic-pr-ultrafix:acme/repo#77:draft-1'), false);
    // The owed finalization runs again: it dispatches from the posted command, without a second post.
    processingOverride = null;
    assert.equal(await start(), 'started');
    assert.equal(posted.length, 1);
    assert.equal(processCommentEvent.mock.callCount(), 2);
    assert.equal(processCommentEvent.mock.calls[1].arguments[0].comment.id, 1);
    assert.equal(dispatchedRecord(), '1');
});

test('a posted command another delivery got to first and started the loop from is recorded as started', async () => {
    processingOverride = async payload => {
        redis.store.set(getUltrafixStateKey('acme', 'repo', 77),
            JSON.stringify({ active: true, completionStatus: null, sourceCommentId: payload.comment.id }));
        return DUPLICATE;
    };
    assert.equal(await start(), 'started');
    assert.equal(dispatchedRecord(), '1');
    assert.equal(posted.length, 1);
});

test('another delivery still in flight that later starts the loop is found by the owed finalization', async () => {
    processingOverride = async () => DUPLICATE;
    assert.equal(await start(), 'pending');
    // That delivery finishes and starts the loop from the command.
    redis.store.set(getUltrafixStateKey('acme', 'repo', 77),
        JSON.stringify({ active: true, completionStatus: null, sourceCommentId: 1 }));
    assert.equal(await start(), 'loop_active');
    assert.equal(posted.length, 1);
});

test('a recovery dispatch ignored as a duplicate delivery without a loop from that comment keeps the start owed', async () => {
    existingComments = [{ id: 501, body: marked(), user: { type: 'Bot', login: 'propr-dev[bot]' } }];
    // A loop from some other command does not confirm this one.
    redis.store.set(getUltrafixStateKey('acme', 'repo', 77),
        JSON.stringify({ active: false, completionStatus: 'succeeded', sourceCommentId: 400 }));
    processingOverride = async () => DUPLICATE;
    assert.equal(await start(), 'pending');
    assert.equal(dispatchedRecord(), undefined);
    assert.deepEqual(posted, []);
    assert.equal(redis.store.has('epic-pr-ultrafix:acme/repo#77:draft-1'), false);
    processingOverride = null;
    assert.equal(await start(), 'started');
    assert.equal(dispatchedRecord(), '501');
    assert.deepEqual(posted, []);
});

test('a command the comment handler refuses (an ignore keyword) is reported as failed, not recorded as started', async () => {
    processingOverride = async () => ({ status: 'ignored', reason: 'ignore_keyword' });
    await assert.rejects(start(), /did not start Ultrafix.*ignored \(ignore_keyword\)/);
    assert.equal(posted.length, 1);
    assert.equal(dispatchedRecord(), undefined);
    assert.equal(redis.store.has('epic-pr-ultrafix:acme/repo#77:draft-1'), false);
    // A later finalization does not report it as already started: it dispatches the posted
    // command again (no second post), and is refused the same way.
    await assert.rejects(start(), /ignore_keyword/);
    assert.equal(posted.length, 1);
    assert.equal(processCommentEvent.mock.callCount(), 2);
    assert.equal(dispatchedRecord(), undefined);
});

test('a recovery dispatch refused by paused intake or the assignment gate records nothing', async () => {
    for (const disposition of [{ status: 'ignored', reason: 'agent_intake_paused' }, { status: 'ignored', reason: 'author_not_assigned' },
        { status: 'blocked', reason: 'user_not_allowed' }]) {
        redis = fakeRedis();
        existingComments = [{ id: 501, body: marked(), user: { type: 'Bot', login: 'propr-dev[bot]' } }];
        processingOverride = async () => disposition;
        await assert.rejects(start(), new RegExp(`\\(${disposition.reason}\\)`));
        assert.equal(dispatchedRecord(), undefined);
        assert.equal(redis.store.has('epic-pr-ultrafix:acme/repo#77:draft-1'), false);
    }
    assert.deepEqual(posted, []);
});

test('a refused dispatch whose loop another delivery of the same comment started is recorded as started', async () => {
    processingOverride = async payload => {
        redis.store.set(getUltrafixStateKey('acme', 'repo', 77),
            JSON.stringify({ active: true, completionStatus: null, sourceCommentId: payload.comment.id }));
        return { status: 'ignored', reason: 'agent_intake_paused' };
    };
    assert.equal(await start(), 'started');
    assert.equal(dispatchedRecord(), '1');
});
