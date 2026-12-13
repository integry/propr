import assert from 'node:assert/strict';
import { after, describe, mock, test } from 'node:test';
import { closeConnection } from '@propr/core';
import {
    checkLabelConditions,
    ensureProcessingLabel,
    getAuthenticatedClient,
} from '../src/jobs/issueJob/github.ts';
import {
    createConfiguredMainWorker,
    createMainJobProcessor,
    type MainJobProcessors,
} from '../src/workerFactory.ts';
import { replayJobData } from '../src/taskReplacement/store.ts';

after(async () => {
    await closeConnection();
});

function createJobContext() {
    return {
        jobId: 'job-1',
        jobName: 'processGitHubIssue',
        issueRef: { number: 42, repoOwner: 'integry', repoName: 'propr' },
        correlationId: 'correlation-1',
        correlatedLogger: { warn: mock.fn() },
        stateManager: { markTaskFailed: mock.fn(async () => {}) },
        agentAlias: 'claude',
        modelName: 'test-model',
        taskId: 'task-1',
        AI_PROCESSING_TAG: 'AI-processing',
        AI_DONE_TAG: 'AI-done',
        AI_WAITING_TAG: 'AI-waiting',
        AI_PRIMARY_TAG: 'AI',
        PR_LABEL: 'propr',
    };
}

function createProcessorMocks(result: object = { status: 'complete' }) {
    return {
        processGitHubIssueJob: mock.fn(async () => result),
        processPullRequestCommentJob: mock.fn(async () => result),
        processTaskImportJob: mock.fn(async () => result),
        processSystemTaskJob: mock.fn(async () => result),
        processMergeConflictJob: mock.fn(async () => result),
        processGoalJob: mock.fn(async () => result),
        processAgentRunJob: mock.fn(async () => result),
        processAgentActionJob: mock.fn(async () => result),
    };
}

describe('worker behavioral contracts', () => {
    test('label gating skips missing-primary and completed issues', () => {
        const context = createJobContext();
        assert.deepEqual(checkLabelConditions(['bug'], context as never), {
            skip: true,
            reason: 'Primary tag missing',
            terminalReason: 'cancelled_label_removed',
        });
        assert.deepEqual(checkLabelConditions(['AI', 'AI-done'], context as never), {
            skip: true,
            reason: 'Already done',
            terminalReason: 'skipped_issue_done',
        });
        assert.deepEqual(checkLabelConditions(['AI'], context as never), { skip: false });
    });

    test('a done label from a sibling model of the same dispatch does not skip the job', () => {
        const dispatched = (labels: string[]) => ({
            ...createJobContext(),
            issueRef: { number: 42, repoOwner: 'integry', repoName: 'propr', isChildJob: true, dispatchId: 'dispatch-1', dispatchIssueLabels: labels },
        });
        assert.deepEqual(checkLabelConditions(['AI', 'AI-done'], dispatched(['AI']) as never, 'pending'), { skip: false });
        // A replacement drops the delivery's issue snapshot but keeps the dispatch's first-seen labels.
        const replacement = dispatched(['AI']);
        const replayed = { ...replacement, issueRef: replayJobData({ ...replacement.issueRef, issuePayload: { labels: [{ name: 'AI-done' }] } } as never) };
        assert.deepEqual(checkLabelConditions(['AI', 'AI-done'], replayed as never, 'pending'), { skip: false });
        // A duplicate of a sibling that already completed, or a dispatch that already saw the issue done, is stale.
        assert.equal(checkLabelConditions(['AI', 'AI-done'], dispatched(['AI']) as never, 'completed').skip, true);
        assert.equal(checkLabelConditions(['AI', 'AI-done'], dispatched(['AI', 'AI-done']) as never, 'pending').skip, true);
    });

    test('processing-label behavior adds the tag once and preserves an existing tag', async () => {
        const context = createJobContext();
        const addLabel = mock.fn(async () => {});
        await ensureProcessingLabel(['AI'], context as never, {} as never, addLabel as never);
        assert.equal(addLabel.mock.calls.length, 1);
        assert.equal(addLabel.mock.calls[0].arguments[1], 'AI-processing');

        await ensureProcessingLabel(['AI', 'AI-processing'], context as never, {} as never, addLabel as never);
        assert.equal(addLabel.mock.calls.length, 1);
    });

    test('a new ordinary child records the label only after confirmation, before work begins', async () => {
        const updateIssueRef = mock.fn(async () => ({ state: 'processing' }));
        const context = { ...createJobContext(), stateManager: { updateIssueRef }, processingLabelPending: true };
        await assert.rejects(ensureProcessingLabel(['AI'], context as never, {} as never, async () => false), /confirm/);
        assert.equal(context.processingLabelPending, true);
        assert.equal(updateIssueRef.mock.callCount(), 0);
        await ensureProcessingLabel(['AI'], context as never, {} as never, async () => true);
        assert.deepEqual(updateIssueRef.mock.calls[0].arguments, [context.taskId, { processingLabelPending: false }]);
        assert.equal(context.processingLabelPending, false);
    });

    test('a crash recording the label cannot turn an uncertain write into cleanup authority', async () => {
        const context = { ...createJobContext(), stateManager: { updateIssueRef: async () => null }, processingLabelPending: true };
        await assert.rejects(ensureProcessingLabel(['AI'], context as never, {} as never, async () => true), /record/);
        assert.equal(context.processingLabelPending, true);
    });

    test('authentication failures mark the task failed and remain observable', async () => {
        const context = createJobContext();
        const authError = new Error('Auth failed');
        await assert.rejects(
            getAuthenticatedClient(
                context as never,
                async () => { throw authError; },
                async operation => operation(),
                (_error, _context, metadata) => {
                    // Passing issueRef to handleError starts a second authentication,
                    // deletes the processing label and posts a failure to GitHub.
                    assert.deepEqual(metadata, { correlationId: context.correlationId });
                    return { category: 'authentication' };
                },
            ),
            authError,
        );
        assert.equal(context.stateManager.markTaskFailed.mock.calls.length, 1);
        assert.equal(context.stateManager.markTaskFailed.mock.calls[0].arguments[0], 'task-1');
        assert.equal(context.stateManager.markTaskFailed.mock.calls[0].arguments[1], authError);
    });

    test('runtime processor dispatches every supported job type and rejects unknown jobs', async () => {
        const processors = createProcessorMocks();
        const processJob = createMainJobProcessor(processors as unknown as MainJobProcessors);
        const names = [
            ['processGitHubIssue', 'processGitHubIssueJob'],
            ['processPullRequestComment', 'processPullRequestCommentJob'],
            ['processTaskImport', 'processTaskImportJob'],
            ['processSystemTask', 'processSystemTaskJob'],
            ['processMergeConflict', 'processMergeConflictJob'],
            ['processGoal', 'processGoalJob'],
            ['processAgentRun', 'processAgentRunJob'],
            ['processAgentAction', 'processAgentActionJob'],
        ] as const;

        for (const [jobName, processorName] of names) {
            await processJob({ name: jobName } as never);
            assert.equal(processors[processorName].mock.calls.length, 1);
        }
        await assert.rejects(processJob({ name: 'unknown' } as never), /Unknown job type: unknown/);
    });

    test('worker construction attaches hooks before starting the paused worker', async () => {
        const startupOrder: string[] = [];
        const fakeWorker = {
            close: mock.fn(async () => {}),
            run: mock.fn(async () => { startupOrder.push('run'); }),
            emit: mock.fn(),
        };
        let capturedProcessor: ((job: never) => Promise<unknown>) | undefined;
        const workerFactory = mock.fn(async (queueName: string, processor: typeof capturedProcessor, options: { concurrency: number; autorun: boolean }) => {
            assert.equal(queueName, 'test-queue');
            assert.deepEqual(options, { concurrency: 7, autorun: false });
            capturedProcessor = processor;
            return fakeWorker;
        });
        const processors = createProcessorMocks({ status: 'constructed' });

        const worker = await createConfiguredMainWorker({
            queueName: 'test-queue',
            concurrency: 7,
            workerFactory: workerFactory as never,
            processors: processors as unknown as MainJobProcessors,
            beforeRun: () => { startupOrder.push('listeners'); },
        });

        assert.equal(worker, fakeWorker);
        assert.equal(workerFactory.mock.calls.length, 1);
        assert.ok(capturedProcessor);
        assert.deepEqual(startupOrder, ['listeners', 'run']);
        assert.deepEqual(await capturedProcessor({ name: 'processSystemTask' } as never), { status: 'constructed' });
    });
});

test('a stop during label publication retains local cleanup authority but does not start work', async () => {
    const stateManager = { updateIssueRef: async () => ({ state: 'cancelled', terminalReason: 'cancelled_by_user' }) };
    const context = { ...createJobContext(), stateManager, processingLabelPending: true };
    const decision = await ensureProcessingLabel(['AI'], context as never, {} as never, async () => true);
    assert.deepEqual(decision, { status: 'cancelled', reason: 'cancelled_by_user' });
    assert.equal(context.processingLabelPending, false);
});

test('a 422 already-exists response is not a successful initial processing claim', async () => {
    const octokit = { request: async () => { throw Object.assign(new Error('Label already exists'), { status: 422 }); } };
    const context = { ...createJobContext(), processingLabelPending: true, correlatedLogger: { warn() {}, debug() {} } };
    await assert.rejects(ensureProcessingLabel(['AI'], context as never, octokit as never), /confirm/);
    await assert.rejects(ensureProcessingLabel(['AI', 'AI-processing'], context as never, octokit as never), /existing/);
    assert.equal(context.processingLabelPending, true);
    const { safeAddLabel } = await import('../packages/core/src/utils/github/labelOperations.js');
    assert.equal(await safeAddLabel({ octokit, logger: context.correlatedLogger } as never, 'AI-processing'), true);
});
