import assert from 'node:assert/strict';
import test from 'node:test';
import { jobDataForStorage } from '../src/jobs/agentCapacitySnapshot.js';
import { replayJobData, type ReplayJobData } from '../src/taskReplacement/store.js';

test('task snapshots omit private scopes; a new task never inherits a provider login pin', () => {
    const unscoped = { requestedAlias: 'operator-pool', directAlias: 'physical', memberId: 'legacy' };
    const scoped = { requestedAlias: 'accounts-codex', directAlias: 'codex-tg', memberId: 'member', accountScope: 'worker-only' };
    const data = { agentCapacitySelections: [scoped, unscoped], number: 12, repoName: 'fixture' };
    const history = jobDataForStorage(data, 'history');
    assert.doesNotMatch(JSON.stringify(history), /worker-only|accountScope/);
    assert.deepEqual('agentCapacitySelections' in history ? history.agentCapacitySelections : undefined, [{ requestedAlias: 'accounts-codex', directAlias: 'codex-tg', memberId: 'member' }, unscoped]);
    const replay = replayJobData(data as ReplayJobData);
    assert.deepEqual(replay.agentCapacitySelections, [unscoped]);
    assert.deepEqual(data.agentCapacitySelections, [scoped, unscoped]);
});
