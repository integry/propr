import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { closeConnection } from '../packages/core/src/db/connection.ts';
import { createSessionIdCallback, executionStartedReason } from '../src/jobs/issueJobCallbacks.ts';
import { createSessionIdCallbackForPR } from '../src/jobs/prCommentJobHelpers.ts';

// The job modules open the instance database on import.
after(() => closeConnection());

// A Codex run on a Fly Machine runner showed "Claude execution started" in its timeline: the
// transition into execution named Claude for every agent.
test('the execution-started reason names the run\'s agent, or a neutral "Agent"', () => {
    assert.equal(executionStartedReason('codex'), 'Codex execution started');
    assert.equal(executionStartedReason('opencode'), 'OpenCode execution started');
    assert.equal(executionStartedReason('claude'), 'Claude execution started');
    assert.equal(executionStartedReason(undefined), 'Agent execution started');
});

test('the issue and PR session callbacks record the run\'s agent in the timeline', async () => {
    const cwd = process.cwd();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'execution-reason-'));
    process.chdir(dir);
    try {
        const reasons: string[] = [];
        const stateManager = {
            getTaskState: async () => ({ state: 'processing' }),
            updateTaskState: async (_taskId: string, _state: string, update: { reason: string }) => { reasons.push(update.reason); },
            updateHistoryMetadata: async () => {},
        };
        const logger = { info() {}, warn() {}, error() {}, debug() {} };
        const redisClient = { set: async () => 'OK' };
        const common = { stateManager, correlatedLogger: logger, redisClient } as never;
        await createSessionIdCallback('t1', { number: 1, repoOwner: 'o', repoName: 'r' } as never,
            { ...(common as object), modelName: 'gpt', agentType: 'codex' } as never)('s1');
        await createSessionIdCallbackForPR('t2', { pullRequestNumber: 2, repoOwner: 'o', repoName: 'r' },
            { ...(common as object), llm: 'm', agentType: 'opencode' } as never)('s2');
        await createSessionIdCallbackForPR('t3', { pullRequestNumber: 3, repoOwner: 'o', repoName: 'r' },
            { ...(common as object), llm: 'm' } as never)('s3');
        assert.deepEqual(reasons, ['Codex execution started', 'OpenCode execution started', 'Agent execution started']);
    } finally {
        process.chdir(cwd);
        fs.rmSync(dir, { recursive: true, force: true });
    }
});
