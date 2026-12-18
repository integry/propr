import test from 'node:test';
import assert from 'node:assert/strict';
import {
    automaticCiFailureOrigin, compatibleAutomaticCiRoute, boundedAutomaticCiWake,
    AUTOMATIC_CI_WAKE_SLACK_MS, MAX_AUTOMATIC_CI_COOLDOWN_MS,
} from '../packages/core/src/webhook/automaticCiCooldownPolicy.js';

const ownApp = { login: 'propr-dev[bot]', type: 'Bot', id: 12 };
const actions = { login: 'github-actions[bot]', type: 'Bot', id: 41898282 };
const appLogins = new Set([ownApp.login]);
const build = '<!-- propr-build-check-results -->\n### Checks Failed\nValidation failed during setup, tests, CLI packaging, linting, or build checks.';
const suite = '<!-- propr-full-test-results -->\n### Full Test Suite Results\n\nValidation failed during: Shard coverage verification.';
const own = `CI failed: **Fixture check**\n\nPlease investigate and fix this CI failure.\n<!-- propr:ci-failure-followup key="${'f'.repeat(64)}" -->\n<!-- propr:ci-failure-head sha="${'1'.repeat(40)}" -->`;
const input = { eventType: 'issue_comment', hasExplicitCommand: false, hasExplicitModel: false };

test('only authenticated bot reports in a known failure format are eligible', () => {
    assert.equal(automaticCiFailureOrigin({ ...input, body: build, user: actions }, appLogins), 'github-actions');
    assert.equal(automaticCiFailureOrigin({ ...input, body: suite, user: actions }, appLogins), 'github-actions');
    assert.equal(automaticCiFailureOrigin({ ...input, body: own, user: ownApp }, appLogins), 'propr-app');
    for (const [body, user] of [[build, { ...actions, id: 0 }], [build, { ...actions, type: 'User' }], [build, ownApp],
        [own, actions], [own, { ...ownApp, login: 'other[bot]' }], [build, { ...actions, id: undefined }],
        [`See this example:\n${build}`, actions], [suite.replace('Validation failed during', 'All checks passed'), actions],
        [own.replace('ci-failure-followup', 'ci-failure-head'), ownApp], [`Run log:\n${own}`, ownApp], [`${own}\nAppended text`, ownApp]] as const) {
        assert.equal(automaticCiFailureOrigin({ ...input, body, user }, appLogins), undefined);
    }
});

test('grouped ProPR edits may append receipts after the head but never after unrelated prose', () => {
    const nextReceipt = `<!-- propr:ci-failure-followup key="${'3'.repeat(64)}" -->`;
    assert.equal(automaticCiFailureOrigin({ ...input, body: `${own}\n${nextReceipt}`, user: ownApp }, appLogins), 'propr-app');
    for (const trailer of [`A separate message\n${nextReceipt}`, `<!-- propr:ci-failure-head sha="${'2'.repeat(40)}" -->`]) {
        assert.equal(automaticCiFailureOrigin({ ...input, body: `${own}\n${trailer}`, user: ownApp }, appLogins), undefined);
    }
});

test('slash commands, explicit models and inline/review comments stay outside automatic batching', () => {
    for (const override of [{ hasExplicitCommand: true }, { hasExplicitModel: true }, { eventType: 'pull_request_review_comment' }]) {
        assert.equal(automaticCiFailureOrigin({ ...input, ...override, body: build, user: actions }, appLogins), undefined);
    }
});

test('a collector must have the same repository, PR, branch, model and reasoning', () => {
    const pinned = { repoOwner: 'Acme', repoName: 'Demo', pullRequestNumber: 3, branchName: 'fix/ci', llm: 'opus55', reasoningLevel: 'high' };
    assert(compatibleAutomaticCiRoute(pinned, { ...pinned, repoOwner: 'acme', repoName: 'demo' }));
    for (const delta of [{ repoOwner: 'other' }, { repoName: 'other' }, { pullRequestNumber: 4 },
        { branchName: undefined }, { branchName: 'fix/CI' }, { llm: null }, { llm: 'codex' }, { reasoningLevel: 'low' }]) {
        assert(!compatibleAutomaticCiRoute(pinned, { ...pinned, ...delta }));
    }
});

test('only a future authoritative BullMQ score inside the bounded horizon can be used', () => {
    const now = 1_800_000_000_000;
    const wake = now + 3 * 60 * 60 * 1000;
    const score = (time: number, sequence = 0) => String(time * 0x1000 + sequence);
    assert.deepEqual(boundedAutomaticCiWake(score(wake, 4095), now), { wake, retainedUntil: wake + AUTOMATIC_CI_WAKE_SLACK_MS });
    for (const invalid of [null, '', 'NaN', '1e10', '-', '-1', 'Infinity', '1.0', '9007199254740992', score(now), score(now - 1),
        score(now + MAX_AUTOMATIC_CI_COOLDOWN_MS + 1)]) {
        assert.equal(boundedAutomaticCiWake(invalid, now), undefined);
    }
});
