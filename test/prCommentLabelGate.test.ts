import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';

import { setPersistedConfig } from './fixtures/persistedConfig.js';

before(async () => {
    const { db, loadSettingsFromConfig } = await import('@propr/core');
    await setPersistedConfig(db, 'followup_keywords', ['@propr']);
    await loadSettingsFromConfig();
});
const { pullRequestJobAllowed } = await import('../src/jobs/prCommentLabelGate.js');

after(async () => {
    // The fallback label lookup opens core's database connection.
    const { closeConnection } = await import('@propr/core');
    await closeConnection();
});

const PRIMARY = ['AI', 'gitfix'];
const comment = (body: string) => ({ id: 1, body, author: 'integry', type: 'issue' as const });
const allowed = (labels: string[], data: Record<string, unknown>, body = 'Please tidy this up.') =>
    pullRequestJobAllowed(labels.map(name => ({ name })), PRIMARY, { data, comments: [comment(body)], correlationId: 'c' });

test('a processing label opts the pull request in for plain follow-ups', async () => {
    assert.equal(await allowed(['AI'], { commandMode: 'default' }), true);
});

test('a plain follow-up on an unlabelled pull request is still skipped', async () => {
    assert.equal(await allowed([], { commandMode: 'default' }), false);
    assert.equal(await allowed(['ultrafix'], {}), false, 'the ultrafix circuit-breaker label is not a processing label');
});

test('explicit commands run on an unlabelled pull request, such as a running goal\'s draft PR', async () => {
    for (const commandMode of ['review', 'fix', 'ultrafix']) {
        assert.equal(await allowed(['ultrafix'], { commandMode }), true, commandMode);
    }
    // Later Ultrafix cycles carry their loop metadata.
    assert.equal(await allowed(['ultrafix'], { commandMode: 'default', ultrafixMeta: { goal: 8 } }), true);
});

test('a trigger keyword runs on an unlabelled pull request, as intake accepted it', async () => {
    assert.equal(await allowed([], { commandMode: 'default' }, '@propr please fix the typo'), true);
});

test('a delayed mixed batch drops only automatic CI fixes when ownership changed', async () => {
    const { eligibleCiComments, omitWithdrawnCiReports } = await import('../src/jobs/prCommentLabelGate.js');
    const { buildCiFailureFollowupMarker, buildCiFailureFollowupComment } = await import('@propr/core');
    const { db } = await import('@propr/core');
    await setPersistedConfig(db, 'pr_label', 'tracked');
    const bot = 'propr-dev[bot]';
    const marker = buildCiFailureFollowupMarker('a'.repeat(64));
    const report = buildCiFailureFollowupComment({ owner: 'o', repo: 'r', prNumber: 1, evidence: {
        kind: 'status', state: 'failure', name: 'lint', sha: 'a'.repeat(40), source: 'status:lint', url: '',
    } }, undefined);
    const actions = { id: 41898282, login: 'github-actions[bot]', type: 'Bot' };
    const build = '<!-- propr-build-check-results -->\n### Checks Failed\nValidation failed during unit tests';
    const entries = [
        { ...comment('old sanitized CI report'), id: 11, author: bot },
        { ...comment('queued automatic report'), id: 12, author: bot, ciRequestOrigin: 'automatic' as const },
        { ...comment('/fix'), id: 13 },
        { ...comment('marked but not from app'), id: 14 },
        { ...comment('workflow failure'), id: 15, author: actions.login },
        { ...comment('workflow success'), id: 16, author: actions.login },
        { ...comment('/fix'), id: 17, author: bot },
        { ...comment('please improve docs'), id: 18, author: bot },
        { ...comment(report), id: 19, author: bot, ciRequestOrigin: 'explicit_api' as const },
    ];
    const live = [
        { id: 11, body: report, user: { login: bot } }, { id: 12, body: 'edited', user: { login: bot } },
        { id: 13, body: '/fix', user: { login: 'integry' } }, { id: 14, body: marker, user: { login: 'integry' } },
        { id: 18, body: `Please update the docs, using this report as an example:\n${report}`, user: { login: bot } },
        { id: 19, body: report, user: { login: bot } },
        { id: 17, body: `/fix\nQuoted receipt: ${marker}`, user: { login: bot } },
        { id: 15, body: build, user: actions }, { id: 16, body: '<!-- propr-build-check-results -->\n### Checks Passed', user: actions },
    ];
    assert.deepEqual((await eligibleCiComments(entries, [{ name: 'tracked' }], live, bot)).eligible, entries);
    for (const labels of [[], ['AI', 'propr', 'llm-dot']]) {
        const allowed = await eligibleCiComments(entries, labels.map(name => ({ name })), live, bot);
        assert.deepEqual(allowed.eligible.map(c => c.id), [13, 14, 16, 17, 18, 19]);
        assert.deepEqual(omitWithdrawnCiReports(live, allowed.withdrawnIds).map(c => c.id).sort(), [13, 14, 16, 17, 18, 19]);
    }
});

test('external plugin prose requires current processing label even after queue handoff or mixed-batch restore', async () => {
    const { db, enableConfigReadCache, invalidateConfigReadCache, hasValidTriggerLabel } = await import('@propr/core');
    const { pullRequestJobEligibility, omitWithdrawnCiReports } = await import('../src/jobs/prCommentLabelGate.js');
    await setPersistedConfig(db, 'primary_processing_labels', ['tracked']);
    await setPersistedConfig(db, 'pr_label', 'propr');
    await setPersistedConfig(db, 'ai_primary_tag', 'AI');
    // Simulate the durable comments restored by a new drain job with no original job metadata.
    const external = { ...comment('@propr please fix this'), author: 'plugin:slack', requiresProcessingLabel: true as const };
    const recovered = JSON.parse(JSON.stringify(external)) as typeof external;
    const gate = (labels: string[], data = {}, comments = [recovered]) =>
        pullRequestJobAllowed(labels.map(name => ({ name })), PRIMARY, { data, comments, correlationId: 'c' });
    assert.equal(await gate(['tracked']), true);
    assert.equal(await gate(['propr']), true);
    assert.equal(await gate([]), false);
    assert.equal(await gate([], { commandMode: 'review' }), false);
    const manual = { ...comment('/review'), id: 2 };
    assert.equal(await gate([], { commandMode: 'review' }, [recovered, manual as typeof recovered]), true);
    const withdrawn = await pullRequestJobEligibility([], PRIMARY, { data: { commandMode: 'review' }, comments: [recovered, manual], correlationId: 'mixed' });
    assert.equal(withdrawn.allowed, true);
    assert.deepEqual(withdrawn.eligible, [manual]);
    assert.deepEqual(omitWithdrawnCiReports([recovered, manual], withdrawn.withdrawnIds), [manual]);
    enableConfigReadCache(); invalidateConfigReadCache();
    assert.equal(await hasValidTriggerLabel([{ name: 'tracked' }]), true, 'prime ordinary worker cache');
    await setPersistedConfig(db, 'primary_processing_labels', ['new-label']);
    assert.equal(await hasValidTriggerLabel([{ name: 'new-label' }]), false, 'ordinary cache is deliberately stale');
    assert.equal(await gate(['tracked']), false, 'fresh policy even when local cache or primary labels are stale');
    assert.equal(await gate(['new-label']), true, 'positive current label evidence wins over stale cache');
    invalidateConfigReadCache();
});
