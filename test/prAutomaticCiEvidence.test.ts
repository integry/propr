import assert from 'node:assert/strict';
import { mock, test } from 'node:test';
import type { AutomaticCiEvidenceClient } from '../packages/core/src/webhook/automaticCiFollowupEvidence.js';
import {
    classifyAutomaticCiReport, inspectAutomaticCiReport, readAutomaticCiOpenPRHead, resolveAutomaticCiHead,
} from '../packages/core/src/webhook/automaticCiFollowupEvidence.js';
import { proveProprCiAmendment } from '../packages/core/src/webhook/automaticCiAmendmentEvidence.js';
import { automaticCiPromptCopy, separateAutomaticCiDiscussion } from '../src/jobs/prAutomaticCiPrompt.js';

await mock.module('@propr/core', {
    namedExports: {
        inspectAutomaticCiReport, readAutomaticCiOpenPRHead, resolveAutomaticCiHead, proveProprCiAmendment,
        getBotUsername: () => 'propr-dev[bot]',
        getFollowupKeywords: () => ['propr'],
        parseSlashCommand: (body: string) => /^\/fix/m.test(body) ? { mode: 'fix' } : null,
        extractLlmFromKeywords: () => null,
    },
});

const { createAutomaticCiVerifier } = await import('../src/jobs/prAutomaticCiEvidence.js');

const head = 'a'.repeat(40);
const base = 'b'.repeat(40);
const scope = { repoOwner: 'Acme', repoName: 'Synthetic', pullRequestNumber: 14, branchName: 'topic', generation: 'cohort' };
const reportScope = { owner: scope.repoOwner, repo: scope.repoName, prNumber: scope.pullRequestNumber };
const created = '2026-12-18T18:10:01Z';
const amendedAt = '2026-12-18T18:10:05Z';
const receipt = (digit: string) => `<!-- propr:ci-failure-followup key="${digit.repeat(64)}" -->`;
const body = `CI failed: Build check\n\nPlease investigate and fix this CI failure.\n\n${receipt('1')}\n<!-- propr:ci-failure-head sha="${head}" -->`;
const amendedBody = body.replace('Build check', 'Build check and Full Test Suite') + '\n' + receipt('2');
const app = { id: 9, login: 'propr-dev[bot]', type: 'Bot', node_id: 'BOT_propr_dev' };
const original = { id: 70, node_id: 'IC_70', user: app, updated_at: created, body,
    issue_url: 'https://api.github.com/repos/Acme/Synthetic/issues/14' };
const newer = { ...original, updated_at: amendedAt, body: amendedBody };
const bot = { id: app.node_id, __typename: 'Bot', login: 'propr-dev' };
const foreign = { id: 'U_foreign_user', __typename: 'User', login: 'another-maintainer' };
const noCommand = { eventType: 'issue_comment', hasExplicitCommand: false, hasExplicitModel: false };
const pr = {
    id: 72, number: 14, state: 'open',
    head: { sha: head, ref: 'topic', repo: { id: 5 } },
    base: { sha: base, ref: 'main', repo: { id: 5, full_name: 'Acme/Synthetic' } },
};
const evidence = classifyAutomaticCiReport(reportScope, original, noCommand, new Set([app.login]));
assert.ok(evidence);
const row = { id: evidence.commentId, revision: evidence.updatedAt, payload: JSON.stringify({ evidence, headSha: head }) };

const edit = { editedAt: amendedAt, deletedAt: null, editor: bot };
const proven = { id: original.node_id, fullDatabaseId: String(original.id), body: newer.body, lastEditedAt: amendedAt,
    author: bot, editor: bot, userContentEdits: { pageInfo: { hasNextPage: false }, totalCount: 1, nodes: [edit] } };

function fixture(input: { comment?: typeof original; requestError?: number; node?: unknown; gqlError?: boolean } = {}) {
    const request = mock.fn(async (route: string) => {
        if (route === 'GET /repos/{owner}/{repo}/pulls/{pull_number}') return { data: pr };
        assert.equal(route, 'GET /repos/{owner}/{repo}/issues/comments/{comment_id}');
        if (input.requestError !== undefined) throw Object.assign(new Error('Synthetic transport outcome'), { status: input.requestError });
        return { data: input.comment ?? original };
    });
    const graphql = mock.fn(async (_query: string, parameters: Record<string, unknown>) => {
        assert.deepEqual(parameters, { id: original.node_id, count: 32 });
        if (input.gqlError) throw new Error('Synthetic GraphQL failure');
        return { node: input.node ?? proven };
    });
    const client: AutomaticCiEvidenceClient = { request, graphql };
    return { client, request, graphql };
}

test('verified authoritative deletion or a withdrawn/non-CI body retires one accepted report; uncertain reads do not', async () => {
    for (const requestError of [404, 410]) {
        const { client } = fixture({ requestError });
        assert.deepEqual(await createAutomaticCiVerifier(client, head).verifyOverlay(scope, row), { status: 'stale' });
    }
    for (const requestError of [403, 429, 500, 503]) {
        const { client } = fixture({ requestError });
        assert.deepEqual(await createAutomaticCiVerifier(client, head).verifyOverlay(scope, row), { status: 'unverified' });
    }
    const invalid = fixture({ comment: { ...original, body: 'Withdrawn' } });
    assert.deepEqual(await createAutomaticCiVerifier(invalid.client, head).verifyOverlay(scope, row), { status: 'stale' });
    const noPrAccess = fixture({ requestError: 404 });
    assert.deepEqual(await inspectAutomaticCiReport(reportScope, row.id, {
        github: noPrAccess.client, configuredAppLogins: new Set([app.login]), explicitIntent: () => noCommand,
    }), { status: 'unverified' });
});

test('accepts a strictly newer canonical same-head grouped amendment only with exact same-Bot edit provenance', async () => {
    const exact = fixture();
    const unchanged = await createAutomaticCiVerifier(exact.client, head).verifyOverlay(scope, row);
    assert.equal(unchanged.status, 'current');
    assert.equal(exact.graphql.mock.callCount(), 0);

    const latest = fixture({ comment: newer });
    const refreshed = await createAutomaticCiVerifier(latest.client, head).verifyOverlay(scope, row);
    if (refreshed.status !== 'current') throw new Error(`Expected verified grouped revision, got ${refreshed.status}`);
    assert.equal(refreshed.comment.ciRequestOrigin, 'automatic');
    assert.equal(refreshed.comment.body, amendedBody);
    assert.equal(refreshed.comment.automaticCiReport?.updatedAt, Date.parse(amendedAt));
    assert.notEqual(refreshed.comment.automaticCiReport?.revision, evidence.revision);
    assert.equal(refreshed.comment.automaticCiOverlay, true);
    assert.equal(latest.graphql.mock.callCount(), 1);
});

test('foreign editor, foreign intermediary edit, missing receipt and explicit reroute cannot replace the accepted bot revision', async () => {
    for (const node of [
        { ...proven, editor: foreign },
        { ...proven, userContentEdits: { ...proven.userContentEdits, totalCount: 2,
            nodes: [{ ...edit, editedAt: '2026-12-18T18:10:03Z', editor: foreign }, edit] } },
    ]) {
        const { client } = fixture({ comment: newer, node });
        assert.deepEqual(await createAutomaticCiVerifier(client, head).verifyOverlay(scope, row), { status: 'stale' });
    }
    for (const comment of [
        { ...newer, body: amendedBody.replace(receipt('1') + '\n', '') },
        { ...newer, body: amendedBody.replace('Please investigate', '/fix\nPlease investigate') },
        { ...newer, user: { ...app, id: 999 } },
    ]) {
        const { client, graphql } = fixture({ comment });
        assert.deepEqual(await createAutomaticCiVerifier(client, head).verifyOverlay(scope, row), { status: 'stale' });
        assert.equal(graphql.mock.callCount(), 0);
    }
});

test('incomplete edit history, mismatched snapshots and provider failures cannot authorize an amendment', async () => {
    for (const node of [
        { ...proven, body: 'different concurrently edited content' },
        { ...proven, editor: null },
        { ...proven, userContentEdits: { ...proven.userContentEdits, pageInfo: { hasNextPage: true } } },
        { ...proven, userContentEdits: { ...proven.userContentEdits, nodes: [{ ...edit, deletedAt: amendedAt }] } },
    ]) {
        const { client } = fixture({ comment: newer, node });
        assert.deepEqual(await createAutomaticCiVerifier(client, head).verifyOverlay(scope, row), { status: 'unverified' });
    }
    const { client } = fixture({ comment: newer, gqlError: true });
    assert.deepEqual(await createAutomaticCiVerifier(client, head).verifyOverlay(scope, row), { status: 'unverified' });
});

test('prompt receives ordinary CI text once, never raw controls, rendered HTML or superseded cohort history', () => {
    const raw = { id: original.id, author: app.login, type: 'issue' as const, body: amendedBody,
        body_html: '<img src="local-fixture">', acceptedBodySha256: 'raw-proof', automaticCiExact: true as const };
    const manual = { ...raw, id: 71, automaticCiExact: undefined };
    const prompt = automaticCiPromptCopy(raw);
    assert.match(prompt.body, /Build check and Full Test Suite/);
    assert.doesNotMatch(prompt.body, /<!--[\s\S]/);
    assert.equal('body_html' in prompt, false);
    assert.equal(prompt.acceptedBodySha256, 'raw-proof');
    assert.equal(raw.body, amendedBody);
    assert.equal(raw.body_html, '<img src="local-fixture">');
    assert.equal(automaticCiPromptCopy(manual), manual);
    assert.deepEqual(separateAutomaticCiDiscussion([raw, manual, { ...raw, id: 81 }], [raw], new Set([81])), [manual]);
});
