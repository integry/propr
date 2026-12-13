import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { closeConnection, type CommentJobData } from '@propr/core';
import { buildPrompt } from '../src/jobs/prCommentJobUtils.js';
import { buildBlockedCompletionComment, buildCompletionComment } from '../src/jobs/prCompletionComment.js';
import { reselectUltrafixStartup, waitingForUltrafixPredecessor } from '../src/jobs/ultrafixStartup.js';
import { fixInstructions, instructionReportPrompt, instructionReportSection } from '../src/jobs/ultrafixInstructionReport.js';
import { prepareFixReviewFeedback } from '../src/jobs/reviewFindingSelector.js';
import { determineNextAction, invalidateUltrafixAutomaticWork, loadState, recordAction, startLoop } from '../src/jobs/ultrafixOrchestrationService.js';
import { evalUltrafixScript } from './fixtures/ultrafixRedisDouble.js';

after(() => closeConnection());

const identity = { owner: 'o', repo: 'r', pr: 17 };
const ref = { repoOwner: 'o', repoName: 'r', pullRequestNumber: 17 };
const instructions = '1. fix A\n2. fix B';
const logger = { debug() {}, info() {}, warn() {} } as never;
const comment = {
    id: 21, user: { login: 'bot' }, created_at: new Date().toISOString(),
    body: [
        '<!-- propr:ai-review model="reviewer" -->',
        '## Overall Evaluation', 'One blocker.', '## Actionable Findings',
        '### F1: Preserve terminal state',
        '- **violatedRequirement:** Terminal states cannot be resurrected',
        '- **evidence:** src/worker.ts:128 — new bypass accepts the transition',
        '- **introducedByPR:** true — the changed transition handler added the bypass',
        '- **requiredForMerge:** true',
        '- **minimumCorrection:** reject transitions from terminal states',
        '## Suggestions and Follow-ups', '### S1: Consider a durable outbox', 'Optional only.',
        '## Score', 'Score: 7/10',
    ].join('\n'),
};

async function fixture(text = '', consumed = false, validation: 'static' | 'off' = 'off') {
    const store = new Map<string, string>();
    const redis = {
        async get(key: string) { return store.get(key) ?? null; },
        async set(key: string, value: string) { store.set(key, value); return 'OK'; },
        async del(key: string) { store.delete(key); return 1; },
        async smembers(key: string) { return consumed && key.endsWith(':findings') ? ['21:F:F1'] : []; },
        async eval(script: string, _keyCount: number, ...args: string[]) { return evalUltrafixScript(store, script, args); },
    } as never;
    const workEpoch = await invalidateUltrafixAutomaticWork(redis, 'o', 'r', 17);
    const loop = await startLoop(redis, { ...identity, workEpoch, validation, instructions: text, reviewModel: 'panel' }, false);
    const data: CommentJobData = {
        ...ref, correlationId: 'startup', commandMode: loop.initialAction, commandInstructions: text,
        ultrafixMeta: { mode: 'ultrafix', workEpoch, instructions: text }, ultrafixPredecessorIds: ['prior'],
    };
    return { data, redis, loop, workEpoch };
}

test('replayed automatic commands have no instruction grant; outstanding F# records stay actionable', async () => {
    for (const reason of ['Triggered automatically by the requested execution settings.', "Triggered automatically by the plan's finalization policy."]) {
        const { data, redis, loop } = await fixture(reason);
        assert.equal(loop.initialAction, 'review');
        assert.equal(loop.state.pendingInstructionFix, undefined);
        assert.equal(await reselectUltrafixStartup(data, redis, logger, async () => [comment]), true);
        assert.equal(data.commandMode, 'fix');
        assert.equal(data.ultrafixInstructionFix, undefined);
        assert.equal(data.commandInstructions, '');
        assert.equal(fixInstructions(data), '');
        const feedback = await prepareFixReviewFeedback({ ...ref, job: { data } as never, allComments: [comment], redisClient: redis, correlatedLogger: logger });
        assert.deepEqual(feedback.resolution.selected.findingIds, ['F1']);
        const explicit = await fixture(reason + '\n1. fix A');
        assert.equal(explicit.loop.initialAction, 'fix');
        assert.equal(explicit.loop.state.pendingInstructionFix, true);
    }
});

test('waits only for older unfinished work; refreshes pending blockers under the lease and skips consumed records', async () => {
    for (const consumed of [false, true]) {
        const { data, redis } = await fixture('', consumed);
        assert.equal(await waitingForUltrafixPredecessor(data, 'current', async () => 'delayed'), true);
        assert.equal(await waitingForUltrafixPredecessor(data, 'current', async () => 'completed'), false);
        assert.equal(await reselectUltrafixStartup(data, redis, logger, async () => [comment]), true);
        assert.equal(data.commandMode, consumed ? 'review' : 'fix');
        assert.equal((await loadState(redis, 'o', 'r', 17))?.lastAction, data.commandMode);
        assert.deepEqual(data.requestedModels, consumed ? ['panel'] : undefined);
        assert.equal(data.ultrafixInstructionFix, undefined);
        assert.equal(data.ultrafixPredecessorIds, undefined);
    }
});

test('read errors and supersession cannot authorize a stale first step', async () => {
    const { data, redis } = await fixture(instructions);
    await assert.rejects(reselectUltrafixStartup(data, redis, logger, async () => { throw new Error('offline'); }), /offline/);
    await invalidateUltrafixAutomaticWork(redis, 'o', 'r', 17);
    assert.equal(await reselectUltrafixStartup(data, redis, logger, async () => [comment]), false);
});

test('the first fix is still owed when static validation declines all pending findings, but only once', async () => {
    const { data, redis, workEpoch } = await fixture(instructions, false, 'static');
    assert.equal(await reselectUltrafixStartup(data, redis, logger, async () => [comment]), true);
    assert.equal(data.commandMode, 'validate');
    const validated = await recordAction(redis, { ...identity, workEpoch, action: 'validate', validation: { remaining: 0, declined: 1 } });
    assert.equal(determineNextAction(validated!, null).action, 'fix');
    const fixed = await recordAction(redis, { ...identity, workEpoch, action: 'fix' });
    assert.equal(fixed?.pendingInstructionFix, undefined);
    assert.equal(determineNextAction(fixed!, null).action, 'review');
});

test('first fix includes the numbered instructions with or without blockers; manual /fix stays record-only', async () => {
    for (const comments of [[], [comment]]) {
        const { data, redis, loop } = await fixture(instructions);
        assert.equal(loop.initialAction, 'fix');
        assert.equal(await reselectUltrafixStartup(data, redis, logger, async () => comments), true);
        const feedback = await prepareFixReviewFeedback({ ...ref, job: { data } as never, allComments: comments, redisClient: redis, correlatedLogger: logger });
        const text = fixInstructions(data);
        assert.equal(text, instructions);
        assert.deepEqual(feedback.resolution.selected, { findingIds: comments.length ? ['F1'] : [], suggestionIds: [] });
        const options = { ...ref, combinedCommentBody: text, commentHistory: '', originalTaskSpec: '', worktreeInfo: {} as never,
            commentCount: 1, commandMode: 'fix', reviewCommentsSection: feedback.reviewCommentsSection };
        const prompt = buildPrompt({ ...options, instructionFix: data.ultrafixInstructionFix, instructionReport: instructionReportPrompt(text) });
        assert.match(prompt, /> 1\. fix A\n> 2\. fix B/);
        assert.match(prompt, /UF-I2/);
        assert.doesNotMatch(prompt, /If no record is listed, do not modify files/);
        assert.match(buildPrompt(options), /If no record is listed, do not modify files/);
        assert.equal(fixInstructions({ ...data, ultrafixMeta: undefined }), '');
        assert.equal(fixInstructions({ ...data, commandInstructions: 'not the original' }), '');
    }
});

test('completion reports only explicit per-item outcomes, not instruction text or inferred success', async () => {
    const summary = 'Updated the fixture.\nUF-I1: done - covered by a test\nUF-I2: skipped - already covered';
    for (const commit of [null, { commitHash: '123456789' }]) {
        const result = await buildCompletionComment(commit, [], { instructions, changesSummary: summary, commitMessage: '', llm: null, authorsText: 'owner' },
            { success: true, executionTime: 50, output: null, logs: '', exitCode: 0, finalResult: null, modifiedFiles: [], commitMessage: null, summary });
        assert.match(result, /Maintainer instructions addressed/);
        assert.match(result, /I1: done — covered by a test/);
        assert.match(result, /I2: skipped — already covered/);
        assert.doesNotMatch(result, /fix A|fix B|UF-I/);
    }
    const incomplete = instructionReportSection(instructions, 'UF-I1: done - yes\nUF-I1: declined - no\nUF-I3: done - unrelated');
    assert.match(incomplete, /I1: unconfirmed/);
    assert.match(incomplete, /I2: not reported/);
    assert.doesNotMatch(incomplete, /unrelated/);
    const withheld = instructionReportSection(instructions, 'UF-I1: done - fix A\nUF-I2: declined - outside the PR');
    assert.doesNotMatch(withheld, /fix A/);
    assert.match(withheld, /I2: declined — outside the PR/);
});

test('blocked fixes retain explicit reports as unconfirmed, without duplicating raw lines', async () => {
    const summary = 'Parser fixture unavailable.\nUF-I1: skipped - missing fixture\nUF-I2: declined - outside the PR';
    const result = await buildBlockedCompletionComment([], { explanation: summary, uncommittedFiles: [] },
        { instructions, llm: null, authorsText: 'owner' },
        { success: false, executionTime: 50, output: null, logs: '', exitCode: 0, finalResult: null, modifiedFiles: [], commitMessage: null, summary });
    assert.match(result, /Agent report \(unconfirmed\)/);
    assert.match(result, /I1: skipped — missing fixture/);
    assert.match(result, /I2: declined — outside the PR/);
    assert.match(result, /Parser fixture unavailable/);
    assert.doesNotMatch(result, /UF-I|fix A|fix B/);
});
