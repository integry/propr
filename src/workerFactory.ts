import type { Job, Worker } from 'bullmq';
import { finishAutomaticCiQueueAttempt } from './jobs/prAutomaticCiBatch.js';
import { DURABLE_ISSUE_JOB } from '@propr/core';
import type {
    AgentRunJobData,
    CommentJobData,
    GoalJobData,
    IssueJobData,
    IssueDispatchEnvelope,
    JobResult,
    MergeConflictJobData,
    SystemTaskJobData,
    TaskImportJobData,
} from '@propr/core';

export type MainJobData = IssueDispatchEnvelope | IssueJobData | CommentJobData | GoalJobData | TaskImportJobData | SystemTaskJobData | MergeConflictJobData | AgentRunJobData;
export type MainWorker = Worker<MainJobData, JobResult>;
export type BeforeWithdrawal = (taskId: string) => Promise<void>;
export type MainJobPreflight = (job: Job<MainJobData>, beforeWithdrawal?: BeforeWithdrawal) => Promise<JobResult | null>;

export interface MainJobProcessors {
    processDurableIssueDispatch?: (job: Job<IssueDispatchEnvelope>, beforeProcess?: MainJobPreflight) => Promise<JobResult>;
    processGitHubIssueJob: (job: Job<IssueJobData>) => Promise<JobResult>;
    processPullRequestPreviewJob?: (job: Job<CommentJobData>) => Promise<JobResult>;
    processPullRequestCommentJob: (job: Job<CommentJobData>) => Promise<JobResult>;
    processTaskImportJob: (job: Job<TaskImportJobData>) => Promise<JobResult>;
    processSystemTaskJob: (job: Job<SystemTaskJobData>) => Promise<JobResult>;
    processMergeConflictJob: (job: Job<MergeConflictJobData>) => Promise<JobResult>;
    processGoalJob: (job: Job<GoalJobData>) => Promise<JobResult>;
    processAgentRunJob: (job: Job<AgentRunJobData>) => Promise<JobResult>;
    processAgentActionJob: (job: Job<AgentRunJobData>) => Promise<JobResult>;
}

export type MainWorkerFactory = (
    queueName: string,
    processor: (job: Job<MainJobData>) => Promise<JobResult>,
    options: { concurrency: number; autorun: boolean },
) => Promise<MainWorker>;

export function createMainJobProcessor(processors: MainJobProcessors, beforeProcess?: MainJobPreflight) {
    return async (job: Job<MainJobData>): Promise<JobResult> => {
        if (job.name === DURABLE_ISSUE_JOB) {
            if (!processors.processDurableIssueDispatch) throw new Error('Versioned issue dispatch handler is unavailable');
            return processors.processDurableIssueDispatch(job as Job<IssueDispatchEnvelope>, beforeProcess);
        }
        const stopped = await beforeProcess?.(job);
        if (job.name === 'processPullRequestComment') {
            const prJob = job as Job<CommentJobData>;
            const result = stopped ?? await processors.processPullRequestCommentJob(prJob);
            if (prJob.data?.automaticCiCooldown) await finishAutomaticCiQueueAttempt(prJob, result);
            return result;
        }
        if (stopped) return stopped;
        switch (job.name) {
            case 'processGitHubIssue':
                return processors.processGitHubIssueJob(job as Job<IssueJobData>);
            case 'processPullRequestPreview':
                if (!processors.processPullRequestPreviewJob) throw new Error('Standalone preview capture unavailable');
                return processors.processPullRequestPreviewJob(job as Job<CommentJobData>);
            case 'processTaskImport':
                return processors.processTaskImportJob(job as Job<TaskImportJobData>);
            case 'processSystemTask':
                return processors.processSystemTaskJob(job as Job<SystemTaskJobData>);
            case 'processMergeConflict':
                return processors.processMergeConflictJob(job as Job<MergeConflictJobData>);
            case 'processGoal':
                return processors.processGoalJob(job as Job<GoalJobData>);
            case 'processAgentRun':
                return processors.processAgentRunJob(job as Job<AgentRunJobData>);
            case 'processAgentAction':
                return processors.processAgentActionJob(job as Job<AgentRunJobData>);
            default:
                throw new Error(`Unknown job type: ${job.name}`);
        }
    };
}

export async function createConfiguredMainWorker(options: {
    queueName: string;
    concurrency: number;
    workerFactory: MainWorkerFactory;
    processors: MainJobProcessors;
    beforeProcess?: MainJobPreflight;
    beforeRun?: (worker: MainWorker) => void;
}): Promise<MainWorker> {
    const worker = await options.workerFactory(
        options.queueName,
        createMainJobProcessor(options.processors, options.beforeProcess),
        { concurrency: options.concurrency, autorun: false },
    );
    options.beforeRun?.(worker);
    void worker.run().catch(error => worker.emit('error', error));
    return worker;
}
