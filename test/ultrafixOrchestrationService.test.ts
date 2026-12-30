import { test, describe } from 'node:test';
import assert from 'node:assert';
import { evalUltrafixScript } from './fixtures/ultrafixRedisDouble.js';

import {
    getUltrafixStateKey,
    createDefaultState,
    determineInitialAction,
    determineNextAction,
    hasReviewReachedGoal,
    saveState,
    loadState,
    clearState,
    clearUltrafixStateIfCurrent,
    invalidateUltrafixAutomaticWork,
    startLoop,
    recordAction,
    retainOriginalScope,
    recordReviewFindings,
    markFindingsSelected,
    stopLoop,
    type UltrafixLoopState,
    type StartLoopOptions,
} from '../src/jobs/ultrafixOrchestrationService.js';
import { retainOriginalReviewScope } from '../src/jobs/ultrafixReviewScope.js';
import {
    clearUltrafixStateForLabelRemoval,
    withUltrafixLabelTransition,
} from '../packages/core/src/utils/ultrafixLabelTransition.js';

// --- Mock Redis ---

function createMockRedis() {
    const store = new Map<string, string>();
    return {
        store,
        async get(key: string) { return store.get(key) ?? null; },
        async set(key: string, value: string) { store.set(key, value); return 'OK'; },
        async del(key: string) { store.delete(key); return 1; },
        async eval(script: string, _keyCount: number, ...args: string[]) {
            return evalUltrafixScript(store, script, args);
        },
    };
}

// --- Key format ---

describe('getUltrafixStateKey', () => {
    test('produces the expected key format', () => {
        assert.strictEqual(
            getUltrafixStateKey('acme', 'web', 42),
            'ultrafix:state:acme:web:42',
        );
    });

    test('different PRs produce different keys', () => {
        const k1 = getUltrafixStateKey('owner', 'repo', 1);
        const k2 = getUltrafixStateKey('owner', 'repo', 2);
        assert.notStrictEqual(k1, k2);
    });
});

// --- createDefaultState ---

describe('createDefaultState', () => {
    test('applies defaults when no optional fields provided', () => {
        const state = createDefaultState({ owner: 'o', repo: 'r', pr: 1 });
        assert.strictEqual(state.owner, 'o');
        assert.strictEqual(state.repo, 'r');
        assert.strictEqual(state.pr, 1);
        assert.strictEqual(state.goal, 7);
        assert.strictEqual(state.maxCycles, 5);
        assert.strictEqual(state.pauseSeconds, 60);
        assert.strictEqual(state.reviewModel, '');
        assert.strictEqual(state.cycleCount, 0);
        assert.strictEqual(state.reviewCount, 0);
        assert.strictEqual(state.fixCount, 0);
        assert.strictEqual(state.lastAction, null);
        assert.strictEqual(state.lastActionTimestamp, null);
        assert.strictEqual(state.active, true);
        assert.strictEqual(state.originalScopeCaptured, false);
    });

    test('respects overrides', () => {
        const state = createDefaultState({
            owner: 'o', repo: 'r', pr: 5,
            goal: 9, maxCycles: 10, pauseSeconds: 30, reviewModel: 'claude-opus-4-6',
        });
        assert.strictEqual(state.goal, 9);
        assert.strictEqual(state.maxCycles, 10);
        assert.strictEqual(state.pauseSeconds, 30);
        assert.strictEqual(state.reviewModel, 'claude-opus-4-6');
    });

    test('records the originating command comment only when provided', () => {
        assert.strictEqual(createDefaultState({ owner: 'o', repo: 'r', pr: 5, sourceCommentId: 601 }).sourceCommentId, 601);
        assert.strictEqual('sourceCommentId' in createDefaultState({ owner: 'o', repo: 'r', pr: 5 }), false);
    });
});

// --- determineInitialAction ---

describe('determineInitialAction', () => {
    test('returns fix when there are pending reviews', () => {
        assert.strictEqual(determineInitialAction(true), 'fix');
    });

    test('returns review when there are no pending reviews', () => {
        assert.strictEqual(determineInitialAction(false), 'review');
    });

    // Pending review findings; only F2 was demonstrated by running something.
    const pending = [{ id: 11, actionableFindings: [
        { id: 'F1', evidence: 'static trace: the guard is skipped' },
        { id: 'F2', evidence: 'executed: `npm test` fails' },
    ] }];
    const executedOnly = [{ id: 12, actionableFindings: [{ id: 'F1', evidence: 'executed: `node repro.js` throws' }] }];

    test('static: pending findings without executed evidence are validated before the first fix', () => {
        assert.strictEqual(determineInitialAction(true, 'static', pending), 'validate');
    });

    test('static: pending findings that were all executed go straight to the first fix', () => {
        assert.strictEqual(determineInitialAction(true, 'static', executedOnly), 'fix');
        assert.strictEqual(determineInitialAction(true, 'static', []), 'fix');
    });

    test('off and on_stall (no stall yet) start with the fix; nothing pending still starts with a review', () => {
        assert.strictEqual(determineInitialAction(true, 'off', pending), 'fix');
        assert.strictEqual(determineInitialAction(true, undefined, pending), 'fix');
        assert.strictEqual(determineInitialAction(true, 'on_stall', pending), 'fix');
        assert.strictEqual(determineInitialAction(false, 'static', pending), 'review');
    });

    test('startLoop records a static loop\'s initial validation as its first step, counting no cycle', async () => {
        const redis = createMockRedis();
        const { state, initialAction } = await startLoop(redis as any, { owner: 'o', repo: 'r', pr: 77, validation: 'static' }, true, pending);
        assert.strictEqual(initialAction, 'validate');
        assert.strictEqual(state.lastAction, 'validate');
        assert.deepStrictEqual([state.reviewCount, state.fixCount, state.cycleCount], [0, 0, 0]);
        const executed = await startLoop(redis as any, { owner: 'o', repo: 'r', pr: 78, validation: 'static' }, true, executedOnly);
        assert.strictEqual(executed.initialAction, 'fix');
    });
});

// --- determineNextAction ---

describe('determineNextAction', () => {
    function makeState(overrides: Partial<UltrafixLoopState> = {}): UltrafixLoopState {
        return {
            owner: 'o', repo: 'r', pr: 1,
            goal: 7, maxCycles: 5, pauseSeconds: 60,
            reviewModel: '', cycleCount: 0, reviewCount: 0, fixCount: 0,
            lastAction: null, lastActionTimestamp: null,
            active: true,
            ...overrides,
        };
    }

    test('returns null action when loop is inactive', () => {
        const decision = determineNextAction(makeState({ active: false }), null);
        assert.strictEqual(decision.action, null);
        assert.ok(decision.reason.includes('inactive'));
    });

    test('stops when a review is explicitly clean', () => {
        const decision = determineNextAction(makeState({ goal: 7, lastAction: 'review' }), 8, 'valid_clean');
        assert.strictEqual(decision.action, null);
        assert.ok(decision.reason.includes('no actionable findings'));
    });

    test('stops for manual review when a clean-looking review had partial diff coverage', () => {
        const decision = determineNextAction(
            makeState({ goal: 7, lastAction: 'review' }),
            9,
            'valid_clean',
            true,
        );
        assert.strictEqual(decision.action, null);
        assert.match(decision.reason, /partial diff coverage/i);
        assert.match(decision.reason, /manual review/i);
        assert.strictEqual(hasReviewReachedGoal('valid_clean', 9, 7, true), false);
    });

    test('still fixes known blockers found by a partial review', () => {
        const decision = determineNextAction(
            makeState({ goal: 7, lastAction: 'review' }),
            6,
            'valid_with_blockers',
            true,
        );
        assert.strictEqual(decision.action, 'fix');
    });

    test('a passing score does not override actionable findings', () => {
        const decision = determineNextAction(
            makeState({ goal: 7, lastAction: 'review' }),
            8,
            'valid_with_blockers',
        );
        assert.strictEqual(decision.action, 'fix');
        assert.ok(decision.reason.includes('Actionable'));
    });

    test('stops when max cycles reached', () => {
        const decision = determineNextAction(makeState({ maxCycles: 3, cycleCount: 3, reviewCount: 3, fixCount: 3, lastAction: 'fix' }), 5);
        assert.strictEqual(decision.action, null);
        assert.ok(decision.reason.includes('Max cycles'));
    });

    test('allows the last fix step when reviews have already hit the limit', () => {
        const decision = determineNextAction(makeState({
            maxCycles: 5,
            cycleCount: 4,
            reviewCount: 5,
            fixCount: 4,
            lastAction: 'review',
        }), 4, 'valid_with_blockers');
        assert.strictEqual(decision.action, 'fix');
    });

    test('allows the last review step when fixes have already hit the limit', () => {
        const decision = determineNextAction(makeState({
            maxCycles: 5,
            cycleCount: 4,
            reviewCount: 4,
            fixCount: 5,
            lastAction: 'fix',
        }), null);
        assert.strictEqual(decision.action, 'review');
    });

    test('returns review when no previous action', () => {
        const decision = determineNextAction(makeState(), null);
        assert.strictEqual(decision.action, 'review');
    });

    test('returns fix after review', () => {
        const decision = determineNextAction(makeState({ lastAction: 'review' }), 5, 'valid_with_blockers');
        assert.strictEqual(decision.action, 'fix');
    });

    test('returns review after fix', () => {
        const decision = determineNextAction(makeState({ lastAction: 'fix', cycleCount: 1 }), 5);
        assert.strictEqual(decision.action, 'review');
    });

    test('continues when score is below goal', () => {
        const decision = determineNextAction(makeState({ lastAction: 'review', goal: 8 }), 6, 'valid_with_blockers');
        assert.strictEqual(decision.action, 'fix');
    });

    test('continues when score is null (no score yet)', () => {
        const decision = determineNextAction(makeState({ lastAction: 'review' }), null, 'valid_with_blockers');
        assert.strictEqual(decision.action, 'fix');
    });

    test('does not schedule a fix when a review has suggestions only', () => {
        const decision = determineNextAction(makeState({ lastAction: 'review', goal: 10 }), 8, 'valid_clean');
        assert.strictEqual(decision.action, null);
        assert.match(decision.reason, /no actionable findings/i);
        assert.match(decision.reason, /below goal 10\/10/i);
        assert.match(decision.reason, /manual review/i);
        assert.strictEqual(hasReviewReachedGoal('valid_clean', 8, 10), false);
    });

    test('retries an invalid review instead of treating it as clean', () => {
        const decision = determineNextAction(
            makeState({ lastAction: 'review', reviewCount: 1, maxCycles: 3 }),
            null,
            'invalid',
        );
        assert.strictEqual(decision.action, 'review');
        assert.match(decision.reason, /invalid/i);
    });

    test('stops invalid review retries for manual intervention at the review limit', () => {
        const decision = determineNextAction(
            makeState({ lastAction: 'review', reviewCount: 3, maxCycles: 3 }),
            null,
            'invalid',
        );
        assert.strictEqual(decision.action, null);
        assert.match(decision.reason, /Invalid review output/);
    });
});

describe('immutable scope and finding lifecycle', () => {
    test('captures original scope once and ignores later expansion', async () => {
        const redis = createMockRedis();
        await saveState(redis as any, createDefaultState({ owner: 'o', repo: 'r', pr: 1 }));
        assert.strictEqual(await retainOriginalScope(redis as any, { owner: 'o', repo: 'r', pr: 1, scope: 'Original objective' }), 'Original objective');
        assert.strictEqual(await retainOriginalScope(redis as any, { owner: 'o', repo: 'r', pr: 1, scope: 'Expanded review prose' }), 'Original objective');
    });

    test('retains an initially empty scope instead of adopting later text', async () => {
        const redis = createMockRedis();
        await saveState(redis as any, createDefaultState({ owner: 'o', repo: 'r', pr: 3 }));

        assert.strictEqual(await retainOriginalScope(redis as any, {
            owner: 'o', repo: 'r', pr: 3, scope: '',
        }), '');
        assert.strictEqual(await retainOriginalScope(redis as any, {
            owner: 'o', repo: 'r', pr: 3, scope: 'Objective added later',
        }), '');

        const state = await loadState(redis as any, 'o', 'r', 3);
        assert.strictEqual(state?.originalScope, '');
        assert.strictEqual(state?.originalScopeCaptured, true);
    });

    test('preserves a legacy captured scope when the initialization flag is absent', async () => {
        const redis = createMockRedis();
        const legacyState = createDefaultState({ owner: 'o', repo: 'r', pr: 4 });
        legacyState.originalScope = 'Legacy objective';
        delete legacyState.originalScopeCaptured;
        await saveState(redis as any, legacyState);

        assert.strictEqual(await retainOriginalScope(redis as any, {
            owner: 'o', repo: 'r', pr: 4, scope: 'Replacement objective',
        }), 'Legacy objective');
        const state = await loadState(redis as any, 'o', 'r', 4);
        assert.strictEqual(state?.originalScopeCaptured, true);
    });

    test('a resolved epic objective replaces a captured fallback, and each resolved cycle refreshes it with its progress', async () => {
        const redis = createMockRedis();
        await saveState(redis as any, createDefaultState({ owner: 'o', repo: 'r', pr: 5 }));
        const params = { owner: 'o', repo: 'r', pr: 5 };

        // The plan could not be read: the PR-body fallback is captured.
        assert.deepStrictEqual(await retainOriginalReviewScope(redis as any, { ...params, scope: 'PR body fallback' }), { scope: 'PR body fallback' });
        // The plan resolves on a later cycle: its objective replaces the fallback.
        assert.deepStrictEqual(await retainOriginalReviewScope(redis as any, { ...params, scope: 'Epic objective', epicPlan: 'Plan v1' }),
            { scope: 'Epic objective', epicPlan: 'Plan v1' });
        // An issue merged since: the objective of the same plan read replaces the earlier one with its progress.
        assert.deepStrictEqual(await retainOriginalReviewScope(redis as any, { ...params, scope: 'Epic objective, later progress', epicPlan: 'Plan v2' }),
            { scope: 'Epic objective, later progress', epicPlan: 'Plan v2' });
        // A later cycle whose plan cannot be read reuses the last resolved objective and plan together.
        assert.deepStrictEqual(await retainOriginalReviewScope(redis as any, { ...params, scope: 'PR body fallback' }),
            { scope: 'Epic objective, later progress', epicPlan: 'Plan v2' });
        assert.strictEqual(await retainOriginalScope(redis as any, { ...params, scope: 'PR body fallback' }), 'Epic objective, later progress');

        const state = await loadState(redis as any, 'o', 'r', 5);
        assert.strictEqual(state?.originalScope, 'Epic objective, later progress');
        assert.strictEqual(state?.originalScopeIsEpic, true);
        assert.strictEqual(state?.originalScopeEpicPlan, 'Plan v2');
    });

    test('a retained epic objective captured without a stored plan is still an epic scope', async () => {
        const redis = createMockRedis();
        const state = createDefaultState({ owner: 'o', repo: 'r', pr: 8 });
        Object.assign(state, { originalScope: 'Epic objective', originalScopeCaptured: true, originalScopeIsEpic: true });
        await saveState(redis as any, state);
        assert.deepStrictEqual(await retainOriginalReviewScope(redis as any, { owner: 'o', repo: 'r', pr: 8, scope: 'PR body fallback' }),
            { scope: 'Epic objective', epicPlan: '' });
    });

    test('a resolved epic objective replaces populated legacy scope and a captured empty scope', async () => {
        const redis = createMockRedis();
        const legacyState = createDefaultState({ owner: 'o', repo: 'r', pr: 6 });
        legacyState.originalScope = 'Legacy objective';
        delete legacyState.originalScopeCaptured;
        await saveState(redis as any, legacyState);
        assert.deepStrictEqual(await retainOriginalReviewScope(redis as any, {
            owner: 'o', repo: 'r', pr: 6, scope: 'Epic objective', epicPlan: 'Plan',
        }), { scope: 'Epic objective', epicPlan: 'Plan' });

        await saveState(redis as any, createDefaultState({ owner: 'o', repo: 'r', pr: 7 }));
        assert.strictEqual(await retainOriginalScope(redis as any, { owner: 'o', repo: 'r', pr: 7, scope: '' }), '');
        assert.deepStrictEqual(await retainOriginalReviewScope(redis as any, {
            owner: 'o', repo: 'r', pr: 7, scope: 'Epic objective', epicPlan: 'Plan',
        }), { scope: 'Epic objective', epicPlan: 'Plan' });
    });

    test('tracks selected blockers through fix and resolves them on the next review', async () => {
        const redis = createMockRedis();
        await saveState(redis as any, createDefaultState({ owner: 'o', repo: 'r', pr: 2 }));
        const finding = { id: 'F1', sourceCommentId: 10, title: 'Terminal resurrection' };
        await recordReviewFindings(redis as any, { owner: 'o', repo: 'r', pr: 2, findings: [finding] });
        await markFindingsSelected(redis as any, { owner: 'o', repo: 'r', pr: 2, findings: [finding] });
        let state = await loadState(redis as any, 'o', 'r', 2);
        assert.strictEqual(state?.findingLifecycle?.['10:F1'].status, 'selected');

        await recordAction(redis as any, { owner: 'o', repo: 'r', pr: 2, action: 'fix' });
        state = await loadState(redis as any, 'o', 'r', 2);
        assert.strictEqual(state?.findingLifecycle?.['10:F1'].status, 'addressed');

        await recordReviewFindings(redis as any, { owner: 'o', repo: 'r', pr: 2, findings: [] });
        state = await loadState(redis as any, 'o', 'r', 2);
        assert.strictEqual(state?.findingLifecycle?.['10:F1'].status, 'resolved');
    });
});

// --- Redis persistence (saveState / loadState / clearState) ---

describe('Redis persistence', () => {
    test('save and load round-trips state', async () => {
        const redis = createMockRedis();
        const state = createDefaultState({ owner: 'acme', repo: 'web', pr: 10 });
        state.cycleCount = 2;
        state.reviewCount = 2;
        state.fixCount = 2;
        state.lastAction = 'fix';
        state.lastActionTimestamp = '2026-04-28T20:00:00Z';

        await saveState(redis as any, state);
        const loaded = await loadState(redis as any, 'acme', 'web', 10);

        assert.deepStrictEqual(loaded, state);
    });

    test('loadState returns null for missing key', async () => {
        const redis = createMockRedis();
        const loaded = await loadState(redis as any, 'no', 'exist', 1);
        assert.strictEqual(loaded, null);
    });

    test('clearState removes the key', async () => {
        const redis = createMockRedis();
        const state = createDefaultState({ owner: 'o', repo: 'r', pr: 1 });
        await saveState(redis as any, state);
        await clearState(redis as any, 'o', 'r', 1);
        const loaded = await loadState(redis as any, 'o', 'r', 1);
        assert.strictEqual(loaded, null);
    });
});

// --- startLoop ---

describe('startLoop', () => {
    test('writes state to Redis and returns initial action review', async () => {
        const redis = createMockRedis();
        const { state, initialAction } = await startLoop(redis as any, {
            owner: 'acme', repo: 'web', pr: 5, goal: 8,
        }, false);

        assert.strictEqual(initialAction, 'review');
        assert.strictEqual(state.active, true);
        assert.strictEqual(state.goal, 8);
        assert.strictEqual(state.lastAction, 'review');
        assert.ok(state.lastActionTimestamp);

        // Verify persisted
        const loaded = await loadState(redis as any, 'acme', 'web', 5);
        assert.deepStrictEqual(loaded, state);
    });

    test('returns fix as initial action when pending reviews exist', async () => {
        const redis = createMockRedis();
        const { initialAction } = await startLoop(redis as any, {
            owner: 'o', repo: 'r', pr: 1,
        }, true);

        assert.strictEqual(initialAction, 'fix');
    });

    test('commits an explicitly reserved epoch atomically', async () => {
        const redis = createMockRedis();
        const workEpoch = await invalidateUltrafixAutomaticWork(redis as any, 'o', 'r', 1);

        const { state } = await startLoop(redis as any, {
            owner: 'o', repo: 'r', pr: 1, workEpoch,
        }, false);

        assert.strictEqual(state.workEpoch, 1);
        assert.deepStrictEqual(await loadState(redis as any, 'o', 'r', 1), state);
    });

    test('rejects stale startup commits and epoch-conditioned rollback preserves newer state', async () => {
        const redis = createMockRedis();
        const firstEpoch = await invalidateUltrafixAutomaticWork(redis as any, 'o', 'r', 1);
        const secondEpoch = await invalidateUltrafixAutomaticWork(redis as any, 'o', 'r', 1);
        const newerState = createDefaultState({ owner: 'o', repo: 'r', pr: 1, workEpoch: secondEpoch });
        newerState.goal = 9;
        await saveState(redis as any, newerState);

        await assert.rejects(
            startLoop(redis as any, {
                owner: 'o', repo: 'r', pr: 1, goal: 5, workEpoch: firstEpoch,
            }, false),
            /superseded before state commit/,
        );
        assert.strictEqual(
            await clearUltrafixStateIfCurrent(
                redis as any,
                { owner: 'o', repo: 'r', pr: 1 },
                firstEpoch,
            ),
            false,
        );
        assert.deepStrictEqual(await loadState(redis as any, 'o', 'r', 1), newerState);
    });

    test('stale mutations cannot change a newer loop state', async () => {
        const redis = createMockRedis();
        const firstEpoch = await invalidateUltrafixAutomaticWork(redis as any, 'o', 'r', 1);
        await startLoop(redis as any, { owner: 'o', repo: 'r', pr: 1, workEpoch: firstEpoch }, false);
        const secondEpoch = await invalidateUltrafixAutomaticWork(redis as any, 'o', 'r', 1);
        const { state: newerState } = await startLoop(redis as any, {
            owner: 'o', repo: 'r', pr: 1, goal: 9, workEpoch: secondEpoch,
        }, false);

        const updated = await recordAction(redis as any, {
            owner: 'o', repo: 'r', pr: 1, action: 'review', workEpoch: firstEpoch,
        });

        assert.strictEqual(updated, null);
        assert.deepStrictEqual(await loadState(redis as any, 'o', 'r', 1), newerState);
    });

    test('treats legacy unversioned state as epoch zero', async () => {
        const redis = createMockRedis();
        const legacyState = createDefaultState({ owner: 'o', repo: 'r', pr: 1 });
        delete (legacyState as Partial<UltrafixLoopState>).workEpoch;
        await saveState(redis as any, legacyState);

        const updated = await recordAction(redis as any, {
            owner: 'o', repo: 'r', pr: 1, action: 'review', workEpoch: 0,
        });

        assert.strictEqual(updated?.workEpoch, 0);
        assert.strictEqual((await loadState(redis as any, 'o', 'r', 1))?.workEpoch, 0);
    });
});

// --- recordAction ---

describe('recordAction', () => {
    test('updates state after review (no cycle increment)', async () => {
        const redis = createMockRedis();
        await startLoop(redis as any, { owner: 'o', repo: 'r', pr: 1 }, false);

        const updated = await recordAction(redis as any, { owner: 'o', repo: 'r', pr: 1, action: 'review' });
        assert.ok(updated);
        assert.strictEqual(updated!.lastAction, 'review');
        assert.strictEqual(updated!.cycleCount, 0);
        assert.strictEqual(updated!.reviewCount, 1);
        assert.strictEqual(updated!.fixCount, 0);
    });

    test('increments cycle count after fix', async () => {
        const redis = createMockRedis();
        await startLoop(redis as any, { owner: 'o', repo: 'r', pr: 1 }, false);
        await recordAction(redis as any, { owner: 'o', repo: 'r', pr: 1, action: 'review' });

        const updated = await recordAction(redis as any, { owner: 'o', repo: 'r', pr: 1, action: 'fix' });
        assert.ok(updated);
        assert.strictEqual(updated!.lastAction, 'fix');
        assert.strictEqual(updated!.cycleCount, 1);
        assert.strictEqual(updated!.reviewCount, 1);
        assert.strictEqual(updated!.fixCount, 1);
    });

    test('returns null for non-existent state', async () => {
        const redis = createMockRedis();
        const result = await recordAction(redis as any, { owner: 'no', repo: 'exist', pr: 99, action: 'fix' });
        assert.strictEqual(result, null);
    });
});

// --- stopLoop ---

describe('stopLoop', () => {
    test('marks loop as inactive', async () => {
        const redis = createMockRedis();
        await startLoop(redis as any, { owner: 'o', repo: 'r', pr: 1 }, false);

        const stopped = await stopLoop(redis as any, 'o', 'r', 1);
        assert.ok(stopped);
        assert.strictEqual(stopped!.active, false);

        // Verify persisted
        const loaded = await loadState(redis as any, 'o', 'r', 1);
        assert.strictEqual(loaded!.active, false);
    });

    test('stopping a provisional completion removes the claim without exposing success', async () => {
        const redis = createMockRedis();
        const { state } = await startLoop(redis as any, { owner: 'o', repo: 'r', pr: 1 }, false);
        await saveState(redis as any, { ...state, reviewCompletionClaim: { nonce: 'provisional', headSha: 'reviewed-head' } });
        const stopped = await stopLoop(redis as any, 'o', 'r', 1);
        assert.strictEqual(stopped?.active, false);
        assert.strictEqual(stopped?.reviewCompletionClaim, undefined);
        assert.strictEqual(stopped?.completionStatus, null);
        const loaded = await loadState(redis as any, 'o', 'r', 1);
        assert.strictEqual(loaded?.active, false);
        assert.strictEqual(loaded?.reviewCompletionClaim, undefined);
    });

    test('returns null for non-existent state', async () => {
        const redis = createMockRedis();
        const result = await stopLoop(redis as any, 'no', 'exist', 99);
        assert.strictEqual(result, null);
    });
});

// --- Mode transition verification ---

describe('mode transitions', () => {
    test('review -> fix -> review alternation is enforced', () => {
        const state = createDefaultState({ owner: 'o', repo: 'r', pr: 1, goal: 9, maxCycles: 10 });

        // Start: no lastAction → review
        let decision = determineNextAction(state, null);
        assert.strictEqual(decision.action, 'review');

        // After review → fix
        state.lastAction = 'review';
        decision = determineNextAction(state, 5, 'valid_with_blockers');
        assert.strictEqual(decision.action, 'fix');

        // After fix → review
        state.lastAction = 'fix';
        state.cycleCount = 1;
        decision = determineNextAction(state, 5);
        assert.strictEqual(decision.action, 'review');

        // After review again → fix
        state.lastAction = 'review';
        decision = determineNextAction(state, 6, 'valid_with_blockers');
        assert.strictEqual(decision.action, 'fix');
    });

    test('fix never follows fix', () => {
        const state = createDefaultState({ owner: 'o', repo: 'r', pr: 1, goal: 9 });
        state.lastAction = 'fix';
        state.cycleCount = 1;
        const decision = determineNextAction(state, 4, 'valid_with_blockers');
        assert.strictEqual(decision.action, 'review', 'After fix, next must be review');
    });

    test('a blocker review is followed by a fix', () => {
        const state = createDefaultState({ owner: 'o', repo: 'r', pr: 1, goal: 9 });
        state.lastAction = 'review';
        const decision = determineNextAction(state, 4, 'valid_with_blockers');
        assert.strictEqual(decision.action, 'fix', 'After a blocker review, next must be fix');
    });
});

// --- Serialization round-trip ---

describe('Serialization', () => {
    test('all fields survive JSON round-trip', async () => {
        const redis = createMockRedis();
        const opts: StartLoopOptions = {
            owner: 'integry', repo: 'propr', pr: 1425,
            goal: 9, maxCycles: 10, pauseSeconds: 120, reviewModel: 'claude-opus-4-6',
        };
        const { state } = await startLoop(redis as any, opts, true);

        // Simulate process restart — load from raw JSON
        const raw = redis.store.get(getUltrafixStateKey('integry', 'propr', 1425))!;
        const restored = JSON.parse(raw) as UltrafixLoopState;

        assert.strictEqual(restored.owner, 'integry');
        assert.strictEqual(restored.repo, 'propr');
        assert.strictEqual(restored.pr, 1425);
        assert.strictEqual(restored.goal, 9);
        assert.strictEqual(restored.maxCycles, 10);
        assert.strictEqual(restored.pauseSeconds, 120);
        assert.strictEqual(restored.reviewModel, 'claude-opus-4-6');
        assert.strictEqual(restored.active, true);
        assert.strictEqual(typeof restored.lastActionTimestamp, 'string');
    });
});

describe('shared label transition ownership', () => {
    function createTransitionRedis() {
        const store = new Map<string, string>();
        const expiries = new Map<string, number>();
        return {
            store,
            async set(key: string, value: string, _mode: string, ttl: number, condition: string) {
                if ((expiries.get(key) ?? Infinity) <= Date.now()) {
                    store.delete(key);
                    expiries.delete(key);
                }
                if (condition === 'NX' && store.has(key)) return null;
                store.set(key, value);
                expiries.set(key, Date.now() + ttl);
                return 'OK';
            },
            async eval(_script: string, _keyCount: number, key: string, token: string, ttl?: string) {
                if ((expiries.get(key) ?? Infinity) <= Date.now()) {
                    store.delete(key);
                    expiries.delete(key);
                }
                if (store.get(key) !== token) return 0;
                if (_script.includes("redis.call('PEXPIRE'")) {
                    expiries.set(key, Date.now() + Number(ttl));
                    return 1;
                }
                store.delete(key);
                expiries.delete(key);
                return 1;
            },
        };
    }

    test('serializes startup and teardown transitions for the same PR', async () => {
        const redis = createTransitionRedis();
        const identity = { owner: 'acme', repo: 'web', pr: 42 };
        const order: string[] = [];
        let releaseFirst!: () => void;
        const firstGate = new Promise<void>(resolve => { releaseFirst = resolve; });

        const first = withUltrafixLabelTransition(redis as any, identity, async () => {
            order.push('first-start');
            await firstGate;
            order.push('first-end');
        });
        const second = withUltrafixLabelTransition(redis as any, identity, async () => {
            order.push('second');
        });

        await new Promise(resolve => setTimeout(resolve, 20));
        assert.deepStrictEqual(order, ['first-start']);
        releaseFirst();
        await Promise.all([first, second]);
        assert.deepStrictEqual(order, ['first-start', 'first-end', 'second']);
    });

    test('renews ownership when an operation exceeds its initial lease', async () => {
        const redis = createTransitionRedis();
        const identity = { owner: 'acme', repo: 'web', pr: 43 };
        const order: string[] = [];
        const timing = { ttlMs: 40, renewIntervalMs: 10, waitMs: 500 };

        const first = withUltrafixLabelTransition(redis as any, identity, async () => {
            order.push('first-start');
            await new Promise(resolve => setTimeout(resolve, 120));
            order.push('first-end');
        }, timing);
        await new Promise(resolve => setTimeout(resolve, 60));
        const second = withUltrafixLabelTransition(redis as any, identity, async () => {
            order.push('second');
        }, timing);

        await Promise.all([first, second]);
        assert.deepStrictEqual(order, ['first-start', 'first-end', 'second']);
    });

    test('a delayed removal event preserves state after a newer startup re-adds the label', async () => {
        const redis = createTransitionRedis();
        let cleared = false;
        const result = await clearUltrafixStateForLabelRemoval(
            redis as any,
            { owner: 'acme', repo: 'web', pr: 42 },
            async () => true,
            async () => { cleared = true; },
        );

        assert.strictEqual(result, 'label_present');
        assert.strictEqual(cleared, false);
    });

    test('label removal reports a preserved failed result', async () => {
        const result = await clearUltrafixStateForLabelRemoval(
            createTransitionRedis() as any,
            { owner: 'acme', repo: 'web', pr: 42 },
            async () => false,
            async () => 'kept_failed' as const,
        );

        assert.strictEqual(result, 'kept_failed');
    });

    test('label removal propagates a failed state read instead of reporting it cleared', async () => {
        await assert.rejects(clearUltrafixStateForLabelRemoval(
            createTransitionRedis() as any,
            { owner: 'acme', repo: 'web', pr: 42 },
            async () => false,
            async () => { throw new Error('Failed to load Ultrafix loop state; preserving it after label removal'); },
        ), /preserving it after label removal/);
    });

    test('confirmed current label removal clears state, while failed verification preserves it', async () => {
        const redis = createTransitionRedis();
        let clearCount = 0;
        const clearedResult = await clearUltrafixStateForLabelRemoval(
            redis as any,
            { owner: 'acme', repo: 'web', pr: 42 },
            async () => false,
            async () => { clearCount += 1; },
        );
        const unverifiedResult = await clearUltrafixStateForLabelRemoval(
            redis as any,
            { owner: 'acme', repo: 'web', pr: 42 },
            async () => { throw new Error('GitHub unavailable'); },
            async () => { clearCount += 1; },
        );

        assert.strictEqual(clearedResult, 'cleared');
        assert.strictEqual(unverifiedResult, 'unverified');
        assert.strictEqual(clearCount, 1);
    });
});

describe('declined findings in the finding lifecycle', () => {
    const identity = { owner: 'o', repo: 'r', pr: 77 };

    test('state written before declines were tracked keeps working', async () => {
        const redis = createMockRedis();
        const legacy = { ...createDefaultState(identity), lastAction: 'review' as const, findingLifecycle: {
            '5:F1': { id: 'F1', sourceCommentId: 5, title: 'Old', status: 'selected' as const, firstSeenCycle: 0, lastSeenCycle: 0 },
        } };
        await saveState(redis as never, legacy);
        const afterFix = await recordAction(redis as never, { ...identity, action: 'fix' });
        assert.equal(afterFix!.findingLifecycle!['5:F1'].status, 'addressed');
        const afterReview = await recordReviewFindings(redis as never, { ...identity, findings: [{ id: 'F1', sourceCommentId: 6, title: 'New', reraises: 'F9' }] });
        // A raise of a decline this loop never saw starts its own chain.
        assert.equal(afterReview!.findingLifecycle!['5:F1'].status, 'resolved');
        assert.equal(afterReview!.findingLifecycle!['6:F1'].reraisesKey, '0:F9');
        assert.equal(afterReview!.findingLifecycle!['6:F1'].reraiseCount, 1);
    });

    test('recording the same review twice counts a raise once', async () => {
        const redis = createMockRedis();
        await saveState(redis as never, { ...createDefaultState(identity), findingLifecycle: {
            '5:F2': { id: 'F2', sourceCommentId: 5, title: 'Declined', status: 'declined' as const, firstSeenCycle: 0, lastSeenCycle: 0 },
        } });
        const findings = [{ id: 'F1', sourceCommentId: 6, title: 'Again', reraises: 'f2' }];
        await recordReviewFindings(redis as never, { ...identity, findings });
        const state = await recordReviewFindings(redis as never, { ...identity, findings });
        assert.equal(state!.findingLifecycle!['6:F1'].reraiseCount, 1);
        assert.equal(state!.findingLifecycle!['5:F2'].reraiseCount, 1);
        assert.equal(state!.findingLifecycle!['5:F2'].status, 'declined');
    });

    test('determineNextAction stops on disputed findings before the style and cycle rules', () => {
        const state = { ...createDefaultState(identity), lastAction: 'review' as const, fixCount: 9 };
        const disputed = [{ id: 'F4', declinedId: 'F2', title: 'Cap', reviewerPosition: 'Cap it' }];
        const decision = determineNextAction(state, 6, 'valid_with_blockers', { findingCategories: ['style'], disputedFindings: disputed });
        assert.equal(decision.action, null);
        assert.deepEqual(decision.disputedFindings, disputed);
        assert.match(decision.reason, /^Findings stayed disputed after a decline: F4/);
        // Without disputes the existing rules apply unchanged.
        assert.equal(determineNextAction(state, 6, 'valid_with_blockers', { findingCategories: ['style'] }).styleFindingsOnly, true);
        assert.equal(determineNextAction({ ...state, fixCount: 0 }, 6, 'valid_with_blockers', {}).action, 'fix');
    });
    test('recordReviewFindings keeps a per-review score history and a stall count independent of escalation', async () => {
        const redis = createMockRedis();
        await saveState(redis as never, { ...createDefaultState({ ...identity, maxCycles: 10 }), lastAction: 'review' as const });
        const review = async (score: number | null, blockers: number, isPartial = false, reviewCount = 1) => {
            const current = await loadState(redis as never, identity.owner, identity.repo, identity.pr);
            await saveState(redis as never, { ...current!, reviewCount, fixCount: reviewCount - 1 });
            return recordReviewFindings(redis as never, { ...identity, findings: [], score, review: { blockers, isPartial } });
        };
        assert.equal((await review(5, 3, false, 1))!.stalledReviews, 0);
        assert.equal((await review(5, 2, false, 2))!.stalledReviews, 1);
        // A partial review and one without a score are recorded but leave the count unchanged.
        assert.equal((await review(4, 2, true, 3))!.stalledReviews, 1);
        assert.equal((await review(null, 1, false, 4))!.stalledReviews, 1);
        assert.equal((await review(4, 1, false, 5))!.stalledReviews, 2);
        // Escalation state does not touch the stall count.
        const current = await loadState(redis as never, identity.owner, identity.repo, identity.pr);
        await saveState(redis as never, { ...current!, escalation: {
            models: ['base'], patience: 1, maxReasoningLevels: 0, modelIndex: 0, current: { model: 'base', levels: [] },
            climbs: 0, bestScore: 5, stalledReviews: 0, exhausted: false,
        } });
        assert.equal((await review(5, 1, false, 6))!.stalledReviews, 3);
        const improved = await review(6, 0, false, 7);
        assert.equal(improved!.stalledReviews, 0);
        assert.equal(improved!.stallBestScore, 6);
        assert.deepEqual(improved!.scoreHistory, [
            { cycle: 1, score: 5, blockers: 3 }, { cycle: 2, score: 5, blockers: 2 }, { cycle: 3, score: 4, blockers: 2, partial: true },
            { cycle: 4, score: null, blockers: 1 }, { cycle: 5, score: 4, blockers: 1 }, { cycle: 6, score: 5, blockers: 1 },
            { cycle: 7, score: 6, blockers: 0 },
        ]);
    });

    test('determineNextAction stops a stalled loop before another fix, and only when the limit is on', () => {
        const state = { ...createDefaultState(identity), lastAction: 'review' as const, reviewCount: 7, fixCount: 6, maxCycles: 10, stalledReviews: 4, stallBestScore: 6 };
        const stalled = determineNextAction(state, 6, 'valid_with_blockers', { findingCategories: ['correctness'], stallLimit: 4 });
        assert.equal(stalled.action, null);
        assert.equal(stalled.stalled, true);
        assert.equal(stalled.reason, 'Review score stopped improving: no improvement for 4 reviews since the best score of 6/10 (stall limit 4)');
        assert.equal(determineNextAction(state, 6, 'valid_with_blockers', { findingCategories: ['correctness'], stallLimit: 5 }).action, 'fix');
        assert.equal(determineNextAction(state, 6, 'valid_with_blockers', { findingCategories: ['correctness'], stallLimit: 0 }).action, 'fix');
        assert.equal(determineNextAction(state, 6, 'valid_with_blockers', { findingCategories: ['correctness'] }).action, 'fix');
        // A loop that reaches its goal is unaffected.
        assert.match(determineNextAction(state, 9, 'valid_clean', { stallLimit: 4 }).reason, /reaches goal/);
        // A state saved before the stall stop has no count and goes on.
        const legacy = { ...createDefaultState(identity), lastAction: 'review' as const };
        delete (legacy as Partial<UltrafixLoopState>).stalledReviews;
        assert.equal(determineNextAction(legacy, 5, 'valid_with_blockers', { findingCategories: ['correctness'], stallLimit: 4 }).action, 'fix');
    });

    test('a loop state saved before the score history loads and records its next review', async () => {
        const redis = createMockRedis();
        const legacy = JSON.parse(JSON.stringify({ ...createDefaultState(identity), lastAction: 'review', reviewCount: 2, fixCount: 1, cycleCount: 1, lastReviewScore: 5 }));
        await redis.set(getUltrafixStateKey(identity.owner, identity.repo, identity.pr), JSON.stringify(legacy));
        const state = await recordReviewFindings(redis as never, { ...identity, findings: [], score: 5, review: { blockers: 2, isPartial: false } });
        assert.deepEqual(state!.scoreHistory, [{ cycle: 2, score: 5, blockers: 2 }]);
        assert.equal(state!.stalledReviews, 0);
        assert.equal(state!.stallBestScore, 5);
    });
});

describe('Ultrafix validation step', () => {
    const base = (overrides: Partial<UltrafixLoopState> = {}): UltrafixLoopState => ({
        ...createDefaultState({ owner: 'o', repo: 'r', pr: 1, maxCycles: 3, validation: 'static' }),
        reviewCount: 1, fixCount: 0, cycleCount: 0, lastAction: 'validate', ...overrides,
    });

    test('a loop keeps its validation mode; off and an absent mode are not stored', () => {
        assert.equal(createDefaultState({ owner: 'o', repo: 'r', pr: 1, validation: 'on_stall' }).validationMode, 'on_stall');
        assert.equal('validationMode' in createDefaultState({ owner: 'o', repo: 'r', pr: 1, validation: 'off' }), false);
        assert.equal('validationMode' in createDefaultState({ owner: 'o', repo: 'r', pr: 1 }), false);
    });

    test('after a validation that declined every selected finding the next step is a review', () => {
        const decision = determineNextAction(base({ lastValidation: { remaining: 0, declined: 2 } }), null);
        assert.equal(decision.action, 'review');
    });

    test('after a validation that left findings, or failed, the next step is the fix', () => {
        assert.equal(determineNextAction(base({ lastValidation: { remaining: 1, declined: 1 } }), null).action, 'fix');
        const failed = determineNextAction(base({ lastValidation: { remaining: null, declined: 0, failed: true } }), null);
        assert.equal(failed.action, 'fix');
        assert.match(failed.reason, /Validation failed/);
    });

    test('the cycle limit after a validation counts reviews and fixes only', () => {
        assert.equal(determineNextAction(base({ fixCount: 3, lastValidation: { remaining: 1, declined: 0 } }), null).action, null);
        assert.equal(determineNextAction(base({ reviewCount: 3, lastValidation: { remaining: 0, declined: 1 } }), null).action, null);
        assert.equal(determineNextAction(base({ reviewCount: 3, fixCount: 2, lastValidation: { remaining: 1, declined: 0 } }), null).action, 'fix');
    });

    test('recording a validation leaves the step counts alone, and the next step clears its result', async () => {
        const store = new Map<string, string>();
        const redis = { async get(key: string) { return store.get(key) ?? null; }, async set(key: string, value: string) { store.set(key, value); return 'OK'; } };
        await saveState(redis as never, base({ lastAction: 'review' }));

        const validated = await recordAction(redis as never, { owner: 'o', repo: 'r', pr: 1, action: 'validate', validation: { remaining: 0, declined: 1 },
            declinedFindings: [{ findingId: 'F2', commentId: 9, reason: 'not_reproduced', explanation: 'ran it; no failure' }] });
        assert.deepEqual([validated?.reviewCount, validated?.fixCount, validated?.cycleCount, validated?.lastAction], [1, 0, 0, 'validate']);
        assert.deepEqual(validated?.lastValidation, { remaining: 0, declined: 1 });
        assert.equal(validated?.findingLifecycle?.['9:F2']?.status, 'declined');

        const reviewed = await recordAction(redis as never, { owner: 'o', repo: 'r', pr: 1, action: 'review' });
        assert.equal(reviewed?.reviewCount, 2);
        assert.equal('lastValidation' in (reviewed ?? {}), false);
    });
});
