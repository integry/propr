import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { GitHubRateLimitError, createGitHubRateMonitor } from '../packages/core/src/auth/githubRateLimit.ts';
import { createIssueLabelOfferHandler, parseIssueLabelAttempt, type IssueLabelOfferHandler } from '../packages/core/src/intake/routingIssueLabelDeferral.ts';
import { closeConnection } from '../packages/core/src/db/connection.ts';
import type { DetectedIssue } from '../packages/core/src/webhook/webhookHandler.ts';
import type { PaginatedOctokitInstance } from '../packages/core/src/auth/githubAuth.ts';

after(closeConnection);
const now = Date.parse('2026-12-01T10:00:00Z'), retryAt = now + 60_000;
const body = {
    action: 'labeled', installation: { id: 17 }, repository: { id: 121, full_name: 'O/r' },
    issue: { id: 71, number: 12, state: 'open', updated_at: new Date(now - 1000).toISOString(), labels: ['AI'], body: 'old body' },
    sender: { id: 81, login: 'example' }, label: { name: 'AI' },
};
const fresh = {
    id: 71, number: 12, repoOwner: 'o', repoName: 'r', recoveredTriggerEventId: 'event:83',
    triggerAppliedAt: body.issue.updated_at, triggeredById: '81', issueBodySnapshot: { body: 'current body' },
} as DetectedIssue;
const initial: Parameters<IssueLabelOfferHandler>[0] = {
    attempt: 0, installationId: '17', delivery: { installationId: 17, deliveryId: 'delivery-3', repositoryName: 'o/r' },
    payload: body, correlationId: 'fixture',
};
const receipt = {
    installationId: '17', deliveryId: 'delivery-3', repository: 'o/r', repositoryId: 121, issueId: 71, number: 12,
    trigger: 'AI', senderId: '81', observedAt: now - 1000,
};

type Deps = NonNullable<Parameters<typeof createIssueLabelOfferHandler>[0]>;
function fixture(overrides: Partial<Deps> = {}) {
    const admitted: DetectedIssue[] = [];
    const readRepository = async () => ({ data: { id: 121, full_name: 'o/r' } });
    const handle = createIssueLabelOfferHandler({
        now: () => now, prior: async () => null, supported: async () => true, monitored: () => true,
        triggers: async () => ['AI'], authorized: () => true,
        client: async () => ({ request: readRepository }) as unknown as PaginatedOctokitInstance,
        readIssue: async (_client, repository, r) => {
            assert.equal(repository, 'o/r');
            assert.deepEqual([r.observedAt, r.trigger, r.senderId, r.issueId], [now - 1000, 'AI', '81', 71]);
            return fresh;
        },
        admit: async issue => { admitted.push(issue); return { status: 'accepted', billing: { seatConsumed: true } }; },
        ...overrides,
    });
    return { handle, admitted };
}
const clientFails = (error: Error) => async () => ({ request: async () => { throw error; } }) as unknown as PaginatedOctokitInstance;

test('only explicitly versioned offer attempts 0 through 3 are valid', () => {
    for (const attempt of [0, 1, 2, 3]) assert.equal(parseIssueLabelAttempt({ version: 1, attempt }), attempt);
    for (const v of [null, 1, {}, { version: 2, attempt: 1 }, { version: 1, attempt: -1 }, { version: 1, attempt: 4 }, { version: 1, attempt: '0' }]) {
        assert.equal(parseIssueLabelAttempt(v), undefined);
    }
});

test('first read may hit a new 429; only future installation-bound typed limits request a retry', async t => {
    t.mock.timers.enable({ apis: ['Date'], now });
    const monitor = createGitHubRateMonitor('17');
    type Wrapped = (request: () => Promise<unknown>, options: { url: string }) => Promise<unknown>;
    let wrapped!: Wrapped;
    monitor.attach({ hook: { wrap: (_: string, handler: Wrapped) => { wrapped = handler; } } } as never);
    let at = 0;
    try {
        await wrapped(async () => { throw Object.assign(new Error('synthetic limit'), { status: 429, response: { headers: { 'retry-after': '30' } } }); }, { url: '/repos/o/r' });
        assert.fail('rate monitor should convert provider deferral');
    } catch (error) {
        assert.ok(error instanceof GitHubRateLimitError);
        assert.equal(error.installationId, '17');
        at = error.retryAt;
        const { handle, admitted } = fixture({ client: clientFails(error) });
        assert.deepEqual(await handle(initial), { retryAtMs: at });
        assert.deepEqual(await handle({ ...initial, attempt: 3 }), { disposition: { status: 'blocked', reason: 'issue_label_deferral_exhausted' } });
        assert.equal(admitted.length, 0);
    }
    assert.ok(at > now);
    await assert.rejects(fixture({ client: clientFails(new Error('GitHub API work deferred')) }).handle(initial), /evidence read failed/);
    for (const error of [new GitHubRateLimitError(retryAt), new GitHubRateLimitError(retryAt, undefined, '18'),
        new GitHubRateLimitError(now, undefined, '17')]) {
        const { handle } = fixture({ client: clientFails(error) });
        assert.deepEqual(await handle(initial), { disposition: { status: 'blocked', reason: 'issue_label_evidence_unavailable' } });
    }
});

test('legacy transport stays external to this handler; an eligible original can go live only with the checked delivery identity', async () => {
    const { handle, admitted } = fixture({ readIssue: async () => assert.fail('not a retry') });
    assert.deepEqual(await handle(initial), { live: true, binding: receipt });
    assert.equal(admitted.length, 0);
});
test('retries use the current authorized issue and timestamp, not the historical webhook body', async () => {
    const { handle, admitted } = fixture();
    assert.deepEqual(await handle({ ...initial, attempt: 1 }), { disposition: { status: 'accepted', billing: { seatConsumed: true } } });
    assert.deepEqual(admitted, [{ ...fresh, connectLabelReceipt: receipt }]);
    for (const outcome of ['discard', 'retry'] as const) {
        const denied = fixture({ readIssue: async () => outcome });
        assert.equal('live' in await denied.handle({ ...initial, attempt: 1 }), false);
        assert.equal(denied.admitted.length, 0);
    }
});
test('a late typed admission error can never request a second reservation', async () => {
    const cooldown = new GitHubRateLimitError(retryAt, undefined, '17');
    const { handle } = fixture({ admit: async () => { throw cooldown; } });
    await assert.rejects(handle({ ...initial, attempt: 1 }), e => e === cooldown);
});
test('a committed receipt wins even after withdrawal; mismatched installation or repository never reads one', async () => {
    const prior = { status: 'accepted', billing: { seatConsumed: true } } as const;
    const { handle } = fixture({ prior: async binding => { assert.deepEqual(binding, receipt); return prior; },
        monitored: () => false, readIssue: async () => assert.fail('no fresh admission after the prior ACK') });
    assert.deepEqual(await handle({ ...initial, attempt: 2 }), { disposition: prior });
    for (const delivery of [{ ...initial.delivery, installationId: 18 }, { ...initial.delivery, repositoryName: 'o/other' }]) {
        assert.deepEqual(await handle({ ...initial, delivery }), { disposition: { status: 'ignored', reason: 'invalid_issue_label_identity' } });
    }
});
test('repo name reuse, lost scope, actor, and unsupported admission never queue', async () => {
    for (const overrides of [
        { client: async () => ({ request: async () => ({ data: { id: 999, full_name: 'O/r' } }) }) as unknown as PaginatedOctokitInstance },
        { authorized: () => false }, { monitored: () => false }, { supported: async () => false }, { triggers: async () => [] },
    ]) {
        const { handle, admitted } = fixture(overrides);
        const result = await handle({ ...initial, attempt: 1 });
        assert.ok('disposition' in result && result.disposition.status !== 'accepted');
        assert.equal(admitted.length, 0);
    }
});

test('unrelated labels keep original webhook handling even when the actor cannot start coding work', async () => {
    const { handle } = fixture({ authorized: () => false, triggers: async () => ['other'],
        client: async () => assert.fail('an unrelated label must not spend any GitHub reads') });
    assert.deepEqual(await handle(initial), { live: true });
    assert.deepEqual(await handle({ ...initial, attempt: 1 }), { disposition: { status: 'ignored', reason: 'no_processing_label' } });
});
