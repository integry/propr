// Task queue metrics helper functions
import { Redis } from 'ioredis';
import { DURABLE_ISSUE_JOB, type IssueDispatchEnvelope } from './issueDispatchDelivery.js';
import type { Job } from 'bullmq';
import type {
    IssueJobData,
    JobData,
    JobResult,
    AiMetrics,
    ActivityLog,
    MetricsUpdateOptions,
} from './taskQueue.types.js';

/** Descriptive queue telemetry only, never dispatch or authorization input. */
export function issueQueueTelemetryData(job: Job<JobData> | undefined | null): Partial<IssueJobData> {
    if (!job) return {};
    if (job.name !== DURABLE_ISSUE_JOB) return job.data as IssueJobData;
    const payload = (job.data as IssueDispatchEnvelope).payload;
    return payload && typeof payload === 'object' ? payload as Partial<IssueJobData> : {};
}

export function getRepoFullName(job: Job<JobData> | undefined | null): string | null {
    if (!job?.data) return null;
    const data = issueQueueTelemetryData(job);
    if (data.repository) return data.repository;
    if (data.repoOwner && data.repoName) return `${data.repoOwner}/${data.repoName}`;
    return null;
}

function extractCostFromResult(result: JobResult | undefined): number {
    const claudeResult = result?.claudeResult;
    if (!claudeResult) return 0;
    return claudeResult.claudeCostUsd || claudeResult.costUsd || claudeResult.finalResult?.cost_usd || 0;
}

function extractModel(result: JobResult | undefined, job: Job<JobData>): string {
    const data = issueQueueTelemetryData(job);
    return result?.claudeResult?.model || data?.modelName || 'unknown';
}

function extractTurns(result: JobResult | undefined): number {
    const claudeResult = result?.claudeResult;
    if (!claudeResult) return 0;
    return claudeResult.claudeNumTurns || claudeResult.finalResult?.num_turns || 0;
}

export function buildAiMetrics(
    job: Job<JobData>,
    result: JobResult | undefined,
    repoFullName: string | null,
    status: 'success' | 'failed'
): AiMetrics {
    const cost = extractCostFromResult(result);
    const parsedCost = typeof cost === 'string' ? parseFloat(cost) : cost;
    const data = issueQueueTelemetryData(job);

    return {
        timestamp: job.timestamp,
        cost: parsedCost,
        model: extractModel(result, job),
        turns: extractTurns(result),
        executionTimeMs: result?.claudeResult?.executionTime || 0,
        issueNumber: data?.number || data?.issueNumber,
        repo: repoFullName,
        status,
        correlationId: data?.correlationId || result?.correlationId,
    };
}

export async function updateCompletedMetrics(
    metricsRedis: Redis,
    job: Job<JobData>,
    result: JobResult | undefined,
    options: MetricsUpdateOptions
): Promise<void> {
    const { duration, repoFullName } = options;
    const dateKey = new Date().toISOString().split('T')[0];
    await metricsRedis.incr('metrics:jobs:processed');
    await metricsRedis.incr(`metrics:daily:${dateKey}:processed`);
    const totalProcessed = await metricsRedis.get('metrics:jobs:processed') || '1';
    const currentAvg = parseFloat(await metricsRedis.get('metrics:jobs:avgTime') || '0');
    const newAvg = ((currentAvg * (parseInt(totalProcessed) - 1)) + (duration / 1000)) / parseInt(totalProcessed);
    await metricsRedis.set('metrics:jobs:avgTime', newAvg.toFixed(2));
    if (repoFullName) await metricsRedis.sadd('active:repositories', repoFullName);
    if (result?.claudeResult) {
        const aiMetrics = buildAiMetrics(job, result, repoFullName, 'success');
        await metricsRedis.zadd('metrics:ai:log:v1', job.timestamp, JSON.stringify(aiMetrics));
    }
}

export async function logActivity(metricsRedis: Redis, activity: ActivityLog): Promise<void> {
    await metricsRedis.lpush('system:activity:log', JSON.stringify(activity));
    await metricsRedis.ltrim('system:activity:log', 0, 999);
}

export async function updateFailedMetrics(
    metricsRedis: Redis,
    job: Job<JobData> | undefined | null,
    err: Error,
    repoFullName: string | null
): Promise<void> {
    const dateKey = new Date().toISOString().split('T')[0];
    await metricsRedis.incr('metrics:jobs:failed');
    await metricsRedis.incr(`metrics:daily:${dateKey}:failed`);
    if (job?.timestamp) {
        const data = issueQueueTelemetryData(job);
        const aiMetrics: AiMetrics = {
            timestamp: job.timestamp,
            cost: 0,
            model: data?.modelName || 'unknown',
            turns: 0,
            executionTimeMs: (job.finishedOn || Date.now()) - (job.timestamp || Date.now()),
            issueNumber: data?.number,
            repo: repoFullName,
            status: 'failed',
            correlationId: data?.correlationId,
            // Long enough to keep a disk-pressure refusal's measurement, which a
            // queued submission's failure may later be settled from.
            error: err.message.substring(0, 400),
            // A job can end after fewer attempts than it was given (an unrecoverable
            // error): a queued submission whose intake ended so is settled from this mark.
            ...(typeof job.finishedOn === 'number' ? { final: true } : {}),
        };
        await metricsRedis.zadd('metrics:ai:log:v1', job.timestamp, JSON.stringify(aiMetrics));
    }
}
