import { deploymentQueueNames } from './queueCompatibility.js';
import { repositoryStorageLifecycle, protectStorageQueue, isWorktreeDiskPressureError, worktreeDiskPressureLogFields } from '../storage/lifecycle.js';
import { guardIssueQueueMode, readIssueDispatchMode } from './issueDispatchCutover.js';
import { DURABLE_ISSUE_JOB } from './issueDispatchDelivery.js';
import { deferIssueJobOnDiskPressure, endIssueDiskPressureWait, isFinalJobFailure, ISSUE_JOB_NAME } from './issueDiskPressureDeferral.js';
// Task queue module for processing GitHub issues and PR comments
import { Queue, Worker, Job, QueueOptions, WorkerOptions } from 'bullmq';
import * as bullmq from 'bullmq';
import { Redis, RedisOptions } from 'ioredis';
import logger from '../utils/logger.js';
import { resolveMaxStalledCount } from './stallPolicy.js';
import { stopStalledAttemptContainers } from '../claude/docker/stalledAttemptContainers.js';
import 'dotenv/config';

// Re-export types for backward compatibility
export type {
    IssueJobData,
    AgentCapacityDeferralData,
    CommentJobData,
    UnprocessedComment,
    TaskImportJobData,
    GoalJobData,
    SystemTaskJobData,
    IndexingJobData,
    MergeConflictJobData,
    AgentRunJobData,
    AgentRunPhase,
    SystemAction,
    AutoResolveContext,
    JobData,
    ClaudeOutputResult,
    ClaudeResult,
    JobResult,
    AiMetrics,
    WorkerCreateOptions,
    ActivityLog,
    MetricsUpdateOptions,
    ProcessorFunction,
} from './taskQueue.types.js';

import type {
    IssueJobData,
    CommentJobData,
    GoalJobData,
    IndexingJobData,
    JobData,
    JobResult,
    WorkerCreateOptions,
    ActivityLog,
    ProcessorFunction,
} from './taskQueue.types.js';

import {
    getRepoFullName,
    issueQueueTelemetryData,
    updateCompletedMetrics,
    updateFailedMetrics,
    logActivity,
} from './taskQueue.metrics.js';

const REDIS_HOST = process.env.REDIS_HOST || '127.0.0.1';
const REDIS_PORT = parseInt(process.env.REDIS_PORT || '6379', 10);

const connectionOptions: RedisOptions = {
    host: REDIS_HOST,
    port: REDIS_PORT,
    maxRetriesPerRequest: null,
    enableReadyCheck: false,
    lazyConnect: true,
};

// Lazy-initialized Redis connection and queues
let redisConnection: Redis | null = null;
let _issueQueue: Queue<IssueJobData | CommentJobData | import('./taskQueue.types.js').GoalJobData> | null = null;
let _indexingQueue: Queue<IndexingJobData> | null = null;
let isInitialized = false;

export const { issue: GITHUB_ISSUE_QUEUE_NAME, indexing: INDEXING_QUEUE_NAME } = deploymentQueueNames();
export const COMMENT_BATCH_DELAY_MS = parseInt(process.env.COMMENT_BATCH_DELAY_MS || '3000', 10);

/**
 * Initialize Redis connection and queues lazily.
 * This prevents module-level connections that cause test hangs.
 */
async function ensureInitialized(): Promise<void> {
    if (isInitialized) return;

    redisConnection = new Redis(connectionOptions);

    redisConnection.on('connect', () => {
        logger.info('Successfully connected to Redis for BullMQ.');
    });

    redisConnection.on('error', (err: Error) => {
        logger.error({ err }, 'Redis connection error for BullMQ.');
    });

    await redisConnection.connect();

    const issueQueueOptions: QueueOptions = {
        connection: redisConnection,
        defaultJobOptions: {
            attempts: 3,
            backoff: {
                type: 'exponential',
                delay: 2000,
            },
            removeOnComplete: {
                age: 24 * 3600,
                count: 1000,
            },
            removeOnFail: {
                age: 7 * 24 * 3600,
            },
        },
    };

    _issueQueue = protectStorageQueue(new Queue<IssueJobData | CommentJobData | GoalJobData>(GITHUB_ISSUE_QUEUE_NAME, issueQueueOptions));
    const addIssueQueueJob = _issueQueue.add.bind(_issueQueue);
    _issueQueue.add = async (name, data, options) => {
        if (name === ISSUE_JOB_NAME || name === DURABLE_ISSUE_JOB) {
            const { db } = await import('../db/connection.js');
            await guardIssueQueueMode(db, name);
        }
        return addIssueQueueJob(name, data, options);
    };
    _issueQueue.on('error', (err: Error) => {
        logger.error({ queue: GITHUB_ISSUE_QUEUE_NAME, err }, 'Queue error');
    });

    const indexingQueueOptions: QueueOptions = {
        connection: redisConnection,
        defaultJobOptions: {
            attempts: 3,
            backoff: {
                type: 'exponential',
                delay: 30000,
            },
            removeOnComplete: {
                age: 7 * 24 * 3600, // Keep for 7 days
                count: 500,
            },
            removeOnFail: {
                age: 14 * 24 * 3600, // Keep failed for 14 days for debugging
            },
        },
    };

    _indexingQueue = protectStorageQueue(new Queue<IndexingJobData>(INDEXING_QUEUE_NAME, indexingQueueOptions));
    _indexingQueue.on('error', (err: Error) => {
        logger.error({ queue: INDEXING_QUEUE_NAME, err }, 'Indexing Queue error');
    });

    isInitialized = true;
    logger.debug('Task queues initialized lazily');
}

/** Same native ioredis connection supplied to BullMQ; ProPR's claims and
 * failure log use native commands outside BullMQ's portable Redis facade. */
export async function getIssueQueueRedis(): Promise<Redis> {
    await ensureInitialized();
    return redisConnection!;
}

/**
 * Get the issue queue, initializing if needed.
 */
export async function getIssueQueue(): Promise<Queue<IssueJobData | CommentJobData | import('./taskQueue.types.js').GoalJobData>> {
    await ensureInitialized();
    return _issueQueue!;
}

/**
 * Get the indexing queue, initializing if needed.
 */
export async function getIndexingQueue(): Promise<Queue<IndexingJobData>> {
    await ensureInitialized();
    return _indexingQueue!;
}

// Legacy synchronous exports for backward compatibility
// These will throw if accessed before initialization
// Use getIssueQueue(), getIndexingQueue() for safe access
export const issueQueue = new Proxy({} as Queue<IssueJobData | CommentJobData | import('./taskQueue.types.js').GoalJobData>, {
    get(_target, prop) {
        if (!_issueQueue) {
            throw new Error('issueQueue accessed before initialization. Use getIssueQueue() instead or call ensureInitialized() first.');
        }
        return (_issueQueue as unknown as Record<string | symbol, unknown>)[prop];
    }
});

export const indexingQueue = new Proxy({} as Queue<IndexingJobData>, {
    get(_target, prop) {
        if (!_indexingQueue) {
            throw new Error('indexingQueue accessed before initialization. Use getIndexingQueue() instead or call ensureInitialized() first.');
        }
        return (_indexingQueue as unknown as Record<string | symbol, unknown>)[prop];
    }
});

/**
 * Create a Redis connection for metrics (separate from queue connection).
 */
function createMetricsRedis(): Redis {
    return new Redis({
        host: REDIS_HOST,
        port: REDIS_PORT,
        maxRetriesPerRequest: null,
        enableReadyCheck: false,
    });
}

/**
 * A plan issue refines while its PR has queued or running work. A failed
 * attempt settles it, so the retry BullMQ then delays, and later resumes,
 * must bring refinement back; and a retry that then succeeds cannot settle it
 * through its task, which stays failed, so the job's completion does.
 * Best effort, like the task-side settlement.
 */
async function syncPlanRefinementForJobAttempt(job: Job | undefined): Promise<void> {
    if (!job) return;
    try {
        const { syncPlanRefinementForJob } = await import('../services/taskPlanning/planRefinementSettlement.js');
        await syncPlanRefinementForJob(job.data);
    } catch (error) {
        logger.warn({ jobId: job.id, error: (error as Error).message }, 'Failed to sync plan refinement for job attempt');
    }
}

/**
 * A submission's intake job can fail for good before its processor runs, as
 * when worktree admission refuses it, so nothing else records that it ended.
 * Best effort: a submission left queued is still reconciled when it is read.
 */
async function finalizeSubmissionIntakeAttempt(job: Job | undefined, err: Error): Promise<void> {
    if (!job) return;
    try {
        const { finalizeSubmissionIntakeFailure, queueSubmissionIntakeEvidence } = await import('../services/taskSubmissionIntake.js');
        const evidence = queueSubmissionIntakeEvidence(getIssueQueue, getIssueQueueRedis);
        const outcome = await finalizeSubmissionIntakeFailure(job as unknown as Parameters<typeof finalizeSubmissionIntakeFailure>[0], err, { job: jobId => evidence.job(jobId) });
        if (outcome === 'recorded') logger.warn({ jobId: job.id, errMessage: err.message }, 'Submission intake failed before any task; recorded it as retryable');
    } catch (error) {
        logger.warn({ jobId: job.id, error: (error as Error).message }, 'Failed to record a submission intake failure');
    }
}

/**
 * Whether this failed job instance is still in the queue, read after BullMQ moved it to failed: `removed` when
 * its `removeOnFail` deleted it, or when the ID now holds another job (a replacement, recognised by its
 * creation timestamp); `retained` when this instance is in the failed set. The retry instructions follow it.
 */
async function failedJobRetention(job: Job): Promise<'removed' | 'retained' | 'unknown'> {
    if (job.opts?.removeOnFail === true) return 'removed';
    if (!job.id) return 'unknown';
    try {
        const stored = await (await getIssueQueue()).getJob(job.id) as Job | undefined;
        if (!stored || stored.timestamp !== job.timestamp) return 'removed';
        return await stored.getState() === 'failed' ? 'retained' : 'unknown';
    } catch (error) {
        logger.warn({ jobId: job.id, error: (error as Error).message }, 'Could not read whether a failed issue job is retained');
        return 'unknown';
    }
}

/**
 * An issue job that failed for good on a disk-pressure refusal (its wait for
 * free space ran out, or waiting is disabled and its retries are spent): the
 * refused attempt never reached its processor, so nothing told the issue or its
 * plan. Earlier attempts may have run (`issueJobAdmitted`); the report says
 * which. The failed job is left to its retention: removed on failure, a
 * relabel retries it; kept as evidence, BullMQ deduplicates the issue's next
 * trigger against its job ID. The report reads which (`failedJobRetention`)
 * and tells the issue how to retry accordingly. Runs after the
 * submission intake read the failed job. Best effort.
 */
async function settleIssueDiskPressureFailure(job: Job | undefined, err: Error): Promise<void> {
    if (!job || job.name !== ISSUE_JOB_NAME || !isWorktreeDiskPressureError(err) || !isFinalJobFailure(job, err)) return;
    try {
        const { reportIssueDiskPressureRefusal } = await import('../services/issueDiskPressureRefusal.js');
        await reportIssueDiskPressureRefusal(job as unknown as Parameters<typeof reportIssueDiskPressureRefusal>[0], { error: err, retention: await failedJobRetention(job) });
    } catch (error) {
        logger.warn({ jobId: job.id, error: (error as Error).message }, 'Failed to report an issue job refused for disk pressure');
    }
}

/**
 * Create a worker for processing jobs. Initializes Redis connection if needed.
 */
export async function createWorker<T extends JobData = JobData, R extends JobResult = JobResult>(
    queueName: string,
    processorFunction: ProcessorFunction<T, R>,
    options: WorkerCreateOptions = {}
): Promise<Worker<T, R>> {
    await ensureInitialized();

    const concurrency = options.concurrency || parseInt(process.env.WORKER_CONCURRENCY || '5', 10);

    const workerOptions: WorkerOptions = {
        connection: redisConnection!,
        concurrency: concurrency,
        autorun: options.autorun ?? true,
        maxStalledCount: resolveMaxStalledCount(),
    };

    const worker = new Worker<T, R>(queueName, async job => {
        if (job.name === ISSUE_JOB_NAME || job.name === DURABLE_ISSUE_JOB) {
            const { db } = await import('../db/connection.js');
            const mode = await readIssueDispatchMode(db);
            if (mode === 'transition') {
                await job.moveToDelayed(Date.now() + 30_000, job.token);
                throw new bullmq.DelayedError();
            }
            if (mode === 'durable' && job.name === ISSUE_JOB_NAME || mode === 'legacy' && job.name === DURABLE_ISSUE_JOB) {
                logger.warn({ jobId: job.id, jobName: job.name, mode }, 'Skipped issue delivery on the wrong side of cutover');
                return { status: 'skipped', reason: 'dispatch_mode_mismatch' } as unknown as R;
            }
        }
        // A versioned job has to claim the SQLite occurrence before storage
        // admission can defer or terminally refuse it.
        if (job.name === DURABLE_ISSUE_JOB) return processorFunction(job);
        if ((job?.stalledCounter ?? 0) > 0) {
            // A redelivered attempt must not run beside the earlier attempt's agent.
            await stopStalledAttemptContainers({ jobId: job.id, correlationId: (job.data as { correlationId?: string })?.correlationId, jobName: job.name })
                .catch(error => logger.warn({ jobId: job.id, error: (error as Error).message }, 'Could not stop containers of a stalled job attempt'));
        }
        // An issue job refused at admission for disk pressure waits for free space on the same job.
        return deferIssueJobOnDiskPressure(job, () => repositoryStorageLifecycle.use(async () => {
            if (job?.name === ISSUE_JOB_NAME) await endIssueDiskPressureWait(job);
            return processorFunction(job);
        }, {
            filesystem: process.env.GIT_WORKTREES_BASE_PATH || '/tmp/git-processor/worktrees',
            reserveBytes: Number(process.env.WORKTREE_ADMISSION_RESERVE_BYTES || 2 * 1024 ** 3),
            taskBytes: Number(process.env.WORKTREE_TASK_BUDGET_BYTES || 1024 ** 3),
        }));
    }, workerOptions);

    worker.on('completed', async (job: Job<T>, result: R) => {
        // BullMQ emits this after moving the job out of active work.
        void syncPlanRefinementForJobAttempt(job as unknown as Job);
        const duration = Date.now() - job.timestamp;
        logger.info({ jobId: job.id, jobName: job.name, result, duration }, 'Job completed successfully');
        try {
            const metricsRedis = createMetricsRedis();
            const repoFullName = getRepoFullName(job as unknown as Job<JobData>);
            await updateCompletedMetrics(metricsRedis, job as unknown as Job<JobData>, result as unknown as JobResult, { duration, repoFullName });
            const issueData = issueQueueTelemetryData(job as unknown as Job<JobData>);
            const issueJob = job.name === ISSUE_JOB_NAME || job.name === DURABLE_ISSUE_JOB;
            const activity: ActivityLog = {
                id: `activity-${Date.now()}-${job.id}`,
                type: issueJob ? 'issue_processed' : 'pr_processed',
                timestamp: new Date().toISOString(),
                repository: repoFullName,
                issueNumber: issueData?.issueNumber,
                description: `Successfully processed ${issueJob ? 'issue' : 'PR'} #${issueData.number ?? issueData.issueNumber ?? 'unknown'}`,
                status: 'success'
            };
            await logActivity(metricsRedis, activity);
            await metricsRedis.quit();
        } catch (error) {
            logger.error({ error: (error as Error).message }, 'Failed to update metrics');
        }
    });

    worker.on('active', (job: Job<T>) => {
        // Only an attempt resuming after a failure or stall; first attempts are admitted by their webhook.
        if (job.attemptsMade > 0 || (job.attemptsStarted ?? 0) > 1) void syncPlanRefinementForJobAttempt(job as unknown as Job);
    });

    worker.on('failed', async (job: Job<T> | undefined, err: Error) => {
        // BullMQ emits this after moving the job to delayed for its retry, or to failed for good.
        void syncPlanRefinementForJobAttempt(job as unknown as Job | undefined);
        if (queueName === GITHUB_ISSUE_QUEUE_NAME) {
            void finalizeSubmissionIntakeAttempt(job as unknown as Job | undefined, err)
                .then(() => settleIssueDiskPressureFailure(job as unknown as Job | undefined, err));
        }
        const jobData = issueQueueTelemetryData(job as unknown as Job<JobData> | undefined);
        const issueJob = job?.name === ISSUE_JOB_NAME || job?.name === DURABLE_ISSUE_JOB;
        logger.error({
            jobId: job?.id,
            jobName: job?.name,
            data: job?.data,
            errMessage: err.message,
            stack: err.stack,
            attemptsMade: job?.attemptsMade,
            ...worktreeDiskPressureLogFields(err),
        }, 'Job failed');
        try {
            const metricsRedis = createMetricsRedis();
            const repoFullName = getRepoFullName(job as unknown as Job<JobData> | undefined);
            await updateFailedMetrics(metricsRedis, job as unknown as Job<JobData> | undefined, err, repoFullName);
            const activity: ActivityLog = {
                id: `activity-${Date.now()}-${job?.id || 'unknown'}`,
                type: 'error',
                timestamp: new Date().toISOString(),
                repository: repoFullName,
                issueNumber: jobData?.issueNumber,
                description: `Failed to process ${issueJob ? 'issue' : 'PR'} #${jobData.number ?? jobData.issueNumber ?? 'unknown'}: ${err.message}`,
                status: 'error'
            };
            await logActivity(metricsRedis, activity);
            await metricsRedis.quit();
        } catch (error) {
            logger.error({ error: (error as Error).message }, 'Failed to update failure metrics');
        }
    });

    worker.on('error', (err: Error) => {
        logger.error({
            queue: queueName,
            errMessage: err.message
        }, 'Worker error');
    });

    worker.on('stalled', (jobId: string) => {
        logger.warn({ jobId }, 'Job stalled and will be retried');
    });

    logger.info({
        queue: queueName,
        concurrency: worker.opts.concurrency,
        autorun: worker.opts.autorun,
    }, worker.opts.autorun ? 'Worker started and listening to queue' : 'Worker configured with autorun disabled');

    return worker;
}

export async function shutdownQueue(): Promise<void> {
    logger.info('Shutting down queue...');

    if (!isInitialized) {
        logger.info('Queue was never initialized, nothing to shutdown');
        return;
    }

    try {
        if (_issueQueue) {
            await _issueQueue.close();
        }
        if (_indexingQueue) {
            await _indexingQueue.close();
        }
        if (redisConnection) {
            await redisConnection.quit();
        }

        // Reset state
        _issueQueue = null;
        _indexingQueue = null;
        redisConnection = null;
        isInitialized = false;

        logger.info('Queue shutdown complete');
    } catch (err) {
        logger.error({ err }, 'Error during queue shutdown');
        throw err;
    }
}

export type { AutomaticCiCooldownJob } from './taskQueue.types.js';
