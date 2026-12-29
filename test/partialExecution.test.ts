import assert from 'node:assert';
import { Redis } from 'ioredis';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { closeConnection } from '@propr/core';
import {
    executeDockerCommand,
    runWithExecutionAbortSignal,
    type ExecutionResult,
} from '../packages/core/src/claude/docker/dockerExecutor.js';
import { parseStreamJsonOutput } from '../packages/core/src/claude/claudeHelpers.js';
import { processDockerResult } from '../packages/core/src/agents/impl/utils/dockerResultProcessor.js';
import {
    isIncompleteAgentExecution,
    resolveAgentTerminationReason,
} from '../packages/core/src/agents/termination.js';
import { generateCompletionComment } from '../packages/core/src/utils/github/logFiles.js';
import { buildCompletionComment } from '../src/jobs/prCompletionComment.js';
import { formatFollowupPublicationComment, normalCompletionHandoffMarkers } from '../src/jobs/followupHandoffMarker.js';
import { getPostExecutionDisposition } from '../src/jobs/prCommentPostExecution.js';
import { getTaskCompletionStatus } from '../src/jobs/issueJob/completion.js';
import { buildCommitMessage } from '../src/jobs/prCommentJobUtils.js';
import { buildIssueReference } from '../src/jobs/issueJobHelpers.js';
import type { ClaudeCodeResponse } from '../packages/core/src/claude/claudeService.js';

after(async () => {
    await closeConnection();
});

function executionResult(stdout: string, overrides: Partial<ExecutionResult> = {}): ExecutionResult {
    return {
        stdout,
        stderr: '',
        exitCode: 0,
        messageTimestamps: new Map(),
        ...overrides,
    };
}

function partialClaudeResult(reason: 'timeout' | 'max_turns'): ClaudeCodeResponse {
    return {
        success: false,
        executionTime: 60_000,
        output: null,
        logs: '',
        exitCode: null,
        finalResult: reason === 'max_turns'
            ? { type: 'result', subtype: 'error_max_turns' }
            : null,
        modifiedFiles: ['src/feature.ts', 'test/feature.test.ts'],
        commitMessage: null,
        summary: 'Implemented the main feature path and added initial tests.',
        error: reason === 'timeout' ? 'Command timed out after 60000ms' : 'Maximum turns reached',
        terminationReason: reason,
    };
}

describe('partial agent execution', () => {
    test('preserves buffered output when the execution deadline is reached', async () => {
        const result = await executeDockerCommand(process.execPath, [
            '-e',
            'process.stdout.write("partial-agent-output"); setInterval(() => {}, 1000);',
        ], { timeout: 200, preserveOutputOnTimeout: true });

        assert.strictEqual(result.timedOut, true);
        assert.strictEqual(result.timeoutMs, 200);
        assert.match(result.stdout, /partial-agent-output/);
        assert.match(result.stderr, /Command timed out after 200ms/);
    });

    test('terminates nested agent commands when protected execution ownership is lost', async () => {
        const controller = new AbortController();
        const leaseError = new Error('lease superseded');
        const execution = runWithExecutionAbortSignal(controller.signal, () => executeDockerCommand(
            process.execPath,
            ['-e', 'setInterval(() => {}, 1000);'],
            { timeout: 10_000 },
        ));
        setTimeout(() => controller.abort(leaseError), 50);

        await assert.rejects(execution, error => error === leaseError);
    });

    test('does not spawn a command after protected execution ownership is already lost', async () => {
        const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'propr-pre-aborted-execution-'));
        const sentinel = path.join(tempDir, 'spawned');
        const controller = new AbortController();
        const leaseError = new Error('lease already superseded');
        controller.abort(leaseError);

        try {
            await assert.rejects(
                runWithExecutionAbortSignal(controller.signal, () => executeDockerCommand(
                    process.execPath,
                    ['-e', `require('node:fs').writeFileSync(${JSON.stringify(sentinel)}, 'spawned')`],
                )),
                error => error === leaseError,
            );
            assert.equal(fs.existsSync(sentinel), false);
        } finally {
            fs.rmSync(tempDir, { recursive: true, force: true });
        }
    });

    test('rejects when an ownership callback reports a superseded attempt', async () => {
        const superseded = new Error('superseded callback');
        superseded.name = 'SupersededTaskAttemptError';

        await assert.rejects(
            executeDockerCommand(process.execPath, [
                '-e',
                'console.log(JSON.stringify({type:"assistant",session_id:"session-old"}))',
            ], {
                onSessionId: async () => { throw superseded; },
            }),
            error => error === superseded,
        );
    });

    test('waits for a delayed ownership callback before completing execution', async () => {
        const superseded = new Error('delayed superseded callback');
        superseded.name = 'SupersededTaskAttemptError';

        await assert.rejects(
            executeDockerCommand(process.execPath, [
                '-e',
                'console.log(JSON.stringify({type:"assistant",session_id:"session-old"}))',
            ], {
                onSessionId: async () => {
                    await new Promise(resolve => setTimeout(resolve, 50));
                    throw superseded;
                },
            }),
            error => error === superseded,
        );
    });

    test('detects an early provider session when its JSON line spans stdout chunks', async () => {
        let observed: string | undefined;
        await executeDockerCommand(process.execPath, [
            '-e',
            'process.stdout.write("{\\\"type\\\":\\\"thread.started\\\",\\\"thread_"); setTimeout(() => process.stdout.write("id\\\":\\\"thread-split\\\"}\\n"), 10);',
        ], {
            onSessionId: async sessionId => { observed = sessionId; },
        });
        assert.equal(observed, 'thread-split');
    });

    test('awaits the Antigravity session callback exactly once', async () => {
        let callbacks = 0;
        let callbackComplete = false;
        await executeDockerCommand(process.execPath, [
            '-e',
            `console.log(JSON.stringify({event:'init',conversation_id:'agy-session',init:{model:'gemini'}}));
             console.log(JSON.stringify({event:'result',result:{conversation_id:'agy-session',status:'SUCCESS'}}));`,
        ], {
            onSessionId: async (sessionId, conversationId) => {
                callbacks += 1;
                assert.equal(sessionId, 'agy-session');
                assert.equal(conversationId, 'agy-session');
                await new Promise(resolve => setTimeout(resolve, 25));
                callbackComplete = true;
            },
        });
        assert.equal(callbacks, 1);
        assert.equal(callbackComplete, true);
    });

    test('bounds provider stdout by bytes and drops an oversized record', async () => {
        const result = await executeDockerCommand(process.execPath, [
            '-e',
            `process.stdout.write(JSON.stringify({type:'message',text:'😀'.repeat(300000)}) + '\\n');
             process.stdout.write(JSON.stringify({type:'result',result:'complete'}) + '\\n');`,
        ]);
        assert.ok(Buffer.byteLength(result.stdout) <= 1024 * 1024);
        assert.doesNotMatch(result.stdout, /"type":"message"/);
        assert.match(result.stdout, /"type":"result"/);
        for (const line of result.stdout.split('\n').filter(Boolean)) assert.doesNotThrow(() => JSON.parse(line));
    });

    test('does not convert a delayed ownership callback failure into a timeout result', async () => {
        const superseded = new Error('delayed callback superseded timed-out attempt');
        superseded.name = 'SupersededTaskAttemptError';

        await assert.rejects(
            executeDockerCommand(process.execPath, [
                '-e',
                'console.log(JSON.stringify({type:"assistant",session_id:"session-old"})); setInterval(() => {}, 1000);',
            ], {
                timeout: 200,
                preserveOutputOnTimeout: true,
                onSessionId: async () => {
                    await new Promise(resolve => setTimeout(resolve, 350));
                    throw superseded;
                },
            }),
            error => error === superseded,
        );
    });

    test('preserves the first ownership failure when a callback rejects later', async () => {
        const controller = new AbortController();
        const leaseError = new Error('lease lost before callback rejection');
        const superseded = new Error('later superseded callback');
        let markCallbackStarted: () => void = () => {};
        let releaseCallback: () => void = () => {};
        const callbackStarted = new Promise<void>(resolve => { markCallbackStarted = resolve; });
        const callbackRelease = new Promise<void>(resolve => { releaseCallback = resolve; });
        const execution = runWithExecutionAbortSignal(controller.signal, () => executeDockerCommand(
            process.execPath,
            ['-e', 'console.log(JSON.stringify({type:"assistant",session_id:"session-old"})); setInterval(() => {}, 1000);'],
            {
                timeout: 10_000,
                onSessionId: async () => {
                    markCallbackStarted();
                    await callbackRelease;
                    throw superseded;
                },
            },
        ));
        const rejection = assert.rejects(execution, error => error === leaseError);

        await callbackStarted;
        controller.abort(leaseError);
        releaseCallback();

        await rejection;
    });

    test('retains Claude max-turn metadata and the latest assistant update', () => {
        const stdout = [
            JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'Implemented the parser; validation remains.' }] } }),
            JSON.stringify({ type: 'result', subtype: 'error_max_turns', is_error: true, num_turns: 12 }),
        ].join('\n');
        const result = executionResult(stdout, { exitCode: 1 });

        const parsed = parseStreamJsonOutput(result);
        const processed = processDockerResult(result, 'Implement the feature', 'claude-test', 1_000).response;

        assert.strictEqual(parsed.finalResult?.subtype, 'error_max_turns');
        assert.strictEqual(parsed.finalResult?.num_turns, 12);
        assert.strictEqual(processed.terminationReason, 'max_turns');
        assert.match(processed.summary || '', /validation remains/);
    });

    test('recovers partial output from a Bun crash after Claude started', () => {
        const stdout = JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'Implemented the fix; tests are still running.' }] } });
        const stderr = 'ProPR repo setup hook completed\npanic(main thread): Segmentation fault at address 0x0\noh no: Bun has crashed. This indicates a bug in Bun, not your code.';
        const response = processDockerResult(executionResult(stdout, { exitCode: 132, stderr }), 'Fix it', 'claude-test', 2_000).response;
        assert.equal(response.success, false);
        assert.equal(response.terminationReason, 'runtime_crash');
        assert.match(response.summary || '', /tests are still running/);
        assert.equal(getPostExecutionDisposition({ ...partialClaudeResult('timeout'), terminationReason: response.terminationReason }), 'partial');
        for (const result of [
            executionResult('', { exitCode: 132, stderr }),
            executionResult(stdout, { exitCode: 1, stderr: 'Authentication failed' }),
            executionResult(stdout, { exitCode: 0, stderr }),
        ]) {
            assert.equal(processDockerResult(result, 'Fix it', 'claude-test', 2_000).response.terminationReason, undefined);
        }
    });

    test('classifies recognized interruptions without accepting unrelated failures', () => {
        assert.strictEqual(resolveAgentTerminationReason({ error: 'Command timed out after 86400000ms' }), 'timeout');
        assert.strictEqual(resolveAgentTerminationReason({ subtype: 'error_max_turns' }), 'max_turns');
        assert.strictEqual(isIncompleteAgentExecution({ success: false, terminationReason: 'timeout' }), true);
        assert.strictEqual(isIncompleteAgentExecution({ success: false, error: 'Connection timeout contacting provider' }), false);
        assert.strictEqual(isIncompleteAgentExecution({ success: false, error: 'Authentication failed' }), false);
        assert.strictEqual(getPostExecutionDisposition(partialClaudeResult('timeout')), 'partial');
        assert.strictEqual(getPostExecutionDisposition({ ...partialClaudeResult('timeout'), success: true }), 'complete');
        assert.strictEqual(getPostExecutionDisposition({ ...partialClaudeResult('timeout'), terminationReason: undefined, error: 'Authentication failed' }), 'failed');
        assert.strictEqual(getTaskCompletionStatus(partialClaudeResult('timeout'), {
            success: true,
            pr: { number: 7, url: 'https://example.test/pr/7', title: 'Partial work' },
            updatedLabels: [],
        }), 'partial_with_pr');
        assert.strictEqual(buildIssueReference(42, true, partialClaudeResult('timeout')), 'Addresses #42');
        assert.strictEqual(buildIssueReference(42, true, { ...partialClaudeResult('timeout'), success: true, terminationReason: undefined, error: undefined }), 'Closes #42');
    });

    test('marks an initial PR summary as incomplete and lists remaining review work', async () => {
        const comment = await generateCompletionComment(partialClaudeResult('timeout'), {
            number: 42,
            repoOwner: 'acme',
            repoName: 'widgets',
        });

        assert.match(comment, /AI Processing Incomplete/);
        assert.match(comment, /Partial work published for review/);
        assert.match(comment, /Work completed before interruption/);
        assert.match(comment, /Remaining work/);
        assert.doesNotMatch(comment, /AI Processing Failed/);
    });

    test('reports a partial follow-up commit instead of claiming full completion', async () => {
        const result = partialClaudeResult('max_turns');
        const requestedComments = [{ id: 99, body: 'Please add validation', author: 'reviewer', createdAt: new Date().toISOString(), acceptedBodySha256: 'a'.repeat(64) }];
        const commitMessage = buildCommitMessage({
            changesSummary: result.summary || '',
            unprocessedComments: requestedComments,
            pullRequestNumber: 7,
            claudeResult: result,
            llm: 'claude-test',
            authorsText: '@reviewer',
        });
        const comment = await buildCompletionComment(
            { commitHash: 'abcdef1234567890' },
            requestedComments,
            {
                changesSummary: result.summary || '',
                commitMessage,
                llm: 'claude-test',
                authorsText: '@reviewer',
                taskUrl: 'https://propr.example/tasks?task=partial-recovery',
            },
            result,
        );

        assert.match(comment, /Applied partial follow-up changes/);
        assert.match(comment, /This work may be incomplete/);
        assert.match(comment, /Last Agent Update/);
        assert.match(comment, /Remaining Work/);
        assert.match(commitMessage, /Partial execution:/);
        assert.doesNotMatch(comment, /Applied the requested follow-up changes/);

        const markers = normalCompletionHandoffMarkers({ repository: 'acme/widgets', pull_request: 7, incarnation: 'fixture' });
        const status = 'Implementation destination: [continuation PR #38](https://github.com/acme/widgets/pull/38). Original discussion: https://github.com/acme/widgets/pull/7.';
        const published = formatFollowupPublicationComment(comment, markers, status);
        assert.ok(published.startsWith(markers + '\n\n'));
        const paragraphs = published.slice(markers.length + 2).split('\n\n');
        assert.match(paragraphs[0], /^⚠️ \*\*Applied partial follow-up changes\*\*.*href="https:\/\/propr\.example\/tasks\?task=partial-recovery"/);
        assert.equal(paragraphs[1], status);
        assert.match(paragraphs[2], /> \[!WARNING\]\n> \*\*This work may be incomplete\./);
        assert.match(published, /<!-- propr:work-evidence phase=completed trigger-comment-ids=99 -->/);
        assert.doesNotMatch(published, /propr:accepted-request/);
        assert.equal(published.split('https://propr.example/tasks?task=partial-recovery').length - 1, 1);
    });
});

for (const command of [process.execPath, '/missing-live-output-test-executable']) {
    test(`final publication failure preserves the process result (${command})`, { timeout: 5000 }, async t => {
        t.mock.method(Redis.prototype, 'connect', async () => undefined);
        t.mock.method(Redis.prototype, 'get', async () => null);
        t.mock.method(Redis.prototype, 'eval', async () => { throw new Error('Redis unavailable'); });
        const execution = executeDockerCommand(command, ['-e', 'process.stdout.write("final")'], {
            taskId: 'failed-final-publication', streamToRedis: true,
        });
        if (command === process.execPath) assert.equal((await execution).exitCode, 0);
        else await assert.rejects(execution, /ENOENT/);
    });
}


test('publication failure does not obscure lost execution authority', async t => {
    t.mock.method(Redis.prototype, 'connect', async () => undefined);
    t.mock.method(Redis.prototype, 'get', async () => null);
    t.mock.method(Redis.prototype, 'eval', async () => { throw new Error('Redis unavailable'); });
    const superseded = new Error('superseded callback');
    superseded.name = 'SupersededTaskAttemptError';
    await assert.rejects(executeDockerCommand(process.execPath, [
        '-e', 'console.log(JSON.stringify({type:"assistant",session_id:"old-session"}))',
    ], {
        taskId: 'superseded-publication', streamToRedis: true,
        onSessionId: async () => { throw superseded; },
    }), error => error === superseded);
});

test('final Redis publication retries a transient failure without failing a successful process', async t => {
    let attempts = 0;
    t.mock.method(Redis.prototype, 'connect', async () => undefined);
    t.mock.method(Redis.prototype, 'get', async () => null);
    t.mock.method(Redis.prototype, 'quit', async () => 'OK');
    t.mock.method(Redis.prototype, 'eval', async () => {
        if (++attempts === 1) throw new Error('temporary outage');
        return 1;
    });
    const result = await executeDockerCommand(process.execPath, ['-e', 'process.stdout.write("final")'], {
        taskId: 'transient-final-publication', streamToRedis: true,
    });
    assert.equal(result.exitCode, 0);
    assert.equal(result.stdout, 'final');
    assert.equal(attempts, 2);
});
