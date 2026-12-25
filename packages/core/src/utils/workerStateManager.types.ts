/**
 * `stalled` / `degenerate_output`: the agent activity watchdog stopped the run.
 * `blocked`: the agent stopped and reported a blocker (`on_blocker: report`); nothing was published.
 */
export type TaskTerminalReason = 'timed_out' | 'cost_cap_exceeded' | 'stalled' | 'degenerate_output' | 'blocked' | 'cancelled_issue_closed' | 'cancelled_label_removed' | 'cancelled_pr_closed' | 'cancelled_by_user' | 'pr_merged' | 'skipped_issue_processing' | 'skipped_issue_done';

export const TaskStates = {
    PENDING: 'pending',
    PROCESSING: 'processing',
    CLAUDE_EXECUTION: 'claude_execution',
    POST_PROCESSING: 'post_processing',
    COMPLETED: 'completed',
    FAILED: 'failed',
    CANCELLED: 'cancelled'
} as const;

export type TaskState = typeof TaskStates[keyof typeof TaskStates];

export interface IssueRef {
    number: number;
    repoOwner: string;
    repoName: string;
    type?: string;
    modelName?: string;
    agentAlias?: string;
    [key: string]: unknown;
}

export interface HistoryEntry {
    state: TaskState;
    timestamp: string;
    reason: string;
    metadata?: Record<string, unknown>;
}

export interface LastError {
    message: string;
    category: string;
    timestamp: string;
}

export interface ClaudeResultSummary {
    success: boolean;
    sessionId?: string | null;
    executionTime?: number;
    conversationId?: string | null;
}

export interface WorktreeInfo {
    [key: string]: unknown;
}

export interface PRResult {
    prNumber?: number;
    prUrl?: string;
    [key: string]: unknown;
}

export interface TaskStateData {
    taskId: string;
    issueRef: IssueRef;
    correlationId: string;
    state: TaskState;
    createdAt: string;
    updatedAt: string;
    /** Monotonically increasing revision used for compare-and-set updates. */
    version?: number;
    attempts: number;
    history: HistoryEntry[];
    lastError?: LastError;
    terminalReason?: TaskTerminalReason;
    worktreeInfo?: WorktreeInfo;
    claudeResult?: ClaudeResultSummary;
    prResult?: PRResult;
}

export interface TaskStateExpectation {
    state: TaskState;
    createdAt: string;
    updatedAt: string;
    correlationId: string;
    version?: number;
    /** Optional internal Redis lease checked in the same CAS as the task state. Never persisted. */
    lease?: { key: string; token: string };
}

export interface TaskStatePublicationResult {
    historyPersisted: boolean;
    eventPublished: boolean;
    errors: string[];
}

export interface TaskStateUpdateResult {
    state: TaskStateData;
    publication: TaskStatePublicationResult;
}

export interface CancellationMetadata {
    cancelledBy?: 'user' | 'system';
    cancelledAt?: string;
    reason?: string;
    containerStopped?: boolean;
    containerId?: string;
}

export interface UpdateMetadata {
    terminalReason?: TaskTerminalReason;
    isRetry?: boolean;
    /**
     * An operator continued the terminal goal this task backs. The task leaves
     * any terminal state, cancelled and completed included, for PROCESSING.
     */
    reopenTerminal?: boolean;
    /** The failed attempt's queued retry was removed, so its withdrawal must be recorded. */
    withdrawnQueuedRetry?: boolean;
    error?: {
        message: string;
        category?: string;
    };
    worktreeInfo?: WorktreeInfo;
    claudeResult?: ClaudeResultSummary;
    prResult?: PRResult;
    reason?: string;
    historyMetadata?: Record<string, unknown>;
    errorCategory?: string;
    commitHash?: string;
    cancellation?: CancellationMetadata;
}

export interface TaskResult {
    prUrl?: string;
    prNumber?: number;
    commitResult?: unknown;
    [key: string]: unknown;
}

export interface ResumableTaskInfo extends TaskStateData {
    isStale: boolean;
    staleDuration?: number;
}

export interface NonTerminalTaskScanResult {
    tasks: TaskStateData[];
    nextCursor: string;
}

export interface WorkerStateManagerOptions {
    redis?: Record<string, unknown>;
    keyPrefix?: string;
    stateExpiry?: number;
}

/** Queue handoffs are bookkeeping, not a withdrawal of the user's request. */
export function isBookkeepingCancellation(task: Pick<TaskStateData, 'state' | 'terminalReason' | 'history'>): boolean {
    if (task.state !== TaskStates.CANCELLED || task.terminalReason) return false;
    const entry = task.history?.at(-1);
    return ['requeued', 'rescheduled'].includes(String(entry?.metadata?.jobResultStatus))
        || /^Task job (requeued|rescheduled)(:|$)/.test(entry?.reason ?? '');
}

/** The first history entry's metadata: a task a plugin handler created names the plugin (`requestedBy`). */
export function taskCreationMetadata(issueRef: IssueRef): { metadata?: { requestedBy: string } } {
    return typeof issueRef.requestedBy === 'string' ? { metadata: { requestedBy: issueRef.requestedBy } } : {};
}
