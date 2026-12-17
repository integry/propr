import type { TaskState, TaskStateData, TaskStateExpectation, UpdateMetadata } from '@propr/core';

/** A processing task with an acknowledged terminal write for tests that focus on the review prompt. */
export function createReviewTaskStateFixture(taskId: string) {
    let task: TaskStateData = {
        taskId, state: 'processing', version: 1, correlationId: 'review', history: [], attempts: 0,
        issueRef: { number: 42, repoOwner: 'fixture', repoName: 'fixture' },
        createdAt: '2026-12-17T09:00:00Z', updatedAt: '2026-12-17T09:00:00Z',
    };
    return {
        getTaskState: async () => task,
        updateTaskState: async () => task,
        updateHistoryMetadata: async () => task,
        updateTaskStateIfCurrentDetailed: async (_id: string, _expected: TaskStateExpectation, state: TaskState, metadata: UpdateMetadata) => {
            task = { ...task, state, history: [...task.history, {
                state, timestamp: task.updatedAt, reason: metadata.reason ?? '', metadata: metadata.historyMetadata,
            }] };
            return { state: task, publication: { historyPersisted: true, eventPublished: true, errors: [] } };
        },
    };
}
