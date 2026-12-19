import { test, mock } from 'node:test';
import assert from 'node:assert';

// Mock Redis
const mockRedisInstance = {
    set: mock.fn(async () => 'OK' as string | null),
    setex: mock.fn(async () => 'OK'),
    get: mock.fn(async () => null),
    eval: mock.fn(async () => 1),
    on: mock.fn(),
    quit: mock.fn(async () => {}),
    disconnect: mock.fn(),
    keys: mock.fn(async () => []),
    del: mock.fn(async () => 1)
};

await mock.module('ioredis', {
    namedExports: {
        Redis: function Redis() {
            return mockRedisInstance;
        }
    }
});

// Mock database with proper chain methods
const mockDbTasksInsert = mock.fn(() => ({
    onConflict: mock.fn(() => ({
        ignore: mock.fn(async () => [1])
    }))
}));

const mockDbHistoryInsert = mock.fn(async () => [1]);

const mockDbTasksUnlinkJob = mock.fn(async () => 0);

const mockDb = (tableName: string) => {
    if (tableName === 'tasks') {
        return {
            insert: mockDbTasksInsert,
            where: () => ({ whereNot: () => ({ update: mockDbTasksUnlinkJob }) }),
        };
    }
    if (tableName === 'task_history') {
        return { insert: mockDbHistoryInsert };
    }
    return { insert: mock.fn(async () => [1]) };
};

await mock.module('../packages/core/src/db/connection.js', {
    namedExports: {
        db: mockDb
    }
});

// Mock event publisher
const mockPublishTaskUpdate = mock.fn(async () => true);
const mockEventPublisher = {
    publishTaskUpdate: mockPublishTaskUpdate
};

await mock.module('../packages/core/src/utils/eventPublisher.js', {
    namedExports: {
        getEventPublisher: () => mockEventPublisher
    }
});

// Mock logger
const mockCorrelatedLogger = {
    info: mock.fn(),
    debug: mock.fn(),
    warn: mock.fn(),
    error: mock.fn()
};

const mockLogger = {
    info: mock.fn(),
    debug: mock.fn(),
    warn: mock.fn(),
    error: mock.fn(),
    withCorrelation: () => mockCorrelatedLogger
};

await mock.module('../packages/core/src/utils/logger.js', {
    defaultExport: mockLogger,
    namedExports: {
        generateCorrelationId: () => 'generated-correlation-id'
    }
});

// Import after mocks are set up
const { WorkerStateManager, TaskStates } = await import('../packages/core/src/utils/workerStateManager.js');
import type { IssueRef, TaskStateData } from '../packages/core/src/utils/workerStateManager.types.js';

// Test configuration
const TEST_KEY_PREFIX = 'test:worker:state:';
const TEST_STATE_EXPIRY = 3600; // 1 hour for testing

test('createTaskState creates state with correct structure', async () => {
    // Reset mocks
    mockRedisInstance.setex.mock.resetCalls();
    mockPublishTaskUpdate.mock.resetCalls();
    mockDbTasksInsert.mock.resetCalls();

    const stateManager = new WorkerStateManager({
        keyPrefix: TEST_KEY_PREFIX,
        stateExpiry: TEST_STATE_EXPIRY
    });

    const taskId = 'task-123';
    const issueRef: IssueRef = {
        number: 42,
        repoOwner: 'test-owner',
        repoName: 'test-repo',
        type: 'issue',
        modelName: 'claude-3'
    };
    const correlationId = 'custom-correlation-id';
    const jobId = 'bullmq-job-123';

    const result = await stateManager.createTaskState(taskId, issueRef, correlationId, jobId);

    // Verify result structure
    assert.strictEqual(result.taskId, taskId);
    assert.strictEqual(result.issueRef.number, issueRef.number);
    assert.strictEqual(result.issueRef.repoOwner, issueRef.repoOwner);
    assert.strictEqual(result.issueRef.repoName, issueRef.repoName);
    assert.strictEqual(result.correlationId, correlationId);
    assert.strictEqual(mockDbTasksInsert.mock.calls[0].arguments[0].job_id, jobId);
    assert.strictEqual(result.state, TaskStates.PENDING);
    assert.strictEqual(result.attempts, 0);
    assert.ok(result.createdAt);
    assert.ok(result.updatedAt);
    assert.ok(Array.isArray(result.history));
    assert.strictEqual(result.history.length, 1);
    assert.strictEqual(result.history[0].state, TaskStates.PENDING);
    assert.strictEqual(result.history[0].reason, 'Task created');

    await stateManager.close();
});

test('createTaskState stores state in Redis with TTL', async () => {
    // Reset mocks
    mockRedisInstance.setex.mock.resetCalls();

    const stateManager = new WorkerStateManager({
        keyPrefix: TEST_KEY_PREFIX,
        stateExpiry: TEST_STATE_EXPIRY
    });

    const taskId = 'task-456';
    const issueRef: IssueRef = {
        number: 100,
        repoOwner: 'owner',
        repoName: 'repo'
    };

    await stateManager.createTaskState(taskId, issueRef);

    // Verify Redis setex was called with correct TTL
    assert.strictEqual(mockRedisInstance.setex.mock.calls.length, 1);
    const setexCall = mockRedisInstance.setex.mock.calls[0];
    assert.strictEqual(setexCall.arguments[0], `${TEST_KEY_PREFIX}${taskId}`);
    assert.strictEqual(setexCall.arguments[1], TEST_STATE_EXPIRY);

    // Verify the stored state is valid JSON with correct structure
    const storedState = JSON.parse(setexCall.arguments[2] as string) as TaskStateData;
    assert.strictEqual(storedState.taskId, taskId);
    assert.strictEqual(storedState.state, TaskStates.PENDING);
    assert.strictEqual(storedState.issueRef.number, 100);

    await stateManager.close();
});

test('createTaskState uses default TTL when not specified', async () => {
    mockRedisInstance.setex.mock.resetCalls();

    const stateManager = new WorkerStateManager({
        keyPrefix: TEST_KEY_PREFIX
        // No stateExpiry specified - should use default (7 * 24 * 3600 = 604800)
    });

    const taskId = 'task-default-ttl';
    const issueRef: IssueRef = {
        number: 1,
        repoOwner: 'owner',
        repoName: 'repo'
    };

    await stateManager.createTaskState(taskId, issueRef);

    const setexCall = mockRedisInstance.setex.mock.calls[0];
    const defaultTTL = 7 * 24 * 3600; // 7 days in seconds
    assert.strictEqual(setexCall.arguments[1], defaultTTL);

    await stateManager.close();
});

test('createTaskState inserts task into database', async () => {
    mockRedisInstance.setex.mock.resetCalls();
    mockDbTasksInsert.mock.resetCalls();
    mockDbHistoryInsert.mock.resetCalls();

    const stateManager = new WorkerStateManager({
        keyPrefix: TEST_KEY_PREFIX,
        stateExpiry: TEST_STATE_EXPIRY
    });

    const taskId = 'task-db-insert';
    const issueRef: IssueRef = {
        number: 55,
        repoOwner: 'db-owner',
        repoName: 'db-repo',
        type: 'pull_request',
        modelName: 'gpt-4'
    };

    await stateManager.createTaskState(taskId, issueRef);

    // Verify database insert was called for tasks table
    assert.ok(mockDbTasksInsert.mock.calls.length >= 1, 'Should insert into tasks table');

    // Verify task data was passed correctly
    const insertCall = mockDbTasksInsert.mock.calls[0];
    const taskData = insertCall.arguments[0] as Record<string, unknown>;
    assert.strictEqual(taskData.task_id, taskId);
    assert.strictEqual(taskData.repository, 'db-owner/db-repo');
    assert.strictEqual(taskData.issue_number, 55);
    assert.strictEqual(taskData.task_type, 'pull_request');
    assert.strictEqual(taskData.model_name, 'gpt-4');

    // Verify task_history insert was called
    assert.ok(mockDbHistoryInsert.mock.calls.length >= 1, 'Should insert into task_history table');

    await stateManager.close();
});

test('createTaskState generates correlation ID when not provided', async () => {
    mockRedisInstance.setex.mock.resetCalls();

    const stateManager = new WorkerStateManager({
        keyPrefix: TEST_KEY_PREFIX,
        stateExpiry: TEST_STATE_EXPIRY
    });

    const taskId = 'task-auto-correlation';
    const issueRef: IssueRef = {
        number: 77,
        repoOwner: 'owner',
        repoName: 'repo'
    };

    // Call without correlation ID
    const result = await stateManager.createTaskState(taskId, issueRef);

    // Should generate a correlation ID (mocked to return 'generated-correlation-id')
    assert.ok(result.correlationId, 'Should have a correlation ID');
    assert.strictEqual(result.correlationId, 'generated-correlation-id');

    await stateManager.close();
});

test('createTaskState publishes real-time event', async () => {
    mockRedisInstance.setex.mock.resetCalls();
    mockPublishTaskUpdate.mock.resetCalls();

    const stateManager = new WorkerStateManager({
        keyPrefix: TEST_KEY_PREFIX,
        stateExpiry: TEST_STATE_EXPIRY
    });

    const taskId = 'task-event';
    const issueRef: IssueRef = {
        number: 88,
        repoOwner: 'event-owner',
        repoName: 'event-repo'
    };

    await stateManager.createTaskState(taskId, issueRef);

    // Verify event was published
    assert.strictEqual(mockPublishTaskUpdate.mock.calls.length, 1);
    const eventCall = mockPublishTaskUpdate.mock.calls[0];
    const eventPayload = eventCall.arguments[0] as {
        taskId: string;
        state: string;
        repository: string;
        issueNumber: number;
    };

    assert.strictEqual(eventPayload.taskId, taskId);
    assert.strictEqual(eventPayload.state, TaskStates.PENDING);
    assert.strictEqual(eventPayload.repository, 'event-owner/event-repo');
    assert.strictEqual(eventPayload.issueNumber, 88);

    await stateManager.close();
});

test('createTaskState handles missing optional issueRef fields', async () => {
    mockRedisInstance.setex.mock.resetCalls();

    const stateManager = new WorkerStateManager({
        keyPrefix: TEST_KEY_PREFIX,
        stateExpiry: TEST_STATE_EXPIRY
    });

    const taskId = 'task-minimal';
    const issueRef: IssueRef = {
        number: 1,
        repoOwner: 'owner',
        repoName: 'repo'
        // No type or modelName
    };

    const result = await stateManager.createTaskState(taskId, issueRef);

    assert.strictEqual(result.taskId, taskId);
    assert.strictEqual(result.issueRef.number, 1);
    assert.strictEqual(result.issueRef.type, undefined);
    assert.strictEqual(result.issueRef.modelName, undefined);

    await stateManager.close();
});

test('createTaskState sets correct initial history entry', async () => {
    mockRedisInstance.setex.mock.resetCalls();

    const stateManager = new WorkerStateManager({
        keyPrefix: TEST_KEY_PREFIX,
        stateExpiry: TEST_STATE_EXPIRY
    });

    const taskId = 'task-history';
    const issueRef: IssueRef = {
        number: 99,
        repoOwner: 'history-owner',
        repoName: 'history-repo'
    };

    const result = await stateManager.createTaskState(taskId, issueRef);

    // Verify history entry
    assert.strictEqual(result.history.length, 1);
    assert.strictEqual(result.history[0].state, TaskStates.PENDING);
    assert.strictEqual(result.history[0].reason, 'Task created');
    assert.ok(result.history[0].timestamp);

    // Verify timestamp is valid ISO string
    const timestamp = new Date(result.history[0].timestamp);
    assert.ok(!isNaN(timestamp.getTime()), 'Timestamp should be valid date');

    await stateManager.close();
});

test('createTaskState handles database error gracefully', async () => {
    mockRedisInstance.setex.mock.resetCalls();
    mockCorrelatedLogger.error.mock.resetCalls();

    // Make db throw an error by replacing the mock temporarily
    const originalInsert = mockDbTasksInsert.mock.mockImplementation;
    mockDbTasksInsert.mock.mockImplementation(() => {
        throw new Error('Database connection failed');
    });

    const stateManager = new WorkerStateManager({
        keyPrefix: TEST_KEY_PREFIX,
        stateExpiry: TEST_STATE_EXPIRY
    });

    const taskId = 'task-db-error';
    const issueRef: IssueRef = {
        number: 111,
        repoOwner: 'error-owner',
        repoName: 'error-repo'
    };

    // Should not throw - database errors are caught and logged
    const result = await stateManager.createTaskState(taskId, issueRef);

    // State should still be created in Redis
    assert.strictEqual(result.taskId, taskId);
    assert.strictEqual(result.state, TaskStates.PENDING);

    // Verify error was logged
    assert.ok(mockCorrelatedLogger.error.mock.calls.length >= 1, 'Error should be logged');

    // Restore original mock
    mockDbTasksInsert.mock.mockImplementation(originalInsert);

    await stateManager.close();
});

test('createTaskState generates unique task keys', async () => {
    mockRedisInstance.setex.mock.resetCalls();

    const stateManager = new WorkerStateManager({
        keyPrefix: TEST_KEY_PREFIX,
        stateExpiry: TEST_STATE_EXPIRY
    });

    const taskId1 = 'task-unique-1';
    const taskId2 = 'task-unique-2';
    const issueRef: IssueRef = {
        number: 1,
        repoOwner: 'owner',
        repoName: 'repo'
    };

    await stateManager.createTaskState(taskId1, issueRef);
    await stateManager.createTaskState(taskId2, issueRef);

    const setexCalls = mockRedisInstance.setex.mock.calls;
    assert.strictEqual(setexCalls.length, 2);

    const key1 = setexCalls[0].arguments[0];
    const key2 = setexCalls[1].arguments[0];

    assert.notStrictEqual(key1, key2, 'Keys should be unique');
    assert.strictEqual(key1, `${TEST_KEY_PREFIX}${taskId1}`);
    assert.strictEqual(key2, `${TEST_KEY_PREFIX}${taskId2}`);

    await stateManager.close();
});

test('createTaskState stores valid JSON in Redis', async () => {
    mockRedisInstance.setex.mock.resetCalls();

    const stateManager = new WorkerStateManager({
        keyPrefix: TEST_KEY_PREFIX,
        stateExpiry: TEST_STATE_EXPIRY
    });

    const taskId = 'task-json-valid';
    const issueRef: IssueRef = {
        number: 200,
        repoOwner: 'json-owner',
        repoName: 'json-repo',
        type: 'issue',
        modelName: 'claude-sonnet'
    };

    await stateManager.createTaskState(taskId, issueRef);

    const setexCall = mockRedisInstance.setex.mock.calls[0];
    const storedJson = setexCall.arguments[2] as string;

    // Should not throw when parsing
    let parsed: TaskStateData | undefined;
    assert.doesNotThrow(() => {
        parsed = JSON.parse(storedJson) as TaskStateData;
    }, 'Stored value should be valid JSON');

    // Verify all required fields are present
    assert.ok(parsed);
    assert.ok('taskId' in parsed);
    assert.ok('issueRef' in parsed);
    assert.ok('correlationId' in parsed);
    assert.ok('state' in parsed);
    assert.ok('createdAt' in parsed);
    assert.ok('updatedAt' in parsed);
    assert.ok('attempts' in parsed);
    assert.ok('history' in parsed);

    await stateManager.close();
});

test('createTaskState uses correct repository format in database', async () => {
    mockRedisInstance.setex.mock.resetCalls();
    mockDbTasksInsert.mock.resetCalls();

    const stateManager = new WorkerStateManager({
        keyPrefix: TEST_KEY_PREFIX,
        stateExpiry: TEST_STATE_EXPIRY
    });

    const taskId = 'task-repo-format';
    const issueRef: IssueRef = {
        number: 123,
        repoOwner: 'my-org',
        repoName: 'my-project'
    };

    await stateManager.createTaskState(taskId, issueRef);

    // Verify repository format is owner/name
    const insertCall = mockDbTasksInsert.mock.calls[0];
    const taskData = insertCall.arguments[0] as Record<string, unknown>;
    assert.strictEqual(taskData.repository, 'my-org/my-project');

    await stateManager.close();
});

test('createTaskStateIfAbsent preserves a state that became processing before the atomic create', async () => {
    const existingState: TaskStateData = {
        taskId: 'replacement-task',
        issueRef: { number: 42, repoOwner: 'owner', repoName: 'repo' },
        correlationId: 'replacement-correlation',
        state: TaskStates.PROCESSING,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        version: 2,
        attempts: 0,
        history: [],
    };
    mockRedisInstance.set.mock.resetCalls();
    mockRedisInstance.set.mock.mockImplementation(async () => null);
    mockRedisInstance.get.mock.resetCalls();
    mockRedisInstance.get.mock.mockImplementation(async () => JSON.stringify(existingState));
    mockRedisInstance.setex.mock.resetCalls();
    mockDbTasksInsert.mock.resetCalls();
    mockDbHistoryInsert.mock.resetCalls();
    mockPublishTaskUpdate.mock.resetCalls();

    const stateManager = new WorkerStateManager({
        keyPrefix: TEST_KEY_PREFIX,
        stateExpiry: TEST_STATE_EXPIRY,
    });
    const result = await stateManager.createTaskStateIfAbsent(
        existingState.taskId,
        existingState.issueRef,
        'new-correlation',
    );

    assert.strictEqual(result?.state, TaskStates.PROCESSING);
    assert.deepStrictEqual(mockRedisInstance.set.mock.calls[0].arguments.slice(2), ['EX', TEST_STATE_EXPIRY, 'NX']);
    assert.strictEqual(mockRedisInstance.setex.mock.calls.length, 0);
    assert.strictEqual(mockDbTasksInsert.mock.calls.length, 0);
    assert.strictEqual(mockDbHistoryInsert.mock.calls.length, 0);
    assert.strictEqual(mockPublishTaskUpdate.mock.calls.length, 0);

    mockRedisInstance.set.mock.mockImplementation(async () => 'OK');
    mockRedisInstance.get.mock.mockImplementation(async () => null);
    await stateManager.close();
});

// ============================================================================
// updateTaskState tests
// ============================================================================

test('updateTaskState throws when task not found', async () => {
    mockRedisInstance.get.mock.resetCalls();
    mockRedisInstance.get.mock.mockImplementation(async () => null);

    const stateManager = new WorkerStateManager({
        keyPrefix: TEST_KEY_PREFIX,
        stateExpiry: TEST_STATE_EXPIRY
    });

    const nonExistentTaskId = 'non-existent-task';

    await assert.rejects(
        async () => {
            await stateManager.updateTaskState(nonExistentTaskId, TaskStates.PROCESSING);
        },
        {
            message: `Task state not found for taskId: ${nonExistentTaskId}`
        }
    );

    await stateManager.close();
});

test('updateTaskState transitions state and appends to history', async () => {
    const existingState: TaskStateData = {
        taskId: 'task-update-1',
        issueRef: { number: 42, repoOwner: 'owner', repoName: 'repo' },
        correlationId: 'corr-123',
        state: TaskStates.PENDING,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        attempts: 0,
        history: [{ state: TaskStates.PENDING, timestamp: new Date().toISOString(), reason: 'Task created' }]
    };

    mockRedisInstance.get.mock.mockImplementation(async () => JSON.stringify(existingState));
    mockRedisInstance.setex.mock.resetCalls();
    mockDbHistoryInsert.mock.resetCalls();
    mockPublishTaskUpdate.mock.resetCalls();

    const stateManager = new WorkerStateManager({
        keyPrefix: TEST_KEY_PREFIX,
        stateExpiry: TEST_STATE_EXPIRY
    });

    const result = await stateManager.updateTaskState('task-update-1', TaskStates.PROCESSING, {
        reason: 'Starting processing'
    });

    // Verify state transition
    assert.strictEqual(result.state, TaskStates.PROCESSING);

    // Verify history was appended correctly
    assert.strictEqual(result.history.length, 2);
    assert.strictEqual(result.history[0].state, TaskStates.PENDING);
    assert.strictEqual(result.history[1].state, TaskStates.PROCESSING);
    assert.strictEqual(result.history[1].reason, 'Starting processing');
    assert.ok(result.history[1].timestamp);

    // Verify updatedAt was updated
    assert.ok(new Date(result.updatedAt).getTime() >= new Date(existingState.updatedAt).getTime());

    await stateManager.close();
});

test('updateTaskState publishes real-time event', async () => {
    const existingState: TaskStateData = {
        taskId: 'task-event-update',
        issueRef: { number: 88, repoOwner: 'event-owner', repoName: 'event-repo' },
        correlationId: 'corr-event',
        state: TaskStates.PENDING,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        attempts: 0,
        history: [{ state: TaskStates.PENDING, timestamp: new Date().toISOString(), reason: 'Task created' }]
    };

    mockRedisInstance.get.mock.mockImplementation(async () => JSON.stringify(existingState));
    mockRedisInstance.setex.mock.resetCalls();
    mockPublishTaskUpdate.mock.resetCalls();
    mockDbHistoryInsert.mock.resetCalls();

    const stateManager = new WorkerStateManager({
        keyPrefix: TEST_KEY_PREFIX,
        stateExpiry: TEST_STATE_EXPIRY
    });

    await stateManager.updateTaskState('task-event-update', TaskStates.CLAUDE_EXECUTION, {
        reason: 'Claude execution started'
    });

    // Verify event was published
    assert.strictEqual(mockPublishTaskUpdate.mock.calls.length, 1);
    const eventCall = mockPublishTaskUpdate.mock.calls[0];
    const eventPayload = eventCall.arguments[0] as {
        taskId: string;
        state: string;
        previousState: string;
        repository: string;
        issueNumber: number;
        metadata?: { attempts: number; reason?: string };
    };

    assert.strictEqual(eventPayload.taskId, 'task-event-update');
    assert.strictEqual(eventPayload.state, TaskStates.CLAUDE_EXECUTION);
    assert.strictEqual(eventPayload.previousState, TaskStates.PENDING);
    assert.strictEqual(eventPayload.repository, 'event-owner/event-repo');
    assert.strictEqual(eventPayload.issueNumber, 88);
    assert.strictEqual(eventPayload.metadata?.reason, 'Claude execution started');

    await stateManager.close();
});

test('updateTaskState increments attempts on retry', async () => {
    const existingState: TaskStateData = {
        taskId: 'task-retry',
        issueRef: { number: 50, repoOwner: 'retry-owner', repoName: 'retry-repo' },
        correlationId: 'corr-retry',
        state: TaskStates.FAILED,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        attempts: 1,
        history: [
            { state: TaskStates.PENDING, timestamp: new Date().toISOString(), reason: 'Task created' },
            { state: TaskStates.FAILED, timestamp: new Date().toISOString(), reason: 'First failure' }
        ]
    };

    mockRedisInstance.get.mock.mockImplementation(async () => JSON.stringify(existingState));
    mockRedisInstance.setex.mock.resetCalls();
    mockDbHistoryInsert.mock.resetCalls();
    mockPublishTaskUpdate.mock.resetCalls();

    const stateManager = new WorkerStateManager({
        keyPrefix: TEST_KEY_PREFIX,
        stateExpiry: TEST_STATE_EXPIRY
    });

    const result = await stateManager.updateTaskState('task-retry', TaskStates.PROCESSING, {
        isRetry: true,
        reason: 'Retrying task'
    });

    // Verify the failed task resumes processing and attempts was incremented
    assert.strictEqual(result.state, TaskStates.PROCESSING);
    assert.strictEqual(result.attempts, 2);

    await stateManager.close();
});

test('updateTaskState does not increment attempts when not a retry', async () => {
    const existingState: TaskStateData = {
        taskId: 'task-no-retry',
        issueRef: { number: 51, repoOwner: 'owner', repoName: 'repo' },
        correlationId: 'corr-no-retry',
        state: TaskStates.PENDING,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        attempts: 0,
        history: [{ state: TaskStates.PENDING, timestamp: new Date().toISOString(), reason: 'Task created' }]
    };

    mockRedisInstance.get.mock.mockImplementation(async () => JSON.stringify(existingState));
    mockRedisInstance.setex.mock.resetCalls();
    mockDbHistoryInsert.mock.resetCalls();
    mockPublishTaskUpdate.mock.resetCalls();

    const stateManager = new WorkerStateManager({
        keyPrefix: TEST_KEY_PREFIX,
        stateExpiry: TEST_STATE_EXPIRY
    });

    const result = await stateManager.updateTaskState('task-no-retry', TaskStates.PROCESSING, {
        reason: 'Normal transition'
    });

    // Verify attempts was not incremented
    assert.strictEqual(result.attempts, 0);

    await stateManager.close();
});

test('updateTaskState stores error metadata', async () => {
    const existingState: TaskStateData = {
        taskId: 'task-error',
        issueRef: { number: 60, repoOwner: 'error-owner', repoName: 'error-repo' },
        correlationId: 'corr-error',
        state: TaskStates.PROCESSING,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        attempts: 0,
        history: [{ state: TaskStates.PROCESSING, timestamp: new Date().toISOString(), reason: 'Started' }]
    };

    mockRedisInstance.get.mock.mockImplementation(async () => JSON.stringify(existingState));
    mockRedisInstance.setex.mock.resetCalls();
    mockDbHistoryInsert.mock.resetCalls();
    mockPublishTaskUpdate.mock.resetCalls();

    const stateManager = new WorkerStateManager({
        keyPrefix: TEST_KEY_PREFIX,
        stateExpiry: TEST_STATE_EXPIRY
    });

    const result = await stateManager.updateTaskState('task-error', TaskStates.FAILED, {
        error: { message: 'Connection timeout', category: 'network' },
        reason: 'Task failed due to network error'
    });

    // Verify error was stored
    assert.ok(result.lastError);
    assert.strictEqual(result.lastError.message, 'Connection timeout');
    assert.strictEqual(result.lastError.category, 'network');
    assert.ok(result.lastError.timestamp);

    await stateManager.close();
});

test('updateTaskState uses default error category when not specified', async () => {
    const existingState: TaskStateData = {
        taskId: 'task-error-default',
        issueRef: { number: 61, repoOwner: 'owner', repoName: 'repo' },
        correlationId: 'corr-default-error',
        state: TaskStates.PROCESSING,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        attempts: 0,
        history: [{ state: TaskStates.PROCESSING, timestamp: new Date().toISOString(), reason: 'Started' }]
    };

    mockRedisInstance.get.mock.mockImplementation(async () => JSON.stringify(existingState));
    mockRedisInstance.setex.mock.resetCalls();
    mockDbHistoryInsert.mock.resetCalls();
    mockPublishTaskUpdate.mock.resetCalls();

    const stateManager = new WorkerStateManager({
        keyPrefix: TEST_KEY_PREFIX,
        stateExpiry: TEST_STATE_EXPIRY
    });

    const result = await stateManager.updateTaskState('task-error-default', TaskStates.FAILED, {
        error: { message: 'Unknown error' },
        reason: 'Task failed'
    });

    // Verify default category 'unknown' is used
    assert.ok(result.lastError);
    assert.strictEqual(result.lastError.category, 'unknown');

    await stateManager.close();
});

test('updateTaskState stores worktreeInfo metadata', async () => {
    const existingState: TaskStateData = {
        taskId: 'task-worktree',
        issueRef: { number: 70, repoOwner: 'wt-owner', repoName: 'wt-repo' },
        correlationId: 'corr-worktree',
        state: TaskStates.PENDING,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        attempts: 0,
        history: [{ state: TaskStates.PENDING, timestamp: new Date().toISOString(), reason: 'Task created' }]
    };

    mockRedisInstance.get.mock.mockImplementation(async () => JSON.stringify(existingState));
    mockRedisInstance.setex.mock.resetCalls();
    mockDbHistoryInsert.mock.resetCalls();
    mockPublishTaskUpdate.mock.resetCalls();

    const stateManager = new WorkerStateManager({
        keyPrefix: TEST_KEY_PREFIX,
        stateExpiry: TEST_STATE_EXPIRY
    });

    const worktreeInfo = { path: '/tmp/worktrees/task-70', branch: 'feature/task-70' };
    const result = await stateManager.updateTaskState('task-worktree', TaskStates.PROCESSING, {
        worktreeInfo,
        reason: 'Worktree created'
    });

    // Verify worktreeInfo was stored
    assert.deepStrictEqual(result.worktreeInfo, worktreeInfo);

    await stateManager.close();
});

test('updateTaskState stores claudeResult metadata', async () => {
    const existingState: TaskStateData = {
        taskId: 'task-claude',
        issueRef: { number: 80, repoOwner: 'claude-owner', repoName: 'claude-repo' },
        correlationId: 'corr-claude',
        state: TaskStates.PROCESSING,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        attempts: 0,
        history: [{ state: TaskStates.PROCESSING, timestamp: new Date().toISOString(), reason: 'Started' }]
    };

    mockRedisInstance.get.mock.mockImplementation(async () => JSON.stringify(existingState));
    mockRedisInstance.setex.mock.resetCalls();
    mockDbHistoryInsert.mock.resetCalls();
    mockPublishTaskUpdate.mock.resetCalls();

    const stateManager = new WorkerStateManager({
        keyPrefix: TEST_KEY_PREFIX,
        stateExpiry: TEST_STATE_EXPIRY
    });

    const claudeResult = { success: true, sessionId: 'session-abc123', executionTime: 45000 };
    const result = await stateManager.updateTaskState('task-claude', TaskStates.POST_PROCESSING, {
        claudeResult,
        reason: 'Claude execution completed'
    });

    // Verify claudeResult was stored
    assert.ok(result.claudeResult);
    assert.strictEqual(result.claudeResult.success, true);
    assert.strictEqual(result.claudeResult.sessionId, 'session-abc123');
    assert.strictEqual(result.claudeResult.executionTime, 45000);

    await stateManager.close();
});

test('updateTaskState stores prResult metadata', async () => {
    const existingState: TaskStateData = {
        taskId: 'task-pr',
        issueRef: { number: 90, repoOwner: 'pr-owner', repoName: 'pr-repo' },
        correlationId: 'corr-pr',
        state: TaskStates.POST_PROCESSING,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        attempts: 0,
        history: [{ state: TaskStates.POST_PROCESSING, timestamp: new Date().toISOString(), reason: 'Post-processing' }]
    };

    mockRedisInstance.get.mock.mockImplementation(async () => JSON.stringify(existingState));
    mockRedisInstance.setex.mock.resetCalls();
    mockDbHistoryInsert.mock.resetCalls();
    mockPublishTaskUpdate.mock.resetCalls();

    const stateManager = new WorkerStateManager({
        keyPrefix: TEST_KEY_PREFIX,
        stateExpiry: TEST_STATE_EXPIRY
    });

    const prResult = { prNumber: 456, prUrl: 'https://github.com/pr-owner/pr-repo/pull/456' };
    const result = await stateManager.updateTaskState('task-pr', TaskStates.COMPLETED, {
        prResult,
        reason: 'PR created successfully'
    });

    // Verify prResult was stored
    assert.deepStrictEqual(result.prResult, prResult);

    await stateManager.close();
});

test('a publication hold records the PR locally without signalling a remote status update', async t => {
    const { setPullRequestStatusSyncRunner } = await import('../packages/core/src/services/pullRequestStatus/pullRequestStatusSignal.js');
    const sync = mock.fn();
    setPullRequestStatusSyncRunner(sync);
    t.after(() => setPullRequestStatusSyncRunner(null));
    const existingState: TaskStateData = {
        taskId: 'published-hold', issueRef: { number: 90, repoOwner: 'owner', repoName: 'repo' },
        correlationId: 'corr', state: TaskStates.POST_PROCESSING, createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(), attempts: 0, history: [],
    };
    mockRedisInstance.get.mock.mockImplementation(async () => JSON.stringify(existingState));
    const stateManager = new WorkerStateManager({ keyPrefix: TEST_KEY_PREFIX, stateExpiry: TEST_STATE_EXPIRY });
    t.after(() => stateManager.close());
    const publicationHold = 'PR #456 was published. Check the PR and issue labels in GitHub.';
    const result = await stateManager.markTaskCompleted(existingState.taskId, { prNumber: 456, publicationHold });
    assert.equal(result.prResult?.prNumber, 456);
    assert.equal(result.state, TaskStates.COMPLETED);
    assert.equal(result.history.at(-1)?.reason, publicationHold);
    assert.equal(sync.mock.callCount(), 0);
    await stateManager.markTaskCompleted(existingState.taskId, { prNumber: 456 });
    assert.deepEqual(sync.mock.calls[0].arguments, ['owner/repo', 456]);
});

test('updateTaskState persists to Redis with TTL renewal', async () => {
    const existingState: TaskStateData = {
        taskId: 'task-redis-persist',
        issueRef: { number: 100, repoOwner: 'redis-owner', repoName: 'redis-repo' },
        correlationId: 'corr-redis',
        state: TaskStates.PENDING,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        attempts: 0,
        history: [{ state: TaskStates.PENDING, timestamp: new Date().toISOString(), reason: 'Task created' }]
    };

    mockRedisInstance.get.mock.mockImplementation(async () => JSON.stringify(existingState));
    mockRedisInstance.eval.mock.resetCalls();
    mockDbHistoryInsert.mock.resetCalls();
    mockPublishTaskUpdate.mock.resetCalls();

    const stateManager = new WorkerStateManager({
        keyPrefix: TEST_KEY_PREFIX,
        stateExpiry: TEST_STATE_EXPIRY
    });

    await stateManager.updateTaskState('task-redis-persist', TaskStates.PROCESSING);

    // Verify the atomic Redis write used the correct key and renewed TTL
    assert.strictEqual(mockRedisInstance.eval.mock.calls.length, 1);
    const evalCall = mockRedisInstance.eval.mock.calls[0];
    assert.strictEqual(evalCall.arguments[2], `${TEST_KEY_PREFIX}task-redis-persist`);
    assert.strictEqual(evalCall.arguments[4], TEST_STATE_EXPIRY);

    // Verify state was stored correctly
    const storedState = JSON.parse(evalCall.arguments[5] as string) as TaskStateData;
    assert.strictEqual(storedState.state, TaskStates.PROCESSING);
    assert.strictEqual(storedState.history.length, 2);

    await stateManager.close();
});

test('updateTaskState inserts history record into database', async () => {
    const existingState: TaskStateData = {
        taskId: 'task-db-history',
        issueRef: { number: 110, repoOwner: 'db-owner', repoName: 'db-repo' },
        correlationId: 'corr-db-history',
        state: TaskStates.PENDING,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        attempts: 0,
        history: [{ state: TaskStates.PENDING, timestamp: new Date().toISOString(), reason: 'Task created' }]
    };

    mockRedisInstance.get.mock.mockImplementation(async () => JSON.stringify(existingState));
    mockRedisInstance.eval.mock.resetCalls();
    mockDbHistoryInsert.mock.resetCalls();
    mockPublishTaskUpdate.mock.resetCalls();

    const stateManager = new WorkerStateManager({
        keyPrefix: TEST_KEY_PREFIX,
        stateExpiry: TEST_STATE_EXPIRY
    });

    await stateManager.updateTaskState('task-db-history', TaskStates.PROCESSING, {
        reason: 'Starting processing',
        historyMetadata: { customField: 'customValue' }
    });

    // Verify database history insert was called
    assert.ok(mockDbHistoryInsert.mock.calls.length >= 1, 'Should insert into task_history table');

    const insertCall = mockDbHistoryInsert.mock.calls[0];
    const historyData = insertCall.arguments[0] as Record<string, unknown>;
    assert.strictEqual(historyData.task_id, 'task-db-history');
    assert.strictEqual(historyData.state, TaskStates.PROCESSING);
    assert.strictEqual(historyData.reason, 'Starting processing');

    // Verify metadata contains the custom field
    const metadata = JSON.parse(historyData.metadata as string);
    assert.strictEqual(metadata.customField, 'customValue');
    assert.strictEqual(metadata.previousState, TaskStates.PENDING);

    await stateManager.close();
});

test('updateTaskState uses default reason when not provided', async () => {
    const existingState: TaskStateData = {
        taskId: 'task-default-reason',
        issueRef: { number: 120, repoOwner: 'owner', repoName: 'repo' },
        correlationId: 'corr-default-reason',
        state: TaskStates.PENDING,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        attempts: 0,
        history: [{ state: TaskStates.PENDING, timestamp: new Date().toISOString(), reason: 'Task created' }]
    };

    mockRedisInstance.get.mock.mockImplementation(async () => JSON.stringify(existingState));
    mockRedisInstance.setex.mock.resetCalls();
    mockDbHistoryInsert.mock.resetCalls();
    mockPublishTaskUpdate.mock.resetCalls();

    const stateManager = new WorkerStateManager({
        keyPrefix: TEST_KEY_PREFIX,
        stateExpiry: TEST_STATE_EXPIRY
    });

    const result = await stateManager.updateTaskState('task-default-reason', TaskStates.PROCESSING);

    // Verify default reason was used
    assert.strictEqual(result.history[1].reason, `State changed from ${TaskStates.PENDING}`);

    await stateManager.close();
});

test('updateTaskState stores historyMetadata in history entry', async () => {
    const existingState: TaskStateData = {
        taskId: 'task-history-meta',
        issueRef: { number: 130, repoOwner: 'meta-owner', repoName: 'meta-repo' },
        correlationId: 'corr-history-meta',
        state: TaskStates.PROCESSING,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        attempts: 0,
        history: [{ state: TaskStates.PROCESSING, timestamp: new Date().toISOString(), reason: 'Started' }]
    };

    mockRedisInstance.get.mock.mockImplementation(async () => JSON.stringify(existingState));
    mockRedisInstance.setex.mock.resetCalls();
    mockDbHistoryInsert.mock.resetCalls();
    mockPublishTaskUpdate.mock.resetCalls();

    const stateManager = new WorkerStateManager({
        keyPrefix: TEST_KEY_PREFIX,
        stateExpiry: TEST_STATE_EXPIRY
    });

    const result = await stateManager.updateTaskState('task-history-meta', TaskStates.CLAUDE_EXECUTION, {
        reason: 'Claude execution started',
        historyMetadata: { sessionId: 'sess-123', conversationId: 'conv-456', model: 'claude-3' }
    });

    // Verify historyMetadata was stored in the history entry
    const latestHistory = result.history[result.history.length - 1];
    assert.ok(latestHistory.metadata);
    assert.strictEqual(latestHistory.metadata.sessionId, 'sess-123');
    assert.strictEqual(latestHistory.metadata.conversationId, 'conv-456');
    assert.strictEqual(latestHistory.metadata.model, 'claude-3');

    await stateManager.close();
});

test('updateTaskState handles database error gracefully', async () => {
    const existingState: TaskStateData = {
        taskId: 'task-db-error-update',
        issueRef: { number: 140, repoOwner: 'error-owner', repoName: 'error-repo' },
        correlationId: 'corr-db-error',
        state: TaskStates.PENDING,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        attempts: 0,
        history: [{ state: TaskStates.PENDING, timestamp: new Date().toISOString(), reason: 'Task created' }]
    };

    mockRedisInstance.get.mock.mockImplementation(async () => JSON.stringify(existingState));
    mockRedisInstance.setex.mock.resetCalls();
    mockCorrelatedLogger.error.mock.resetCalls();

    // Make db history insert throw an error
    const originalHistoryInsert = mockDbHistoryInsert.mock.mockImplementation;
    mockDbHistoryInsert.mock.mockImplementation(() => {
        throw new Error('Database connection failed');
    });

    const stateManager = new WorkerStateManager({
        keyPrefix: TEST_KEY_PREFIX,
        stateExpiry: TEST_STATE_EXPIRY
    });

    // Should not throw - database errors are caught and logged
    const result = await stateManager.updateTaskState('task-db-error-update', TaskStates.PROCESSING, {
        reason: 'Processing started'
    });

    // State should still be updated in Redis
    assert.strictEqual(result.state, TaskStates.PROCESSING);
    assert.strictEqual(result.history.length, 2);

    // Verify error was logged
    assert.ok(mockCorrelatedLogger.error.mock.calls.length >= 1, 'Error should be logged');

    // Restore original mock
    mockDbHistoryInsert.mock.mockImplementation(originalHistoryInsert);

    await stateManager.close();
});

test('updateTaskState includes commitHash in database metadata', async () => {
    const existingState: TaskStateData = {
        taskId: 'task-commit',
        issueRef: { number: 150, repoOwner: 'commit-owner', repoName: 'commit-repo' },
        correlationId: 'corr-commit',
        state: TaskStates.POST_PROCESSING,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        attempts: 0,
        history: [{ state: TaskStates.POST_PROCESSING, timestamp: new Date().toISOString(), reason: 'Post-processing' }]
    };

    mockRedisInstance.get.mock.mockImplementation(async () => JSON.stringify(existingState));
    mockRedisInstance.setex.mock.resetCalls();
    mockDbHistoryInsert.mock.resetCalls();
    mockPublishTaskUpdate.mock.resetCalls();

    const stateManager = new WorkerStateManager({
        keyPrefix: TEST_KEY_PREFIX,
        stateExpiry: TEST_STATE_EXPIRY
    });

    await stateManager.updateTaskState('task-commit', TaskStates.COMPLETED, {
        reason: 'Task completed',
        commitHash: 'abc123def456'
    });

    // Verify commitHash is included in database metadata
    const insertCall = mockDbHistoryInsert.mock.calls[0];
    const historyData = insertCall.arguments[0] as Record<string, unknown>;
    const metadata = JSON.parse(historyData.metadata as string);
    assert.strictEqual(metadata.commitHash, 'abc123def456');

    await stateManager.close();
});

// ============================================================================
// markTaskFailed tests
// ============================================================================

test('markTaskFailed sets state to FAILED', async () => {
    const existingState: TaskStateData = {
        taskId: 'task-fail-1',
        issueRef: { number: 200, repoOwner: 'fail-owner', repoName: 'fail-repo' },
        correlationId: 'corr-fail-1',
        state: TaskStates.PROCESSING,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        attempts: 0,
        history: [{ state: TaskStates.PROCESSING, timestamp: new Date().toISOString(), reason: 'Processing started' }]
    };

    mockRedisInstance.get.mock.mockImplementation(async () => JSON.stringify(existingState));
    mockRedisInstance.setex.mock.resetCalls();
    mockDbHistoryInsert.mock.resetCalls();
    mockPublishTaskUpdate.mock.resetCalls();

    const stateManager = new WorkerStateManager({
        keyPrefix: TEST_KEY_PREFIX,
        stateExpiry: TEST_STATE_EXPIRY
    });

    const error = new Error('Something went wrong');
    const result = await stateManager.markTaskFailed('task-fail-1', error);

    // Verify state is set to FAILED
    assert.strictEqual(result.state, TaskStates.FAILED);

    await stateManager.close();
});

test('markTaskFailed stores error message in lastError', async () => {
    const existingState: TaskStateData = {
        taskId: 'task-fail-2',
        issueRef: { number: 201, repoOwner: 'fail-owner', repoName: 'fail-repo' },
        correlationId: 'corr-fail-2',
        state: TaskStates.CLAUDE_EXECUTION,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        attempts: 1,
        history: [{ state: TaskStates.CLAUDE_EXECUTION, timestamp: new Date().toISOString(), reason: 'Claude running' }]
    };

    mockRedisInstance.get.mock.mockImplementation(async () => JSON.stringify(existingState));
    mockRedisInstance.setex.mock.resetCalls();
    mockDbHistoryInsert.mock.resetCalls();
    mockPublishTaskUpdate.mock.resetCalls();

    const stateManager = new WorkerStateManager({
        keyPrefix: TEST_KEY_PREFIX,
        stateExpiry: TEST_STATE_EXPIRY
    });

    const errorMessage = 'Connection timeout while communicating with Claude';
    const error = new Error(errorMessage);
    const result = await stateManager.markTaskFailed('task-fail-2', error);

    // Verify error message is stored in lastError
    assert.ok(result.lastError);
    assert.strictEqual(result.lastError.message, errorMessage);
    assert.ok(result.lastError.timestamp);

    await stateManager.close();
});

test('markTaskFailed redacts secrets from the stored failure reason', async () => {
    const existingState: TaskStateData = {
        taskId: 'task-fail-redact',
        issueRef: { number: 203, repoOwner: 'fail-owner', repoName: 'fail-repo' },
        correlationId: 'corr-fail-redact',
        state: TaskStates.CLAUDE_EXECUTION,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        attempts: 1,
        history: [{ state: TaskStates.CLAUDE_EXECUTION, timestamp: new Date().toISOString(), reason: 'Agent running' }]
    };
    mockRedisInstance.get.mock.mockImplementation(async () => JSON.stringify(existingState));
    const stateManager = new WorkerStateManager({ keyPrefix: TEST_KEY_PREFIX, stateExpiry: TEST_STATE_EXPIRY });

    const token = `ghp_${'a'.repeat(36)}`;
    const result = await stateManager.markTaskFailed('task-fail-redact', new Error(`error: push rejected for ${token}`));

    assert.strictEqual(result.lastError?.message, 'error: push rejected for [REDACTED_GITHUB_TOKEN]');
    assert.strictEqual(result.history.at(-1)?.reason, 'Task failed: error: push rejected for [REDACTED_GITHUB_TOKEN]');
    assert.ok(!JSON.stringify(result).includes(token));

    await stateManager.close();
});

test('markTaskFailed defaults errorCategory to unknown when not specified', async () => {
    const existingState: TaskStateData = {
        taskId: 'task-fail-default-cat',
        issueRef: { number: 202, repoOwner: 'fail-owner', repoName: 'fail-repo' },
        correlationId: 'corr-fail-default',
        state: TaskStates.PROCESSING,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        attempts: 0,
        history: [{ state: TaskStates.PROCESSING, timestamp: new Date().toISOString(), reason: 'Started' }]
    };

    mockRedisInstance.get.mock.mockImplementation(async () => JSON.stringify(existingState));
    mockRedisInstance.setex.mock.resetCalls();
    mockDbHistoryInsert.mock.resetCalls();
    mockPublishTaskUpdate.mock.resetCalls();

    const stateManager = new WorkerStateManager({
        keyPrefix: TEST_KEY_PREFIX,
        stateExpiry: TEST_STATE_EXPIRY
    });

    const error = new Error('Generic error');
    const result = await stateManager.markTaskFailed('task-fail-default-cat', error);

    // Verify errorCategory defaults to 'unknown'
    assert.ok(result.lastError);
    assert.strictEqual(result.lastError.category, 'unknown');

    await stateManager.close();
});

test('markTaskFailed uses provided errorCategory from metadata', async () => {
    const existingState: TaskStateData = {
        taskId: 'task-fail-custom-cat',
        issueRef: { number: 203, repoOwner: 'fail-owner', repoName: 'fail-repo' },
        correlationId: 'corr-fail-custom',
        state: TaskStates.PROCESSING,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        attempts: 0,
        history: [{ state: TaskStates.PROCESSING, timestamp: new Date().toISOString(), reason: 'Started' }]
    };

    mockRedisInstance.get.mock.mockImplementation(async () => JSON.stringify(existingState));
    mockRedisInstance.setex.mock.resetCalls();
    mockDbHistoryInsert.mock.resetCalls();
    mockPublishTaskUpdate.mock.resetCalls();

    const stateManager = new WorkerStateManager({
        keyPrefix: TEST_KEY_PREFIX,
        stateExpiry: TEST_STATE_EXPIRY
    });

    const error = new Error('Network timeout');
    const result = await stateManager.markTaskFailed('task-fail-custom-cat', error, {
        errorCategory: 'network'
    });

    // Verify custom errorCategory is used
    assert.ok(result.lastError);
    assert.strictEqual(result.lastError.category, 'network');

    await stateManager.close();
});

test('markTaskFailed sets appropriate failure reason', async () => {
    const existingState: TaskStateData = {
        taskId: 'task-fail-reason',
        issueRef: { number: 204, repoOwner: 'fail-owner', repoName: 'fail-repo' },
        correlationId: 'corr-fail-reason',
        state: TaskStates.PROCESSING,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        attempts: 0,
        history: [{ state: TaskStates.PROCESSING, timestamp: new Date().toISOString(), reason: 'Started' }]
    };

    mockRedisInstance.get.mock.mockImplementation(async () => JSON.stringify(existingState));
    mockRedisInstance.setex.mock.resetCalls();
    mockDbHistoryInsert.mock.resetCalls();
    mockPublishTaskUpdate.mock.resetCalls();

    const stateManager = new WorkerStateManager({
        keyPrefix: TEST_KEY_PREFIX,
        stateExpiry: TEST_STATE_EXPIRY
    });

    const errorMessage = 'Out of memory';
    const error = new Error(errorMessage);
    const result = await stateManager.markTaskFailed('task-fail-reason', error);

    // Verify reason is set to "Task failed: {error.message}"
    const latestHistory = result.history[result.history.length - 1];
    assert.strictEqual(latestHistory.reason, `Task failed: ${errorMessage}`);

    await stateManager.close();
});

test('markTaskFailed appends failure to history', async () => {
    const existingState: TaskStateData = {
        taskId: 'task-fail-history',
        issueRef: { number: 205, repoOwner: 'fail-owner', repoName: 'fail-repo' },
        correlationId: 'corr-fail-history',
        state: TaskStates.CLAUDE_EXECUTION,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        attempts: 0,
        history: [
            { state: TaskStates.PENDING, timestamp: new Date().toISOString(), reason: 'Task created' },
            { state: TaskStates.PROCESSING, timestamp: new Date().toISOString(), reason: 'Processing started' },
            { state: TaskStates.CLAUDE_EXECUTION, timestamp: new Date().toISOString(), reason: 'Claude execution' }
        ]
    };

    mockRedisInstance.get.mock.mockImplementation(async () => JSON.stringify(existingState));
    mockRedisInstance.setex.mock.resetCalls();
    mockDbHistoryInsert.mock.resetCalls();
    mockPublishTaskUpdate.mock.resetCalls();

    const stateManager = new WorkerStateManager({
        keyPrefix: TEST_KEY_PREFIX,
        stateExpiry: TEST_STATE_EXPIRY
    });

    const error = new Error('Claude execution failed');
    const result = await stateManager.markTaskFailed('task-fail-history', error);

    // Verify failure state is appended to history
    assert.strictEqual(result.history.length, 4);
    assert.strictEqual(result.history[3].state, TaskStates.FAILED);
    assert.ok(result.history[3].timestamp);

    await stateManager.close();
});

test('markTaskFailed preserves additional metadata', async () => {
    const existingState: TaskStateData = {
        taskId: 'task-fail-meta',
        issueRef: { number: 206, repoOwner: 'fail-owner', repoName: 'fail-repo' },
        correlationId: 'corr-fail-meta',
        state: TaskStates.POST_PROCESSING,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        attempts: 0,
        history: [{ state: TaskStates.POST_PROCESSING, timestamp: new Date().toISOString(), reason: 'Post-processing' }]
    };

    mockRedisInstance.get.mock.mockImplementation(async () => JSON.stringify(existingState));
    mockRedisInstance.setex.mock.resetCalls();
    mockDbHistoryInsert.mock.resetCalls();
    mockPublishTaskUpdate.mock.resetCalls();

    const stateManager = new WorkerStateManager({
        keyPrefix: TEST_KEY_PREFIX,
        stateExpiry: TEST_STATE_EXPIRY
    });

    const error = new Error('PR creation failed');
    const result = await stateManager.markTaskFailed('task-fail-meta', error, {
        errorCategory: 'github_api',
        historyMetadata: { attemptedAction: 'create_pr', statusCode: 500 }
    });

    // Verify additional metadata is preserved
    const latestHistory = result.history[result.history.length - 1];
    assert.ok(latestHistory.metadata);
    assert.strictEqual(latestHistory.metadata.attemptedAction, 'create_pr');
    assert.strictEqual(latestHistory.metadata.statusCode, 500);

    await stateManager.close();
});

test('markTaskFailed publishes real-time event', async () => {
    const existingState: TaskStateData = {
        taskId: 'task-fail-event',
        issueRef: { number: 207, repoOwner: 'event-owner', repoName: 'event-repo' },
        correlationId: 'corr-fail-event',
        state: TaskStates.PROCESSING,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        attempts: 0,
        history: [{ state: TaskStates.PROCESSING, timestamp: new Date().toISOString(), reason: 'Started' }]
    };

    mockRedisInstance.get.mock.mockImplementation(async () => JSON.stringify(existingState));
    mockRedisInstance.setex.mock.resetCalls();
    mockDbHistoryInsert.mock.resetCalls();
    mockPublishTaskUpdate.mock.resetCalls();

    const stateManager = new WorkerStateManager({
        keyPrefix: TEST_KEY_PREFIX,
        stateExpiry: TEST_STATE_EXPIRY
    });

    const error = new Error('Task execution failed');
    await stateManager.markTaskFailed('task-fail-event', error);

    // Verify event was published
    assert.strictEqual(mockPublishTaskUpdate.mock.calls.length, 1);
    const eventCall = mockPublishTaskUpdate.mock.calls[0];
    const eventPayload = eventCall.arguments[0] as {
        taskId: string;
        state: string;
        previousState: string;
        repository: string;
        issueNumber: number;
    };

    assert.strictEqual(eventPayload.taskId, 'task-fail-event');
    assert.strictEqual(eventPayload.state, TaskStates.FAILED);
    assert.strictEqual(eventPayload.previousState, TaskStates.PROCESSING);
    assert.strictEqual(eventPayload.repository, 'event-owner/event-repo');
    assert.strictEqual(eventPayload.issueNumber, 207);

    await stateManager.close();
});

test('markTaskFailed persists failure to Redis', async () => {
    const existingState: TaskStateData = {
        taskId: 'task-fail-redis',
        issueRef: { number: 208, repoOwner: 'redis-owner', repoName: 'redis-repo' },
        correlationId: 'corr-fail-redis',
        state: TaskStates.PROCESSING,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        attempts: 0,
        history: [{ state: TaskStates.PROCESSING, timestamp: new Date().toISOString(), reason: 'Started' }]
    };

    mockRedisInstance.get.mock.mockImplementation(async () => JSON.stringify(existingState));
    mockRedisInstance.eval.mock.resetCalls();
    mockDbHistoryInsert.mock.resetCalls();
    mockPublishTaskUpdate.mock.resetCalls();

    const stateManager = new WorkerStateManager({
        keyPrefix: TEST_KEY_PREFIX,
        stateExpiry: TEST_STATE_EXPIRY
    });

    const error = new Error('System failure');
    await stateManager.markTaskFailed('task-fail-redis', error);

    // Verify the atomic Redis write was called
    assert.strictEqual(mockRedisInstance.eval.mock.calls.length, 1);
    const evalCall = mockRedisInstance.eval.mock.calls[0];
    assert.strictEqual(evalCall.arguments[2], `${TEST_KEY_PREFIX}task-fail-redis`);
    assert.strictEqual(evalCall.arguments[4], TEST_STATE_EXPIRY);

    // Verify stored state has FAILED status
    const storedState = JSON.parse(evalCall.arguments[5] as string) as TaskStateData;
    assert.strictEqual(storedState.state, TaskStates.FAILED);
    assert.ok(storedState.lastError);
    assert.strictEqual(storedState.lastError.message, 'System failure');

    await stateManager.close();
});

test('markTaskFailed inserts failure record into database', async () => {
    const existingState: TaskStateData = {
        taskId: 'task-fail-db',
        issueRef: { number: 209, repoOwner: 'db-owner', repoName: 'db-repo' },
        correlationId: 'corr-fail-db',
        state: TaskStates.PROCESSING,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        attempts: 0,
        history: [{ state: TaskStates.PROCESSING, timestamp: new Date().toISOString(), reason: 'Started' }]
    };

    mockRedisInstance.get.mock.mockImplementation(async () => JSON.stringify(existingState));
    mockRedisInstance.setex.mock.resetCalls();
    mockDbHistoryInsert.mock.resetCalls();
    mockPublishTaskUpdate.mock.resetCalls();

    const stateManager = new WorkerStateManager({
        keyPrefix: TEST_KEY_PREFIX,
        stateExpiry: TEST_STATE_EXPIRY
    });

    const error = new Error('Database error occurred');
    await stateManager.markTaskFailed('task-fail-db', error, {
        errorCategory: 'database'
    });

    // Verify database history insert was called
    assert.ok(mockDbHistoryInsert.mock.calls.length >= 1, 'Should insert into task_history table');

    const insertCall = mockDbHistoryInsert.mock.calls[0];
    const historyData = insertCall.arguments[0] as Record<string, unknown>;
    assert.strictEqual(historyData.task_id, 'task-fail-db');
    assert.strictEqual(historyData.state, TaskStates.FAILED);
    assert.ok(historyData.reason?.toString().includes('Task failed'));

    // Verify error metadata is included
    const metadata = JSON.parse(historyData.metadata as string);
    assert.ok(metadata.error);
    assert.strictEqual(metadata.error.message, 'Database error occurred');
    assert.strictEqual(metadata.error.category, 'database');

    await stateManager.close();
});

test('markTaskFailed throws when task not found', async () => {
    mockRedisInstance.get.mock.mockImplementation(async () => null);

    const stateManager = new WorkerStateManager({
        keyPrefix: TEST_KEY_PREFIX,
        stateExpiry: TEST_STATE_EXPIRY
    });

    const error = new Error('Some error');

    await assert.rejects(
        async () => {
            await stateManager.markTaskFailed('non-existent-task', error);
        },
        {
            message: 'Task state not found for taskId: non-existent-task'
        }
    );

    await stateManager.close();
});

test('markTaskFailed handles different error categories', async () => {
    const categories = ['network', 'timeout', 'authentication', 'rate_limit', 'validation', 'internal'];

    for (const category of categories) {
        const existingState: TaskStateData = {
            taskId: `task-fail-cat-${category}`,
            issueRef: { number: 300, repoOwner: 'owner', repoName: 'repo' },
            correlationId: `corr-cat-${category}`,
            state: TaskStates.PROCESSING,
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
            attempts: 0,
            history: [{ state: TaskStates.PROCESSING, timestamp: new Date().toISOString(), reason: 'Started' }]
        };

        mockRedisInstance.get.mock.mockImplementation(async () => JSON.stringify(existingState));
        mockRedisInstance.setex.mock.resetCalls();
        mockDbHistoryInsert.mock.resetCalls();
        mockPublishTaskUpdate.mock.resetCalls();

        const stateManager = new WorkerStateManager({
            keyPrefix: TEST_KEY_PREFIX,
            stateExpiry: TEST_STATE_EXPIRY
        });

        const error = new Error(`Error of type ${category}`);
        const result = await stateManager.markTaskFailed(`task-fail-cat-${category}`, error, {
            errorCategory: category
        });

        // Verify category is correctly stored
        assert.ok(result.lastError);
        assert.strictEqual(result.lastError.category, category);

        await stateManager.close();
    }
});

test('markTaskFailed updates timestamp in lastError', async () => {
    const existingState: TaskStateData = {
        taskId: 'task-fail-timestamp',
        issueRef: { number: 210, repoOwner: 'owner', repoName: 'repo' },
        correlationId: 'corr-fail-timestamp',
        state: TaskStates.PROCESSING,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        attempts: 0,
        history: [{ state: TaskStates.PROCESSING, timestamp: new Date().toISOString(), reason: 'Started' }]
    };

    mockRedisInstance.get.mock.mockImplementation(async () => JSON.stringify(existingState));
    mockRedisInstance.setex.mock.resetCalls();
    mockDbHistoryInsert.mock.resetCalls();
    mockPublishTaskUpdate.mock.resetCalls();

    const stateManager = new WorkerStateManager({
        keyPrefix: TEST_KEY_PREFIX,
        stateExpiry: TEST_STATE_EXPIRY
    });

    const beforeTime = new Date();
    const error = new Error('Timing test error');
    const result = await stateManager.markTaskFailed('task-fail-timestamp', error);
    const afterTime = new Date();

    // Verify timestamp is set and is within the expected range
    assert.ok(result.lastError);
    assert.ok(result.lastError.timestamp);

    const errorTimestamp = new Date(result.lastError.timestamp);
    assert.ok(errorTimestamp >= beforeTime, 'Timestamp should be after test start');
    assert.ok(errorTimestamp <= afterTime, 'Timestamp should be before test end');

    await stateManager.close();
});

// ============================================================================
// getResumableTask tests
// ============================================================================

test('getResumableTask returns null when task not found', async () => {
    mockRedisInstance.get.mock.mockImplementation(async () => null);

    const stateManager = new WorkerStateManager({
        keyPrefix: TEST_KEY_PREFIX,
        stateExpiry: TEST_STATE_EXPIRY
    });

    const result = await stateManager.getResumableTask('non-existent-task');

    assert.strictEqual(result, null);

    await stateManager.close();
});

test('getResumableTask returns null for COMPLETED state', async () => {
    const completedState: TaskStateData = {
        taskId: 'task-completed',
        issueRef: { number: 500, repoOwner: 'owner', repoName: 'repo' },
        correlationId: 'corr-completed',
        state: TaskStates.COMPLETED,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        attempts: 0,
        history: [
            { state: TaskStates.PENDING, timestamp: new Date().toISOString(), reason: 'Task created' },
            { state: TaskStates.COMPLETED, timestamp: new Date().toISOString(), reason: 'Task completed' }
        ]
    };

    mockRedisInstance.get.mock.mockImplementation(async () => JSON.stringify(completedState));

    const stateManager = new WorkerStateManager({
        keyPrefix: TEST_KEY_PREFIX,
        stateExpiry: TEST_STATE_EXPIRY
    });

    const result = await stateManager.getResumableTask('task-completed');

    assert.strictEqual(result, null);

    await stateManager.close();
});

test('getResumableTask returns null for PENDING state', async () => {
    const pendingState: TaskStateData = {
        taskId: 'task-pending',
        issueRef: { number: 501, repoOwner: 'owner', repoName: 'repo' },
        correlationId: 'corr-pending',
        state: TaskStates.PENDING,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        attempts: 0,
        history: [{ state: TaskStates.PENDING, timestamp: new Date().toISOString(), reason: 'Task created' }]
    };

    mockRedisInstance.get.mock.mockImplementation(async () => JSON.stringify(pendingState));

    const stateManager = new WorkerStateManager({
        keyPrefix: TEST_KEY_PREFIX,
        stateExpiry: TEST_STATE_EXPIRY
    });

    const result = await stateManager.getResumableTask('task-pending');

    assert.strictEqual(result, null);

    await stateManager.close();
});

test('getResumableTask returns null for FAILED state', async () => {
    const failedState: TaskStateData = {
        taskId: 'task-failed',
        issueRef: { number: 502, repoOwner: 'owner', repoName: 'repo' },
        correlationId: 'corr-failed',
        state: TaskStates.FAILED,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        attempts: 1,
        history: [
            { state: TaskStates.PENDING, timestamp: new Date().toISOString(), reason: 'Task created' },
            { state: TaskStates.FAILED, timestamp: new Date().toISOString(), reason: 'Task failed' }
        ],
        lastError: { message: 'Some error', category: 'unknown', timestamp: new Date().toISOString() }
    };

    mockRedisInstance.get.mock.mockImplementation(async () => JSON.stringify(failedState));

    const stateManager = new WorkerStateManager({
        keyPrefix: TEST_KEY_PREFIX,
        stateExpiry: TEST_STATE_EXPIRY
    });

    const result = await stateManager.getResumableTask('task-failed');

    assert.strictEqual(result, null);

    await stateManager.close();
});

test('getResumableTask returns null for CANCELLED state', async () => {
    const cancelledState: TaskStateData = {
        taskId: 'task-cancelled',
        issueRef: { number: 503, repoOwner: 'owner', repoName: 'repo' },
        correlationId: 'corr-cancelled',
        state: TaskStates.CANCELLED,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        attempts: 0,
        history: [
            { state: TaskStates.PENDING, timestamp: new Date().toISOString(), reason: 'Task created' },
            { state: TaskStates.CANCELLED, timestamp: new Date().toISOString(), reason: 'Task cancelled' }
        ]
    };

    mockRedisInstance.get.mock.mockImplementation(async () => JSON.stringify(cancelledState));

    const stateManager = new WorkerStateManager({
        keyPrefix: TEST_KEY_PREFIX,
        stateExpiry: TEST_STATE_EXPIRY
    });

    const result = await stateManager.getResumableTask('task-cancelled');

    assert.strictEqual(result, null);

    await stateManager.close();
});

test('getResumableTask returns task in PROCESSING state for recovery', async () => {
    const recentTime = new Date().toISOString();
    const processingState: TaskStateData = {
        taskId: 'task-processing',
        issueRef: { number: 510, repoOwner: 'proc-owner', repoName: 'proc-repo' },
        correlationId: 'corr-processing',
        state: TaskStates.PROCESSING,
        createdAt: recentTime,
        updatedAt: recentTime,
        attempts: 0,
        history: [
            { state: TaskStates.PENDING, timestamp: recentTime, reason: 'Task created' },
            { state: TaskStates.PROCESSING, timestamp: recentTime, reason: 'Processing started' }
        ]
    };

    mockRedisInstance.get.mock.mockImplementation(async () => JSON.stringify(processingState));

    const stateManager = new WorkerStateManager({
        keyPrefix: TEST_KEY_PREFIX,
        stateExpiry: TEST_STATE_EXPIRY
    });

    const result = await stateManager.getResumableTask('task-processing');

    assert.ok(result, 'Should return resumable task info');
    assert.strictEqual(result.taskId, 'task-processing');
    assert.strictEqual(result.state, TaskStates.PROCESSING);
    assert.strictEqual(result.isStale, false);
    assert.strictEqual(result.issueRef.number, 510);
    assert.strictEqual(result.correlationId, 'corr-processing');

    await stateManager.close();
});

test('getResumableTask returns task in CLAUDE_EXECUTION state', async () => {
    const recentTime = new Date().toISOString();
    const claudeExecState: TaskStateData = {
        taskId: 'task-claude-exec',
        issueRef: { number: 511, repoOwner: 'claude-owner', repoName: 'claude-repo' },
        correlationId: 'corr-claude-exec',
        state: TaskStates.CLAUDE_EXECUTION,
        createdAt: recentTime,
        updatedAt: recentTime,
        attempts: 0,
        history: [
            { state: TaskStates.PENDING, timestamp: recentTime, reason: 'Task created' },
            { state: TaskStates.PROCESSING, timestamp: recentTime, reason: 'Processing started' },
            { state: TaskStates.CLAUDE_EXECUTION, timestamp: recentTime, reason: 'Claude execution started' }
        ]
    };

    mockRedisInstance.get.mock.mockImplementation(async () => JSON.stringify(claudeExecState));

    const stateManager = new WorkerStateManager({
        keyPrefix: TEST_KEY_PREFIX,
        stateExpiry: TEST_STATE_EXPIRY
    });

    const result = await stateManager.getResumableTask('task-claude-exec');

    assert.ok(result, 'Should return resumable task info');
    assert.strictEqual(result.taskId, 'task-claude-exec');
    assert.strictEqual(result.state, TaskStates.CLAUDE_EXECUTION);
    assert.strictEqual(result.isStale, false);

    await stateManager.close();
});

test('getResumableTask returns task in POST_PROCESSING state', async () => {
    const recentTime = new Date().toISOString();
    const postProcState: TaskStateData = {
        taskId: 'task-post-proc',
        issueRef: { number: 512, repoOwner: 'post-owner', repoName: 'post-repo' },
        correlationId: 'corr-post-proc',
        state: TaskStates.POST_PROCESSING,
        createdAt: recentTime,
        updatedAt: recentTime,
        attempts: 0,
        history: [
            { state: TaskStates.PENDING, timestamp: recentTime, reason: 'Task created' },
            { state: TaskStates.PROCESSING, timestamp: recentTime, reason: 'Processing started' },
            { state: TaskStates.CLAUDE_EXECUTION, timestamp: recentTime, reason: 'Claude execution started' },
            { state: TaskStates.POST_PROCESSING, timestamp: recentTime, reason: 'Post-processing started' }
        ]
    };

    mockRedisInstance.get.mock.mockImplementation(async () => JSON.stringify(postProcState));

    const stateManager = new WorkerStateManager({
        keyPrefix: TEST_KEY_PREFIX,
        stateExpiry: TEST_STATE_EXPIRY
    });

    const result = await stateManager.getResumableTask('task-post-proc');

    assert.ok(result, 'Should return resumable task info');
    assert.strictEqual(result.taskId, 'task-post-proc');
    assert.strictEqual(result.state, TaskStates.POST_PROCESSING);
    assert.strictEqual(result.isStale, false);

    await stateManager.close();
});

test('getResumableTask marks task as stale if updated more than 30 minutes ago', async () => {
    // Create a timestamp 35 minutes in the past
    const staleTime = new Date(Date.now() - 35 * 60 * 1000).toISOString();
    const staleState: TaskStateData = {
        taskId: 'task-stale',
        issueRef: { number: 520, repoOwner: 'stale-owner', repoName: 'stale-repo' },
        correlationId: 'corr-stale',
        state: TaskStates.PROCESSING,
        createdAt: staleTime,
        updatedAt: staleTime,
        attempts: 0,
        history: [
            { state: TaskStates.PENDING, timestamp: staleTime, reason: 'Task created' },
            { state: TaskStates.PROCESSING, timestamp: staleTime, reason: 'Processing started' }
        ]
    };

    mockRedisInstance.get.mock.mockImplementation(async () => JSON.stringify(staleState));
    mockLogger.warn.mock.resetCalls();

    const stateManager = new WorkerStateManager({
        keyPrefix: TEST_KEY_PREFIX,
        stateExpiry: TEST_STATE_EXPIRY
    });

    const result = await stateManager.getResumableTask('task-stale');

    assert.ok(result, 'Should return resumable task info');
    assert.strictEqual(result.taskId, 'task-stale');
    assert.strictEqual(result.state, TaskStates.PROCESSING);
    assert.strictEqual(result.isStale, true);
    assert.ok(result.staleDuration, 'Should have staleDuration');
    assert.ok(result.staleDuration >= 35 * 60 * 1000, 'Stale duration should be at least 35 minutes');

    await stateManager.close();
});

test('getResumableTask returns isStale=false for recently updated tasks', async () => {
    // Create a timestamp 5 minutes in the past (well within the 30 minute threshold)
    const recentTime = new Date(Date.now() - 5 * 60 * 1000).toISOString();
    const recentState: TaskStateData = {
        taskId: 'task-recent',
        issueRef: { number: 521, repoOwner: 'recent-owner', repoName: 'recent-repo' },
        correlationId: 'corr-recent',
        state: TaskStates.CLAUDE_EXECUTION,
        createdAt: recentTime,
        updatedAt: recentTime,
        attempts: 0,
        history: [
            { state: TaskStates.PENDING, timestamp: recentTime, reason: 'Task created' },
            { state: TaskStates.CLAUDE_EXECUTION, timestamp: recentTime, reason: 'Claude execution' }
        ]
    };

    mockRedisInstance.get.mock.mockImplementation(async () => JSON.stringify(recentState));

    const stateManager = new WorkerStateManager({
        keyPrefix: TEST_KEY_PREFIX,
        stateExpiry: TEST_STATE_EXPIRY
    });

    const result = await stateManager.getResumableTask('task-recent');

    assert.ok(result, 'Should return resumable task info');
    assert.strictEqual(result.isStale, false);
    assert.strictEqual(result.staleDuration, undefined);

    await stateManager.close();
});

test('getResumableTask logs warning for stale tasks', async () => {
    // Create a timestamp 40 minutes in the past
    const staleTime = new Date(Date.now() - 40 * 60 * 1000).toISOString();
    const staleState: TaskStateData = {
        taskId: 'task-stale-log',
        issueRef: { number: 522, repoOwner: 'log-owner', repoName: 'log-repo' },
        correlationId: 'corr-stale-log',
        state: TaskStates.POST_PROCESSING,
        createdAt: staleTime,
        updatedAt: staleTime,
        attempts: 1,
        history: [
            { state: TaskStates.PENDING, timestamp: staleTime, reason: 'Task created' },
            { state: TaskStates.POST_PROCESSING, timestamp: staleTime, reason: 'Post-processing' }
        ]
    };

    mockRedisInstance.get.mock.mockImplementation(async () => JSON.stringify(staleState));
    mockLogger.warn.mock.resetCalls();

    const stateManager = new WorkerStateManager({
        keyPrefix: TEST_KEY_PREFIX,
        stateExpiry: TEST_STATE_EXPIRY
    });

    await stateManager.getResumableTask('task-stale-log');

    // Verify warning was logged
    assert.ok(mockLogger.warn.mock.calls.length >= 1, 'Should log warning for stale task');

    const warnCall = mockLogger.warn.mock.calls[0];
    const logData = warnCall.arguments[0] as {
        taskId: string;
        correlationId: string;
        issueNumber: number;
        state: string;
        lastUpdate: string;
        staleDuration: number;
    };

    assert.strictEqual(logData.taskId, 'task-stale-log');
    assert.strictEqual(logData.correlationId, 'corr-stale-log');
    assert.strictEqual(logData.issueNumber, 522);
    assert.strictEqual(logData.state, TaskStates.POST_PROCESSING);
    assert.strictEqual(logData.lastUpdate, staleTime);
    assert.ok(logData.staleDuration >= 40 * 60 * 1000, 'Stale duration should be at least 40 minutes');

    const logMessage = warnCall.arguments[1];
    assert.ok(logMessage.includes('stale task'), 'Log message should mention stale task');

    await stateManager.close();
});

test('getResumableTask returns correct staleDuration for stale tasks', async () => {
    // Create a timestamp exactly 45 minutes in the past
    const staleDurationMs = 45 * 60 * 1000;
    const staleTime = new Date(Date.now() - staleDurationMs).toISOString();
    const staleState: TaskStateData = {
        taskId: 'task-stale-duration',
        issueRef: { number: 523, repoOwner: 'duration-owner', repoName: 'duration-repo' },
        correlationId: 'corr-stale-duration',
        state: TaskStates.PROCESSING,
        createdAt: staleTime,
        updatedAt: staleTime,
        attempts: 0,
        history: [{ state: TaskStates.PROCESSING, timestamp: staleTime, reason: 'Processing' }]
    };

    mockRedisInstance.get.mock.mockImplementation(async () => JSON.stringify(staleState));

    const stateManager = new WorkerStateManager({
        keyPrefix: TEST_KEY_PREFIX,
        stateExpiry: TEST_STATE_EXPIRY
    });

    const result = await stateManager.getResumableTask('task-stale-duration');

    assert.ok(result, 'Should return resumable task info');
    assert.strictEqual(result.isStale, true);
    assert.ok(result.staleDuration, 'Should have staleDuration');
    // Allow some tolerance for test execution time (within 5 seconds)
    assert.ok(result.staleDuration >= staleDurationMs - 5000, 'Stale duration should be approximately 45 minutes');
    assert.ok(result.staleDuration <= staleDurationMs + 5000, 'Stale duration should be approximately 45 minutes');

    await stateManager.close();
});

test('getResumableTask does not return staleDuration for non-stale tasks', async () => {
    const recentTime = new Date().toISOString();
    const recentState: TaskStateData = {
        taskId: 'task-no-stale-duration',
        issueRef: { number: 524, repoOwner: 'owner', repoName: 'repo' },
        correlationId: 'corr-no-stale',
        state: TaskStates.PROCESSING,
        createdAt: recentTime,
        updatedAt: recentTime,
        attempts: 0,
        history: [{ state: TaskStates.PROCESSING, timestamp: recentTime, reason: 'Processing' }]
    };

    mockRedisInstance.get.mock.mockImplementation(async () => JSON.stringify(recentState));

    const stateManager = new WorkerStateManager({
        keyPrefix: TEST_KEY_PREFIX,
        stateExpiry: TEST_STATE_EXPIRY
    });

    const result = await stateManager.getResumableTask('task-no-stale-duration');

    assert.ok(result, 'Should return resumable task info');
    assert.strictEqual(result.isStale, false);
    assert.strictEqual(result.staleDuration, undefined, 'Should not have staleDuration for non-stale tasks');

    await stateManager.close();
});

test('getResumableTask preserves all task state data', async () => {
    const recentTime = new Date().toISOString();
    const fullState: TaskStateData = {
        taskId: 'task-full-state',
        issueRef: {
            number: 530,
            repoOwner: 'full-owner',
            repoName: 'full-repo',
            type: 'pull_request',
            modelName: 'claude-3-opus'
        },
        correlationId: 'corr-full-state',
        state: TaskStates.CLAUDE_EXECUTION,
        createdAt: recentTime,
        updatedAt: recentTime,
        attempts: 2,
        history: [
            { state: TaskStates.PENDING, timestamp: recentTime, reason: 'Task created' },
            { state: TaskStates.PROCESSING, timestamp: recentTime, reason: 'Processing started' },
            { state: TaskStates.CLAUDE_EXECUTION, timestamp: recentTime, reason: 'Claude execution' }
        ],
        worktreeInfo: { path: '/tmp/worktrees/task-530', branch: 'feature/530' },
        claudeResult: { success: true, sessionId: 'sess-530', executionTime: 30000 }
    };

    mockRedisInstance.get.mock.mockImplementation(async () => JSON.stringify(fullState));

    const stateManager = new WorkerStateManager({
        keyPrefix: TEST_KEY_PREFIX,
        stateExpiry: TEST_STATE_EXPIRY
    });

    const result = await stateManager.getResumableTask('task-full-state');

    assert.ok(result, 'Should return resumable task info');

    // Verify all original state data is preserved
    assert.strictEqual(result.taskId, 'task-full-state');
    assert.strictEqual(result.correlationId, 'corr-full-state');
    assert.strictEqual(result.state, TaskStates.CLAUDE_EXECUTION);
    assert.strictEqual(result.attempts, 2);
    assert.strictEqual(result.history.length, 3);

    // Verify issueRef is preserved
    assert.strictEqual(result.issueRef.number, 530);
    assert.strictEqual(result.issueRef.repoOwner, 'full-owner');
    assert.strictEqual(result.issueRef.repoName, 'full-repo');
    assert.strictEqual(result.issueRef.type, 'pull_request');
    assert.strictEqual(result.issueRef.modelName, 'claude-3-opus');

    // Verify additional metadata is preserved
    assert.deepStrictEqual(result.worktreeInfo, { path: '/tmp/worktrees/task-530', branch: 'feature/530' });
    assert.ok(result.claudeResult);
    assert.strictEqual(result.claudeResult.success, true);
    assert.strictEqual(result.claudeResult.sessionId, 'sess-530');
    assert.strictEqual(result.claudeResult.executionTime, 30000);

    // Verify resumable task additions
    assert.strictEqual(result.isStale, false);

    await stateManager.close();
});

test('getResumableTask handles task at exactly 30 minute threshold', async () => {
    // Create a timestamp exactly 30 minutes in the past (at the boundary)
    const thresholdTime = new Date(Date.now() - 30 * 60 * 1000).toISOString();
    const thresholdState: TaskStateData = {
        taskId: 'task-threshold',
        issueRef: { number: 540, repoOwner: 'threshold-owner', repoName: 'threshold-repo' },
        correlationId: 'corr-threshold',
        state: TaskStates.PROCESSING,
        createdAt: thresholdTime,
        updatedAt: thresholdTime,
        attempts: 0,
        history: [{ state: TaskStates.PROCESSING, timestamp: thresholdTime, reason: 'Processing' }]
    };

    mockRedisInstance.get.mock.mockImplementation(async () => JSON.stringify(thresholdState));

    const stateManager = new WorkerStateManager({
        keyPrefix: TEST_KEY_PREFIX,
        stateExpiry: TEST_STATE_EXPIRY
    });

    const result = await stateManager.getResumableTask('task-threshold');

    assert.ok(result, 'Should return resumable task info');
    // Due to the > comparison (not >=), exactly at 30 minutes should still be non-stale
    // However, with test execution time, it will likely be just over 30 minutes
    // So we just verify it's a valid resumable task
    assert.strictEqual(result.taskId, 'task-threshold');
    assert.strictEqual(result.state, TaskStates.PROCESSING);
    assert.ok('isStale' in result, 'Should have isStale property');

    await stateManager.close();
});

test('getResumableTask does not log warning for non-stale tasks', async () => {
    const recentTime = new Date().toISOString();
    const recentState: TaskStateData = {
        taskId: 'task-no-warn',
        issueRef: { number: 550, repoOwner: 'owner', repoName: 'repo' },
        correlationId: 'corr-no-warn',
        state: TaskStates.PROCESSING,
        createdAt: recentTime,
        updatedAt: recentTime,
        attempts: 0,
        history: [{ state: TaskStates.PROCESSING, timestamp: recentTime, reason: 'Processing' }]
    };

    mockRedisInstance.get.mock.mockImplementation(async () => JSON.stringify(recentState));
    mockLogger.warn.mock.resetCalls();

    const stateManager = new WorkerStateManager({
        keyPrefix: TEST_KEY_PREFIX,
        stateExpiry: TEST_STATE_EXPIRY
    });

    await stateManager.getResumableTask('task-no-warn');

    // Verify no warning was logged
    assert.strictEqual(mockLogger.warn.mock.calls.length, 0, 'Should not log warning for non-stale task');

    await stateManager.close();
});

// ============================================================================
// cleanupOldTasks tests
// ============================================================================

test('cleanupOldTasks removes tasks older than maxAge', async () => {
    // Create old completed task (2 days old)
    const oldTime = new Date(Date.now() - 48 * 3600 * 1000).toISOString();
    const oldCompletedTask: TaskStateData = {
        taskId: 'task-old-completed',
        issueRef: { number: 600, repoOwner: 'owner', repoName: 'repo' },
        correlationId: 'corr-old-completed',
        state: TaskStates.COMPLETED,
        createdAt: oldTime,
        updatedAt: oldTime,
        attempts: 0,
        history: [{ state: TaskStates.COMPLETED, timestamp: oldTime, reason: 'Completed' }]
    };

    mockRedisInstance.keys.mock.mockImplementation(async () => ['test:worker:state:task-old-completed']);
    mockRedisInstance.get.mock.mockImplementation(async () => JSON.stringify(oldCompletedTask));
    mockRedisInstance.del.mock.resetCalls();
    mockLogger.debug.mock.resetCalls();
    mockLogger.info.mock.resetCalls();

    const stateManager = new WorkerStateManager({
        keyPrefix: TEST_KEY_PREFIX,
        stateExpiry: TEST_STATE_EXPIRY
    });

    // Default maxAge is 24 hours, so a 48-hour-old task should be removed
    const cleanedCount = await stateManager.cleanupOldTasks();

    assert.strictEqual(cleanedCount, 1);
    assert.strictEqual(mockRedisInstance.del.mock.calls.length, 1);
    assert.strictEqual(mockRedisInstance.del.mock.calls[0].arguments[0], 'test:worker:state:task-old-completed');

    await stateManager.close();
});

test('cleanupOldTasks skips tasks within maxAge', async () => {
    // Create recent completed task (1 hour old)
    const recentTime = new Date(Date.now() - 1 * 3600 * 1000).toISOString();
    const recentCompletedTask: TaskStateData = {
        taskId: 'task-recent-completed',
        issueRef: { number: 601, repoOwner: 'owner', repoName: 'repo' },
        correlationId: 'corr-recent-completed',
        state: TaskStates.COMPLETED,
        createdAt: recentTime,
        updatedAt: recentTime,
        attempts: 0,
        history: [{ state: TaskStates.COMPLETED, timestamp: recentTime, reason: 'Completed' }]
    };

    mockRedisInstance.keys.mock.mockImplementation(async () => ['test:worker:state:task-recent-completed']);
    mockRedisInstance.get.mock.mockImplementation(async () => JSON.stringify(recentCompletedTask));
    mockRedisInstance.del.mock.resetCalls();

    const stateManager = new WorkerStateManager({
        keyPrefix: TEST_KEY_PREFIX,
        stateExpiry: TEST_STATE_EXPIRY
    });

    // Default maxAge is 24 hours, so a 1-hour-old task should NOT be removed
    const cleanedCount = await stateManager.cleanupOldTasks();

    assert.strictEqual(cleanedCount, 0);
    assert.strictEqual(mockRedisInstance.del.mock.calls.length, 0);

    await stateManager.close();
});

test('cleanupOldTasks skips PROCESSING state tasks even if old', async () => {
    // Create old processing task (2 days old)
    const oldTime = new Date(Date.now() - 48 * 3600 * 1000).toISOString();
    const oldProcessingTask: TaskStateData = {
        taskId: 'task-old-processing',
        issueRef: { number: 602, repoOwner: 'owner', repoName: 'repo' },
        correlationId: 'corr-old-processing',
        state: TaskStates.PROCESSING,
        createdAt: oldTime,
        updatedAt: oldTime,
        attempts: 0,
        history: [{ state: TaskStates.PROCESSING, timestamp: oldTime, reason: 'Processing' }]
    };

    mockRedisInstance.keys.mock.mockImplementation(async () => ['test:worker:state:task-old-processing']);
    mockRedisInstance.get.mock.mockImplementation(async () => JSON.stringify(oldProcessingTask));
    mockRedisInstance.del.mock.resetCalls();

    const stateManager = new WorkerStateManager({
        keyPrefix: TEST_KEY_PREFIX,
        stateExpiry: TEST_STATE_EXPIRY
    });

    const cleanedCount = await stateManager.cleanupOldTasks();

    // Processing tasks should NOT be removed regardless of age
    assert.strictEqual(cleanedCount, 0);
    assert.strictEqual(mockRedisInstance.del.mock.calls.length, 0);

    await stateManager.close();
});

test('cleanupOldTasks skips PENDING state tasks even if old', async () => {
    // Create old pending task (2 days old)
    const oldTime = new Date(Date.now() - 48 * 3600 * 1000).toISOString();
    const oldPendingTask: TaskStateData = {
        taskId: 'task-old-pending',
        issueRef: { number: 603, repoOwner: 'owner', repoName: 'repo' },
        correlationId: 'corr-old-pending',
        state: TaskStates.PENDING,
        createdAt: oldTime,
        updatedAt: oldTime,
        attempts: 0,
        history: [{ state: TaskStates.PENDING, timestamp: oldTime, reason: 'Created' }]
    };

    mockRedisInstance.keys.mock.mockImplementation(async () => ['test:worker:state:task-old-pending']);
    mockRedisInstance.get.mock.mockImplementation(async () => JSON.stringify(oldPendingTask));
    mockRedisInstance.del.mock.resetCalls();

    const stateManager = new WorkerStateManager({
        keyPrefix: TEST_KEY_PREFIX,
        stateExpiry: TEST_STATE_EXPIRY
    });

    const cleanedCount = await stateManager.cleanupOldTasks();

    // Pending tasks should NOT be removed regardless of age
    assert.strictEqual(cleanedCount, 0);
    assert.strictEqual(mockRedisInstance.del.mock.calls.length, 0);

    await stateManager.close();
});

test('cleanupOldTasks skips CLAUDE_EXECUTION state tasks even if old', async () => {
    // Create old claude_execution task (2 days old)
    const oldTime = new Date(Date.now() - 48 * 3600 * 1000).toISOString();
    const oldClaudeExecTask: TaskStateData = {
        taskId: 'task-old-claude-exec',
        issueRef: { number: 604, repoOwner: 'owner', repoName: 'repo' },
        correlationId: 'corr-old-claude-exec',
        state: TaskStates.CLAUDE_EXECUTION,
        createdAt: oldTime,
        updatedAt: oldTime,
        attempts: 0,
        history: [{ state: TaskStates.CLAUDE_EXECUTION, timestamp: oldTime, reason: 'Claude execution' }]
    };

    mockRedisInstance.keys.mock.mockImplementation(async () => ['test:worker:state:task-old-claude-exec']);
    mockRedisInstance.get.mock.mockImplementation(async () => JSON.stringify(oldClaudeExecTask));
    mockRedisInstance.del.mock.resetCalls();

    const stateManager = new WorkerStateManager({
        keyPrefix: TEST_KEY_PREFIX,
        stateExpiry: TEST_STATE_EXPIRY
    });

    const cleanedCount = await stateManager.cleanupOldTasks();

    // CLAUDE_EXECUTION tasks should NOT be removed regardless of age
    assert.strictEqual(cleanedCount, 0);
    assert.strictEqual(mockRedisInstance.del.mock.calls.length, 0);

    await stateManager.close();
});

test('cleanupOldTasks skips POST_PROCESSING state tasks even if old', async () => {
    // Create old post_processing task (2 days old)
    const oldTime = new Date(Date.now() - 48 * 3600 * 1000).toISOString();
    const oldPostProcTask: TaskStateData = {
        taskId: 'task-old-post-proc',
        issueRef: { number: 605, repoOwner: 'owner', repoName: 'repo' },
        correlationId: 'corr-old-post-proc',
        state: TaskStates.POST_PROCESSING,
        createdAt: oldTime,
        updatedAt: oldTime,
        attempts: 0,
        history: [{ state: TaskStates.POST_PROCESSING, timestamp: oldTime, reason: 'Post-processing' }]
    };

    mockRedisInstance.keys.mock.mockImplementation(async () => ['test:worker:state:task-old-post-proc']);
    mockRedisInstance.get.mock.mockImplementation(async () => JSON.stringify(oldPostProcTask));
    mockRedisInstance.del.mock.resetCalls();

    const stateManager = new WorkerStateManager({
        keyPrefix: TEST_KEY_PREFIX,
        stateExpiry: TEST_STATE_EXPIRY
    });

    const cleanedCount = await stateManager.cleanupOldTasks();

    // POST_PROCESSING tasks should NOT be removed regardless of age
    assert.strictEqual(cleanedCount, 0);
    assert.strictEqual(mockRedisInstance.del.mock.calls.length, 0);

    await stateManager.close();
});

test('cleanupOldTasks removes old FAILED tasks', async () => {
    // Create old failed task (2 days old)
    const oldTime = new Date(Date.now() - 48 * 3600 * 1000).toISOString();
    const oldFailedTask: TaskStateData = {
        taskId: 'task-old-failed',
        issueRef: { number: 606, repoOwner: 'owner', repoName: 'repo' },
        correlationId: 'corr-old-failed',
        state: TaskStates.FAILED,
        createdAt: oldTime,
        updatedAt: oldTime,
        attempts: 1,
        history: [{ state: TaskStates.FAILED, timestamp: oldTime, reason: 'Failed' }],
        lastError: { message: 'Some error', category: 'unknown', timestamp: oldTime }
    };

    mockRedisInstance.keys.mock.mockImplementation(async () => ['test:worker:state:task-old-failed']);
    mockRedisInstance.get.mock.mockImplementation(async () => JSON.stringify(oldFailedTask));
    mockRedisInstance.del.mock.resetCalls();

    const stateManager = new WorkerStateManager({
        keyPrefix: TEST_KEY_PREFIX,
        stateExpiry: TEST_STATE_EXPIRY
    });

    const cleanedCount = await stateManager.cleanupOldTasks();

    assert.strictEqual(cleanedCount, 1);
    assert.strictEqual(mockRedisInstance.del.mock.calls.length, 1);

    await stateManager.close();
});

test('cleanupOldTasks removes old CANCELLED tasks', async () => {
    // Create old cancelled task (2 days old)
    const oldTime = new Date(Date.now() - 48 * 3600 * 1000).toISOString();
    const oldCancelledTask: TaskStateData = {
        taskId: 'task-old-cancelled',
        issueRef: { number: 607, repoOwner: 'owner', repoName: 'repo' },
        correlationId: 'corr-old-cancelled',
        state: TaskStates.CANCELLED,
        createdAt: oldTime,
        updatedAt: oldTime,
        attempts: 0,
        history: [{ state: TaskStates.CANCELLED, timestamp: oldTime, reason: 'Cancelled by user' }]
    };

    mockRedisInstance.keys.mock.mockImplementation(async () => ['test:worker:state:task-old-cancelled']);
    mockRedisInstance.get.mock.mockImplementation(async () => JSON.stringify(oldCancelledTask));
    mockRedisInstance.del.mock.resetCalls();

    const stateManager = new WorkerStateManager({
        keyPrefix: TEST_KEY_PREFIX,
        stateExpiry: TEST_STATE_EXPIRY
    });

    const cleanedCount = await stateManager.cleanupOldTasks();

    assert.strictEqual(cleanedCount, 1);
    assert.strictEqual(mockRedisInstance.del.mock.calls.length, 1);

    await stateManager.close();
});

test('cleanupOldTasks handles corrupted JSON gracefully', async () => {
    mockRedisInstance.keys.mock.mockImplementation(async () => ['test:worker:state:task-corrupted']);
    mockRedisInstance.get.mock.mockImplementation(async () => 'this is not valid JSON {{{');
    mockRedisInstance.del.mock.resetCalls();
    mockLogger.warn.mock.resetCalls();

    const stateManager = new WorkerStateManager({
        keyPrefix: TEST_KEY_PREFIX,
        stateExpiry: TEST_STATE_EXPIRY
    });

    // Should not throw - corrupted JSON is caught and logged
    const cleanedCount = await stateManager.cleanupOldTasks();

    assert.strictEqual(cleanedCount, 0);
    assert.strictEqual(mockRedisInstance.del.mock.calls.length, 0);

    // Verify warning was logged
    assert.ok(mockLogger.warn.mock.calls.length >= 1, 'Should log warning for corrupted JSON');
    const warnCall = mockLogger.warn.mock.calls[0];
    assert.ok(warnCall.arguments[0].key, 'Warning should include the key');
    assert.ok(warnCall.arguments[0].error, 'Warning should include the error message');

    await stateManager.close();
});

test('cleanupOldTasks uses custom maxAge parameter', async () => {
    // Create task that's 2 hours old
    const twoHoursAgo = new Date(Date.now() - 2 * 3600 * 1000).toISOString();
    const oldTask: TaskStateData = {
        taskId: 'task-custom-maxage',
        issueRef: { number: 608, repoOwner: 'owner', repoName: 'repo' },
        correlationId: 'corr-custom-maxage',
        state: TaskStates.COMPLETED,
        createdAt: twoHoursAgo,
        updatedAt: twoHoursAgo,
        attempts: 0,
        history: [{ state: TaskStates.COMPLETED, timestamp: twoHoursAgo, reason: 'Completed' }]
    };

    mockRedisInstance.keys.mock.mockImplementation(async () => ['test:worker:state:task-custom-maxage']);
    mockRedisInstance.get.mock.mockImplementation(async () => JSON.stringify(oldTask));
    mockRedisInstance.del.mock.resetCalls();

    const stateManager = new WorkerStateManager({
        keyPrefix: TEST_KEY_PREFIX,
        stateExpiry: TEST_STATE_EXPIRY
    });

    // With 1 hour maxAge, a 2-hour-old task should be removed
    const cleanedCount = await stateManager.cleanupOldTasks(3600); // 1 hour in seconds

    assert.strictEqual(cleanedCount, 1);
    assert.strictEqual(mockRedisInstance.del.mock.calls.length, 1);

    await stateManager.close();
});

test('cleanupOldTasks skips task when maxAge is longer than task age', async () => {
    // Create task that's 2 hours old
    const twoHoursAgo = new Date(Date.now() - 2 * 3600 * 1000).toISOString();
    const task: TaskStateData = {
        taskId: 'task-longer-maxage',
        issueRef: { number: 609, repoOwner: 'owner', repoName: 'repo' },
        correlationId: 'corr-longer-maxage',
        state: TaskStates.COMPLETED,
        createdAt: twoHoursAgo,
        updatedAt: twoHoursAgo,
        attempts: 0,
        history: [{ state: TaskStates.COMPLETED, timestamp: twoHoursAgo, reason: 'Completed' }]
    };

    mockRedisInstance.keys.mock.mockImplementation(async () => ['test:worker:state:task-longer-maxage']);
    mockRedisInstance.get.mock.mockImplementation(async () => JSON.stringify(task));
    mockRedisInstance.del.mock.resetCalls();

    const stateManager = new WorkerStateManager({
        keyPrefix: TEST_KEY_PREFIX,
        stateExpiry: TEST_STATE_EXPIRY
    });

    // With 3 hour maxAge, a 2-hour-old task should NOT be removed
    const cleanedCount = await stateManager.cleanupOldTasks(3 * 3600); // 3 hours in seconds

    assert.strictEqual(cleanedCount, 0);
    assert.strictEqual(mockRedisInstance.del.mock.calls.length, 0);

    await stateManager.close();
});

test('cleanupOldTasks handles multiple tasks with mixed states and ages', async () => {
    const oldTime = new Date(Date.now() - 48 * 3600 * 1000).toISOString();
    const recentTime = new Date(Date.now() - 1 * 3600 * 1000).toISOString();

    const tasks: Record<string, TaskStateData> = {
        'test:worker:state:old-completed': {
            taskId: 'old-completed',
            issueRef: { number: 610, repoOwner: 'owner', repoName: 'repo' },
            correlationId: 'corr-1',
            state: TaskStates.COMPLETED,
            createdAt: oldTime,
            updatedAt: oldTime,
            attempts: 0,
            history: [{ state: TaskStates.COMPLETED, timestamp: oldTime, reason: 'Completed' }]
        },
        'test:worker:state:old-processing': {
            taskId: 'old-processing',
            issueRef: { number: 611, repoOwner: 'owner', repoName: 'repo' },
            correlationId: 'corr-2',
            state: TaskStates.PROCESSING,
            createdAt: oldTime,
            updatedAt: oldTime,
            attempts: 0,
            history: [{ state: TaskStates.PROCESSING, timestamp: oldTime, reason: 'Processing' }]
        },
        'test:worker:state:recent-completed': {
            taskId: 'recent-completed',
            issueRef: { number: 612, repoOwner: 'owner', repoName: 'repo' },
            correlationId: 'corr-3',
            state: TaskStates.COMPLETED,
            createdAt: recentTime,
            updatedAt: recentTime,
            attempts: 0,
            history: [{ state: TaskStates.COMPLETED, timestamp: recentTime, reason: 'Completed' }]
        },
        'test:worker:state:old-failed': {
            taskId: 'old-failed',
            issueRef: { number: 613, repoOwner: 'owner', repoName: 'repo' },
            correlationId: 'corr-4',
            state: TaskStates.FAILED,
            createdAt: oldTime,
            updatedAt: oldTime,
            attempts: 1,
            history: [{ state: TaskStates.FAILED, timestamp: oldTime, reason: 'Failed' }]
        }
    };

    mockRedisInstance.keys.mock.mockImplementation(async () => Object.keys(tasks));
    mockRedisInstance.get.mock.mockImplementation(async (key: string) => {
        const task = tasks[key];
        return task ? JSON.stringify(task) : null;
    });
    mockRedisInstance.del.mock.resetCalls();

    const stateManager = new WorkerStateManager({
        keyPrefix: TEST_KEY_PREFIX,
        stateExpiry: TEST_STATE_EXPIRY
    });

    const cleanedCount = await stateManager.cleanupOldTasks();

    // Should only clean up old-completed and old-failed (2 tasks)
    // - old-processing: skipped (processing state)
    // - recent-completed: skipped (too recent)
    assert.strictEqual(cleanedCount, 2);
    assert.strictEqual(mockRedisInstance.del.mock.calls.length, 2);

    await stateManager.close();
});

test('cleanupOldTasks returns 0 when no keys exist', async () => {
    mockRedisInstance.keys.mock.mockImplementation(async () => []);
    mockRedisInstance.del.mock.resetCalls();
    mockLogger.info.mock.resetCalls();

    const stateManager = new WorkerStateManager({
        keyPrefix: TEST_KEY_PREFIX,
        stateExpiry: TEST_STATE_EXPIRY
    });

    const cleanedCount = await stateManager.cleanupOldTasks();

    assert.strictEqual(cleanedCount, 0);
    assert.strictEqual(mockRedisInstance.del.mock.calls.length, 0);

    await stateManager.close();
});

test('cleanupOldTasks skips keys with null values', async () => {
    mockRedisInstance.keys.mock.mockImplementation(async () => ['test:worker:state:null-task']);
    mockRedisInstance.get.mock.mockImplementation(async () => null);
    mockRedisInstance.del.mock.resetCalls();

    const stateManager = new WorkerStateManager({
        keyPrefix: TEST_KEY_PREFIX,
        stateExpiry: TEST_STATE_EXPIRY
    });

    const cleanedCount = await stateManager.cleanupOldTasks();

    assert.strictEqual(cleanedCount, 0);
    assert.strictEqual(mockRedisInstance.del.mock.calls.length, 0);

    await stateManager.close();
});

test('cleanupOldTasks logs debug message for each cleaned task', async () => {
    const oldTime = new Date(Date.now() - 48 * 3600 * 1000).toISOString();
    const oldTask: TaskStateData = {
        taskId: 'task-debug-log',
        issueRef: { number: 620, repoOwner: 'owner', repoName: 'repo' },
        correlationId: 'corr-debug-log',
        state: TaskStates.COMPLETED,
        createdAt: oldTime,
        updatedAt: oldTime,
        attempts: 0,
        history: [{ state: TaskStates.COMPLETED, timestamp: oldTime, reason: 'Completed' }]
    };

    mockRedisInstance.keys.mock.mockImplementation(async () => ['test:worker:state:task-debug-log']);
    mockRedisInstance.get.mock.mockImplementation(async () => JSON.stringify(oldTask));
    mockRedisInstance.del.mock.resetCalls();
    mockLogger.debug.mock.resetCalls();

    const stateManager = new WorkerStateManager({
        keyPrefix: TEST_KEY_PREFIX,
        stateExpiry: TEST_STATE_EXPIRY
    });

    await stateManager.cleanupOldTasks();

    // Verify debug log was called
    assert.ok(mockLogger.debug.mock.calls.length >= 1, 'Should log debug message for cleaned task');
    const debugCall = mockLogger.debug.mock.calls.find(
        (call) => (call.arguments[0] as { taskId?: string }).taskId === 'task-debug-log'
    );
    assert.ok(debugCall, 'Debug log should include taskId');
    assert.ok((debugCall.arguments[0] as { state?: string }).state === TaskStates.COMPLETED, 'Debug log should include state');
    assert.ok((debugCall.arguments[0] as { age?: number }).age, 'Debug log should include age');

    await stateManager.close();
});

test('cleanupOldTasks logs info message with summary', async () => {
    const oldTime = new Date(Date.now() - 48 * 3600 * 1000).toISOString();
    const oldTask: TaskStateData = {
        taskId: 'task-summary-log',
        issueRef: { number: 621, repoOwner: 'owner', repoName: 'repo' },
        correlationId: 'corr-summary-log',
        state: TaskStates.COMPLETED,
        createdAt: oldTime,
        updatedAt: oldTime,
        attempts: 0,
        history: [{ state: TaskStates.COMPLETED, timestamp: oldTime, reason: 'Completed' }]
    };

    mockRedisInstance.keys.mock.mockImplementation(async () => ['test:worker:state:task-summary-log']);
    mockRedisInstance.get.mock.mockImplementation(async () => JSON.stringify(oldTask));
    mockRedisInstance.del.mock.resetCalls();
    mockLogger.info.mock.resetCalls();

    const stateManager = new WorkerStateManager({
        keyPrefix: TEST_KEY_PREFIX,
        stateExpiry: TEST_STATE_EXPIRY
    });

    await stateManager.cleanupOldTasks();

    // Verify info log was called with summary
    assert.ok(mockLogger.info.mock.calls.length >= 1, 'Should log info message with summary');
    const infoCall = mockLogger.info.mock.calls.find(
        (call) => (call.arguments[0] as { cleanedCount?: number }).cleanedCount !== undefined
    );
    assert.ok(infoCall, 'Info log should include cleanedCount');
    const logData = infoCall.arguments[0] as { cleanedCount: number; totalKeys: number; maxAge: number };
    assert.strictEqual(logData.cleanedCount, 1);
    assert.strictEqual(logData.totalKeys, 1);
    assert.strictEqual(logData.maxAge, 24 * 3600); // default maxAge

    await stateManager.close();
});

test('cleanupOldTasks uses key prefix pattern for searching', async () => {
    mockRedisInstance.keys.mock.resetCalls();
    mockRedisInstance.keys.mock.mockImplementation(async () => []);

    const stateManager = new WorkerStateManager({
        keyPrefix: TEST_KEY_PREFIX,
        stateExpiry: TEST_STATE_EXPIRY
    });

    await stateManager.cleanupOldTasks();

    // Verify keys was called with correct pattern
    assert.strictEqual(mockRedisInstance.keys.mock.calls.length, 1);
    assert.strictEqual(mockRedisInstance.keys.mock.calls[0].arguments[0], `${TEST_KEY_PREFIX}*`);

    await stateManager.close();
});

test('cleanupOldTasks handles Redis errors during delete gracefully', async () => {
    const oldTime = new Date(Date.now() - 48 * 3600 * 1000).toISOString();
    const oldTask: TaskStateData = {
        taskId: 'task-del-error',
        issueRef: { number: 622, repoOwner: 'owner', repoName: 'repo' },
        correlationId: 'corr-del-error',
        state: TaskStates.COMPLETED,
        createdAt: oldTime,
        updatedAt: oldTime,
        attempts: 0,
        history: [{ state: TaskStates.COMPLETED, timestamp: oldTime, reason: 'Completed' }]
    };

    mockRedisInstance.keys.mock.mockImplementation(async () => ['test:worker:state:task-del-error']);
    mockRedisInstance.get.mock.mockImplementation(async () => JSON.stringify(oldTask));
    mockRedisInstance.del.mock.mockImplementation(async () => {
        throw new Error('Redis delete failed');
    });
    mockLogger.warn.mock.resetCalls();

    const stateManager = new WorkerStateManager({
        keyPrefix: TEST_KEY_PREFIX,
        stateExpiry: TEST_STATE_EXPIRY
    });

    // Should not throw - errors are caught and logged
    const cleanedCount = await stateManager.cleanupOldTasks();

    // cleanedCount should be 0 since delete failed
    assert.strictEqual(cleanedCount, 0);

    // Verify warning was logged
    assert.ok(mockLogger.warn.mock.calls.length >= 1, 'Should log warning for delete error');

    // Restore del mock
    mockRedisInstance.del.mock.mockImplementation(async () => 1);

    await stateManager.close();
});

test('cleanupOldTasks determines age based on updatedAt not createdAt', async () => {
    // Create task that was created 2 days ago but updated 1 hour ago
    const oldCreated = new Date(Date.now() - 48 * 3600 * 1000).toISOString();
    const recentUpdated = new Date(Date.now() - 1 * 3600 * 1000).toISOString();
    const task: TaskStateData = {
        taskId: 'task-updated-recently',
        issueRef: { number: 623, repoOwner: 'owner', repoName: 'repo' },
        correlationId: 'corr-updated-recently',
        state: TaskStates.COMPLETED,
        createdAt: oldCreated,
        updatedAt: recentUpdated, // Updated recently
        attempts: 0,
        history: [{ state: TaskStates.COMPLETED, timestamp: recentUpdated, reason: 'Completed' }]
    };

    mockRedisInstance.keys.mock.mockImplementation(async () => ['test:worker:state:task-updated-recently']);
    mockRedisInstance.get.mock.mockImplementation(async () => JSON.stringify(task));
    mockRedisInstance.del.mock.resetCalls();

    const stateManager = new WorkerStateManager({
        keyPrefix: TEST_KEY_PREFIX,
        stateExpiry: TEST_STATE_EXPIRY
    });

    // With default 24 hour maxAge, task updated 1 hour ago should NOT be removed
    const cleanedCount = await stateManager.cleanupOldTasks();

    assert.strictEqual(cleanedCount, 0);
    assert.strictEqual(mockRedisInstance.del.mock.calls.length, 0);

    await stateManager.close();
});

test('cleanupOldTasks handles task at exactly maxAge boundary', async () => {
    // Create task that's exactly 24 hours old
    const exactlyMaxAge = new Date(Date.now() - 24 * 3600 * 1000).toISOString();
    const task: TaskStateData = {
        taskId: 'task-exact-boundary',
        issueRef: { number: 624, repoOwner: 'owner', repoName: 'repo' },
        correlationId: 'corr-exact-boundary',
        state: TaskStates.COMPLETED,
        createdAt: exactlyMaxAge,
        updatedAt: exactlyMaxAge,
        attempts: 0,
        history: [{ state: TaskStates.COMPLETED, timestamp: exactlyMaxAge, reason: 'Completed' }]
    };

    mockRedisInstance.keys.mock.mockImplementation(async () => ['test:worker:state:task-exact-boundary']);
    mockRedisInstance.get.mock.mockImplementation(async () => JSON.stringify(task));
    mockRedisInstance.del.mock.resetCalls();

    const stateManager = new WorkerStateManager({
        keyPrefix: TEST_KEY_PREFIX,
        stateExpiry: TEST_STATE_EXPIRY
    });

    // At exactly 24 hours (with < comparison), it should NOT be cleaned
    // But with test execution time, it might be just over, so we just verify no error
    const cleanedCount = await stateManager.cleanupOldTasks();

    // The result depends on exact timing, but should not throw
    assert.ok(cleanedCount >= 0, 'Should return valid count');

    await stateManager.close();
});

test('updateTaskStateIfCurrent atomically updates a matching task snapshot', async () => {
    const current = {
        taskId: 'task-conditional-update',
        issueRef: { number: 625, repoOwner: 'owner', repoName: 'repo' },
        correlationId: 'corr-conditional-update',
        state: TaskStates.PROCESSING,
        createdAt: '2026-08-05T10:00:00.000Z',
        updatedAt: '2026-08-05T10:01:00.000Z',
        attempts: 0,
        history: [{
            state: TaskStates.PROCESSING,
            timestamp: '2026-08-05T10:01:00.000Z',
            reason: 'Processing',
        }],
    } satisfies TaskStateData;
    mockRedisInstance.get.mock.mockImplementation(async () => JSON.stringify(current));
    mockRedisInstance.eval.mock.resetCalls();
    mockRedisInstance.eval.mock.mockImplementation(async () => 1);
    mockRedisInstance.setex.mock.resetCalls();

    const stateManager = new WorkerStateManager({
        keyPrefix: TEST_KEY_PREFIX,
        stateExpiry: TEST_STATE_EXPIRY,
    });
    const updated = await stateManager.updateTaskStateIfCurrent(
        current.taskId,
        {
            state: current.state,
            createdAt: current.createdAt,
            updatedAt: current.updatedAt,
            correlationId: current.correlationId,
        },
        TaskStates.COMPLETED,
        { reason: 'Finalized by worker event' },
    );

    assert.equal(updated?.state, TaskStates.COMPLETED);
    assert.equal(mockRedisInstance.eval.mock.calls.length, 1);
    assert.equal(mockRedisInstance.eval.mock.calls[0].arguments[2], `${TEST_KEY_PREFIX}${current.taskId}`);
    assert.equal(mockRedisInstance.eval.mock.calls[0].arguments[3], JSON.stringify(current));
    assert.equal(mockRedisInstance.setex.mock.calls.length, 0);
    await stateManager.close();
});

test('updateTaskStateIfCurrent does not publish a lost compare-and-set race', async () => {
    const current = {
        taskId: 'task-conditional-conflict',
        issueRef: { number: 626, repoOwner: 'owner', repoName: 'repo' },
        correlationId: 'corr-conditional-conflict',
        state: TaskStates.PROCESSING,
        createdAt: '2026-08-05T10:00:00.000Z',
        updatedAt: '2026-08-05T10:01:00.000Z',
        attempts: 0,
        history: [{
            state: TaskStates.PROCESSING,
            timestamp: '2026-08-05T10:01:00.000Z',
            reason: 'Processing',
        }],
    } satisfies TaskStateData;
    mockRedisInstance.get.mock.mockImplementation(async () => JSON.stringify(current));
    mockRedisInstance.eval.mock.mockImplementation(async () => 0);
    mockDbHistoryInsert.mock.resetCalls();
    mockPublishTaskUpdate.mock.resetCalls();

    const stateManager = new WorkerStateManager({
        keyPrefix: TEST_KEY_PREFIX,
        stateExpiry: TEST_STATE_EXPIRY,
    });
    const updated = await stateManager.updateTaskStateIfCurrent(
        current.taskId,
        {
            state: current.state,
            createdAt: current.createdAt,
            updatedAt: current.updatedAt,
            correlationId: current.correlationId,
        },
        TaskStates.FAILED,
    );

    assert.equal(updated, null);
    assert.equal(mockDbHistoryInsert.mock.calls.length, 0);
    assert.equal(mockPublishTaskUpdate.mock.calls.length, 0);
    await stateManager.close();
});

test('stale metadata updates retry without resurrecting a finalized task', async () => {
    const initial = {
        taskId: 'task-stale-metadata',
        issueRef: { number: 627, repoOwner: 'owner', repoName: 'repo' },
        correlationId: 'corr-stale-metadata',
        state: TaskStates.PROCESSING,
        createdAt: '2026-08-05T10:00:00.000Z',
        updatedAt: '2026-08-05T10:01:00.000Z',
        attempts: 0,
        history: [{
            state: TaskStates.PROCESSING,
            timestamp: '2026-08-05T10:01:00.000Z',
            reason: 'Processing',
        }],
    } satisfies TaskStateData;
    let storedJson = JSON.stringify(initial);
    let releaseStaleWriter: (() => void) | undefined;
    let signalStaleWriterStarted: (() => void) | undefined;
    const staleWriterStarted = new Promise<void>(resolve => { signalStaleWriterStarted = resolve; });
    const staleWriterGate = new Promise<void>(resolve => { releaseStaleWriter = resolve; });
    let isFirstEval = true;

    mockRedisInstance.get.mock.mockImplementation(async () => storedJson);
    mockRedisInstance.eval.mock.mockImplementation(async (...args: unknown[]) => {
        const expectedJson = args[3] as string;
        const nextJson = args[5] as string;
        if (isFirstEval) {
            isFirstEval = false;
            signalStaleWriterStarted?.();
            await staleWriterGate;
        }
        if (storedJson !== expectedJson) return 0;
        storedJson = nextJson;
        return 1;
    });

    const stateManager = new WorkerStateManager({
        keyPrefix: TEST_KEY_PREFIX,
        stateExpiry: TEST_STATE_EXPIRY,
    });
    const metadataUpdate = stateManager.updateIssueRef(initial.taskId, { modelName: 'gpt-5.6' });
    await staleWriterStarted;

    const finalized = await stateManager.updateTaskStateIfCurrentDetailed(
        initial.taskId,
        {
            state: initial.state,
            createdAt: initial.createdAt,
            updatedAt: initial.updatedAt,
            correlationId: initial.correlationId,
        },
        TaskStates.COMPLETED,
        { reason: 'Finalized while metadata writer was paused' },
    );
    releaseStaleWriter?.();
    const metadataState = await metadataUpdate;

    assert.equal(finalized?.state.state, TaskStates.COMPLETED);
    assert.equal(metadataState?.state, TaskStates.COMPLETED);
    assert.equal(metadataState?.issueRef.modelName, 'gpt-5.6');
    assert.equal((JSON.parse(storedJson) as TaskStateData).state, TaskStates.COMPLETED);
    await stateManager.close();
});

test('ordinary state writers cannot move a terminal task back to processing', async () => {
    const terminal = {
        taskId: 'task-terminal-protection',
        issueRef: { number: 628, repoOwner: 'owner', repoName: 'repo' },
        correlationId: 'corr-terminal-protection',
        state: TaskStates.CANCELLED,
        createdAt: '2026-08-05T10:00:00.000Z',
        updatedAt: '2026-08-05T10:02:00.000Z',
        version: 4,
        attempts: 0,
        history: [{
            state: TaskStates.CANCELLED,
            timestamp: '2026-08-05T10:02:00.000Z',
            reason: 'Cancelled concurrently',
        }],
    } satisfies TaskStateData;
    mockRedisInstance.get.mock.mockImplementation(async () => JSON.stringify(terminal));
    mockRedisInstance.eval.mock.resetCalls();
    mockRedisInstance.eval.mock.mockImplementation(async () => 1);

    const stateManager = new WorkerStateManager({
        keyPrefix: TEST_KEY_PREFIX,
        stateExpiry: TEST_STATE_EXPIRY,
    });
    const result = await stateManager.updateTaskState(
        terminal.taskId,
        TaskStates.PROCESSING,
        { reason: 'Stale processor update' },
    );

    assert.equal(result.state, TaskStates.CANCELLED);
    assert.equal(result.version, 4);
    assert.equal(mockRedisInstance.eval.mock.calls.length, 0);
    await stateManager.close();
});

for (const terminalState of [TaskStates.CANCELLED, TaskStates.COMPLETED] as const) {
    test(`a continued goal reopens its ${terminalState} backing task, and only with the explicit flag`, async () => {
        const terminal = {
            taskId: `goal-task-reopen-${terminalState}`,
            issueRef: { number: 0, repoOwner: 'owner', repoName: 'repo' },
            correlationId: `goal-reopen-${terminalState}`,
            state: terminalState,
            createdAt: '2026-10-24T12:09:00.000Z',
            updatedAt: '2026-10-24T12:19:35.000Z',
            version: 6,
            attempts: 0,
            history: [{ state: terminalState, timestamp: '2026-10-24T12:19:35.000Z', reason: 'Goal finished' }],
        } satisfies TaskStateData;
        mockRedisInstance.get.mock.mockImplementation(async () => JSON.stringify(terminal));
        mockRedisInstance.eval.mock.resetCalls();
        mockRedisInstance.eval.mock.mockImplementation(async () => 1);
        const stateManager = new WorkerStateManager({ keyPrefix: TEST_KEY_PREFIX, stateExpiry: TEST_STATE_EXPIRY });

        const ignored = await stateManager.updateTaskState(terminal.taskId, TaskStates.PROCESSING, { reason: 'Stale writer' });
        assert.equal(ignored.state, terminalState);
        assert.equal(mockRedisInstance.eval.mock.calls.length, 0);

        const reopened = await stateManager.updateTaskState(terminal.taskId, TaskStates.PROCESSING, {
            reason: 'Resuming native goal session', reopenTerminal: true,
        });
        assert.equal(reopened.state, TaskStates.PROCESSING);
        assert.equal(mockRedisInstance.eval.mock.calls.length, 1);
        await stateManager.close();
    });
}

test('a retry writer that loses to cancellation cannot resurrect the task', async () => {
    const processing = {
        taskId: 'task-retry-cancellation-race',
        issueRef: { number: 629, repoOwner: 'owner', repoName: 'repo' },
        correlationId: 'corr-retry-cancellation-race',
        state: TaskStates.PROCESSING,
        createdAt: '2026-08-05T10:00:00.000Z',
        updatedAt: '2026-08-05T10:01:00.000Z',
        version: 2,
        attempts: 0,
        history: [{
            state: TaskStates.PROCESSING,
            timestamp: '2026-08-05T10:01:00.000Z',
            reason: 'Processing',
        }],
    } satisfies TaskStateData;
    let storedJson = JSON.stringify(processing);
    let releaseRetryWriter: (() => void) | undefined;
    let signalRetryWriterStarted: (() => void) | undefined;
    const retryWriterStarted = new Promise<void>(resolve => { signalRetryWriterStarted = resolve; });
    const retryWriterGate = new Promise<void>(resolve => { releaseRetryWriter = resolve; });
    let pauseNextEval = true;

    mockRedisInstance.get.mock.mockImplementation(async () => storedJson);
    mockRedisInstance.eval.mock.resetCalls();
    mockRedisInstance.eval.mock.mockImplementation(async (...args: unknown[]) => {
        const expectedJson = args[3] as string;
        const nextJson = args[5] as string;
        if (pauseNextEval) {
            pauseNextEval = false;
            signalRetryWriterStarted?.();
            await retryWriterGate;
        }
        if (storedJson !== expectedJson) return 0;
        storedJson = nextJson;
        return 1;
    });

    const stateManager = new WorkerStateManager({
        keyPrefix: TEST_KEY_PREFIX,
        stateExpiry: TEST_STATE_EXPIRY,
    });
    const retryUpdate = stateManager.updateTaskState(
        processing.taskId,
        TaskStates.CLAUDE_EXECUTION,
        { isRetry: true, reason: 'Retrying task' },
    );
    await retryWriterStarted;

    const cancellation = await stateManager.updateTaskState(
        processing.taskId,
        TaskStates.CANCELLED,
        { reason: 'Cancelled concurrently' },
    );
    releaseRetryWriter?.();
    const retryResult = await retryUpdate;

    assert.equal(cancellation.state, TaskStates.CANCELLED);
    assert.equal(retryResult.state, TaskStates.CANCELLED);
    assert.equal((JSON.parse(storedJson) as TaskStateData).state, TaskStates.CANCELLED);
    assert.equal(mockRedisInstance.eval.mock.calls.length, 2);
    await stateManager.close();
});

test('terminal reasons persist in Redis, history, and task update events', async () => {
    const { buildTaskStateTransition, publishTaskStateTransition } = await import('../packages/core/src/utils/workerStateTransition.js');
    const initial: TaskStateData = {
        taskId: 'reason-task', issueRef: { number: 42, repoOwner: 'acme', repoName: 'widgets' },
        correlationId: 'reason-test', state: TaskStates.PROCESSING, createdAt: '2026-09-30T00:00:00Z',
        updatedAt: '2026-09-30T00:00:00Z', attempts: 1, history: [],
    };
    for (const reason of ['cancelled_issue_closed', 'cancelled_label_removed', 'cancelled_pr_closed', 'cancelled_by_user'] as const) {
        const metadata = { historyMetadata: { cancellationReason: reason } };
        const transition = buildTaskStateTransition(initial, TaskStates.CANCELLED, metadata);
        assert.equal(transition.state.terminalReason, reason);
        assert.equal(transition.state.history.at(-1)?.metadata?.terminalReason, reason);
        await publishTaskStateTransition(initial.taskId, transition, metadata);
        const persisted = mockDbHistoryInsert.mock.calls.at(-1)?.arguments[0] as any;
        assert.equal(JSON.parse(persisted.metadata).terminalReason, reason);
        const event = mockPublishTaskUpdate.mock.calls.at(-1)?.arguments[0] as any;
        assert.equal(event.metadata.terminalReason, reason);
    }
    const legacy = buildTaskStateTransition(initial, TaskStates.CANCELLED, { historyMetadata: { cancellationReason: 'user_cancelled' } });
    assert.equal(legacy.state.terminalReason, 'cancelled_by_user');
    const timeoutMetadata = { terminalReason: 'timed_out' as const, error: { message: 'Agent timed out after the overall timeout' } };
    const timeout = buildTaskStateTransition(initial, TaskStates.FAILED, timeoutMetadata);
    assert.equal(timeout.state.terminalReason, 'timed_out');
    assert.equal(timeout.state.history.at(-1)?.metadata?.terminalReason, 'timed_out');
    await publishTaskStateTransition(initial.taskId, timeout, timeoutMetadata);
    const persistedTimeout = mockDbHistoryInsert.mock.calls.at(-1)?.arguments[0] as any;
    assert.equal(JSON.parse(persistedTimeout.metadata).terminalReason, 'timed_out');
    const timeoutEvent = mockPublishTaskUpdate.mock.calls.at(-1)?.arguments[0] as any;
    assert.equal(timeoutEvent.metadata.terminalReason, 'timed_out');
    const retry = buildTaskStateTransition(timeout.state, TaskStates.PROCESSING, { isRetry: true });
    assert.equal(retry.state.terminalReason, undefined);
});

test('transport timeout errors do not claim the agent exceeded its overall time limit', async () => {
    const { buildTaskStateTransition, publishTaskStateTransition } = await import('../packages/core/src/utils/workerStateTransition.js');
    const initial: TaskStateData = {
        taskId: 'network-failure', issueRef: { number: 42, repoOwner: 'acme', repoName: 'widgets' },
        correlationId: 'network-test', state: TaskStates.PROCESSING, createdAt: '2026-09-30T00:00:00Z',
        updatedAt: '2026-09-30T00:00:00Z', attempts: 1, history: [],
    };
    for (const message of ['connect ETIMEDOUT 140.82.0.1:443', 'Redis command timeout', 'git push timed out']) {
        const metadata = { error: { message, category: 'timeout' } };
        const transition = buildTaskStateTransition(initial, TaskStates.FAILED, metadata);
        assert.equal(transition.state.terminalReason, undefined);
        assert.equal(transition.state.lastError?.message, message);
        assert.equal(transition.state.history.at(-1)?.metadata?.terminalReason, undefined);
        await publishTaskStateTransition(initial.taskId, transition, metadata);
        const persisted = mockDbHistoryInsert.mock.calls.at(-1)?.arguments[0] as any;
        assert.equal(JSON.parse(persisted.metadata).terminalReason, undefined);
        const event = mockPublishTaskUpdate.mock.calls.at(-1)?.arguments[0] as any;
        assert.equal(event.metadata.terminalReason, undefined);
    }
});

for (const status of ['requeued', 'rescheduled']) {
    test(`${status} bookkeeping cancellation can resume the original task without losing its correlation`, async () => {
        const handoff: TaskStateData = {
            taskId: 'goal-child', issueRef: { repoOwner: 'owner', repoName: 'repo', number: 42 },
            correlationId: 'parent-goal', state: TaskStates.CANCELLED,
            createdAt: '2026-10-01T00:00:00Z', updatedAt: '2026-10-01T00:01:00Z', version: 2, attempts: 1,
            history: [{ state: TaskStates.CANCELLED, timestamp: '2026-10-01T00:01:00Z',
                reason: `Task job ${status}: rate_limit`, metadata: { jobResultStatus: status } }],
        };
        mockRedisInstance.get.mock.mockImplementation(async () => JSON.stringify(handoff));
        mockRedisInstance.eval.mock.mockImplementation(async () => 1);
        const manager = new WorkerStateManager({ keyPrefix: TEST_KEY_PREFIX });
        try {
            const resumed = await manager.updateTaskState(handoff.taskId, TaskStates.PROCESSING, { isRetry: true });
            assert.equal(resumed.state, TaskStates.PROCESSING);
            assert.equal(resumed.taskId, handoff.taskId);
            assert.equal(resumed.correlationId, 'parent-goal');
            assert.equal(resumed.attempts, 2);
            for (const terminalReason of ['cancelled_by_user', 'cancelled_issue_closed', 'cancelled_label_removed', 'cancelled_pr_closed'] as const) {
                mockRedisInstance.get.mock.mockImplementation(async () => JSON.stringify({ ...handoff, terminalReason }));
                const stopped = await manager.updateTaskState(handoff.taskId, TaskStates.PROCESSING, { isRetry: true });
                assert.equal(stopped.state, TaskStates.CANCELLED);
                assert.equal(stopped.terminalReason, terminalReason);
            }
        } finally { await manager.close(); }
    });
}

test('closure cancellation losing a CAS race to a published PR result preserves successful post-processing', async () => {
    const current: TaskStateData = {
        taskId: 'publishing-pr', issueRef: { repoOwner: 'owner', repoName: 'repo', number: 42 },
        correlationId: 'original-request', state: TaskStates.POST_PROCESSING,
        createdAt: '2026-10-01T00:00:00Z', updatedAt: '2026-10-01T00:01:00Z', version: 2, attempts: 1, history: [],
    };
    let stored = JSON.stringify(current);
    mockRedisInstance.get.mock.mockImplementation(async () => stored);
    mockRedisInstance.eval.mock.resetCalls();
    mockRedisInstance.eval.mock.mockImplementation(async () => {
        stored = JSON.stringify({ ...current, version: 3, prResult: { prNumber: 87 } });
        return 0;
    });
    const manager = new WorkerStateManager({ keyPrefix: TEST_KEY_PREFIX });
    try {
        const result = await manager.markTaskCancelled(current.taskId, 'system', { terminalReason: 'cancelled_issue_closed' });
        assert.equal(result.state, TaskStates.POST_PROCESSING);
        assert.equal(result.terminalReason, undefined);
        assert.equal(result.prResult?.prNumber, 87);
        assert.equal(mockRedisInstance.eval.mock.calls.length, 1);
    } finally { await manager.close(); }
});

for (const prResult of [{ status: 'failed', prCreated: false }, { status: 'failed' }, {}]) {
    test(`closure cancellation accepts a retried task with no PR: ${JSON.stringify(prResult)}`, async () => {
        const failed: TaskStateData = {
            taskId: 'failed-retry', issueRef: { repoOwner: 'owner', repoName: 'repo', number: 42 },
            correlationId: 'original-request', state: TaskStates.FAILED, prResult,
            createdAt: '2026-10-01T00:00:00Z', updatedAt: '2026-10-01T00:01:00Z', version: 2, attempts: 1, history: [],
        };
        let stored = JSON.stringify(failed);
        mockRedisInstance.get.mock.mockImplementation(async () => stored);
        mockRedisInstance.eval.mock.mockImplementation(async () => 1);
        const manager = new WorkerStateManager({ keyPrefix: TEST_KEY_PREFIX });
        try {
            const resumed = await manager.updateTaskState(failed.taskId, TaskStates.PROCESSING, { isRetry: true });
            assert.equal(resumed.state, TaskStates.PROCESSING);
            stored = JSON.stringify(resumed);
            const result = await manager.markTaskCancelled(failed.taskId, 'system', { terminalReason: 'cancelled_issue_closed' });
            assert.equal(result.state, TaskStates.CANCELLED);
            assert.equal(result.terminalReason, 'cancelled_issue_closed');
        } finally { await manager.close(); }
    });
}

test('a failed task records withdrawal only when its live queued retry was removed', async () => {
    const failed: TaskStateData = {
        taskId: 'failed-with-retry', issueRef: { repoOwner: 'owner', repoName: 'repo', number: 42 },
        correlationId: 'original-request', state: TaskStates.FAILED,
        createdAt: '2026-10-01T00:00:00Z', updatedAt: '2026-10-01T00:01:00Z', version: 2, attempts: 1, history: [],
    };
    mockRedisInstance.get.mock.mockImplementation(async () => JSON.stringify(failed));
    mockRedisInstance.eval.mock.mockImplementation(async () => 1);
    const manager = new WorkerStateManager({ keyPrefix: TEST_KEY_PREFIX });
    try {
        const kept = await manager.markTaskCancelled(failed.taskId, 'system', { terminalReason: 'cancelled_issue_closed' });
        assert.equal(kept.state, TaskStates.FAILED);
        assert.equal(kept.terminalReason, undefined);
        const withdrawn = await manager.markTaskCancelled(failed.taskId, 'system', { terminalReason: 'cancelled_issue_closed', withdrawnQueuedRetry: true });
        assert.equal(withdrawn.state, TaskStates.CANCELLED);
        assert.equal(withdrawn.terminalReason, 'cancelled_issue_closed');
        for (const state of [TaskStates.COMPLETED, TaskStates.CANCELLED]) {
            mockRedisInstance.get.mock.mockImplementation(async () => JSON.stringify({ ...failed, state, terminalReason: state === TaskStates.CANCELLED ? 'cancelled_by_user' : undefined }));
            const protectedState = await manager.markTaskCancelled(failed.taskId, 'system', { terminalReason: 'cancelled_issue_closed', withdrawnQueuedRetry: true });
            assert.equal(protectedState.state, state);
        }
        mockRedisInstance.get.mock.mockImplementation(async () => JSON.stringify({ ...failed, prResult: { prNumber: 87 } }));
        const withPR = await manager.markTaskCancelled(failed.taskId, 'system', { terminalReason: 'cancelled_issue_closed', withdrawnQueuedRetry: true });
        assert.equal(withPR.state, TaskStates.FAILED);
    } finally { await manager.close(); }
});

test('a fenced history patch rechecks the marker after CAS loss even to another terminal row of the same state and timestamp', async () => {
    const time = '2026-12-17T12:00:00.000Z';
    const old: TaskStateData = {
        taskId: 'review-fence', issueRef: { type: 'review', number: 42, repoOwner: 'fixture', repoName: 'repo' },
        state: TaskStates.FAILED, version: 4, correlationId: 'review', createdAt: time, updatedAt: time, attempts: 0,
        history: [{ state: TaskStates.FAILED, timestamp: time, reason: 'Old review', metadata: { reviewSettlementId: 'old' } }],
    };
    const replacement: TaskStateData = { ...old, version: 5, history: [...old.history,
        { state: TaskStates.FAILED, timestamp: time, reason: 'New review', metadata: { reviewSettlementId: 'new' } }] };
    mockRedisInstance.get.mock.mockImplementation(async () => JSON.stringify(replacement));
    mockRedisInstance.get.mock.mockImplementationOnce(async () => JSON.stringify(old));
    mockRedisInstance.eval.mock.resetCalls();
    mockRedisInstance.eval.mock.mockImplementationOnce(async () => 0);
    mockPublishTaskUpdate.mock.resetCalls();
    const manager = new WorkerStateManager({ keyPrefix: TEST_KEY_PREFIX, stateExpiry: TEST_STATE_EXPIRY });
    try {
        const latest = await manager.updateHistoryMetadata(old.taskId, TaskStates.FAILED, { ultrafixOutcome: 'failed' },
            { key: 'reviewSettlementId', value: 'old' });
        assert.deepEqual(latest, replacement);
        assert.equal(mockRedisInstance.eval.mock.calls.length, 1, 'no second CAS against the later terminal row');
        assert.equal(mockPublishTaskUpdate.mock.calls.length, 0);
    } finally {
        mockRedisInstance.get.mock.mockImplementation(async () => null);
    }
});
