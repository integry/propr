import { type Logger } from 'pino';
import { type EnhancedLogger } from '../utils/logger.js';
import { getEventPublisher } from '../utils/eventPublisher.js';
import {
  processTaskAndCreateIssue,
  type ProcessTaskOptions,
  type PlanTask,
  type CreatedIssue,
} from './githubIssueService.js';

export interface PublishFailure {
  taskIndex: number;
  title: string;
  error: string;
  taskId?: string;
  creationRejected?: boolean;
}

export interface PublishPlanTaskOptions {
  octokit: ProcessTaskOptions['octokit'];
  owner: string;
  repoName: string;
  draftId: string;
  repository: string;
  contextConfig: { runUltrafix?: boolean; ultrafixGoal?: number | null; ultrafixMaxCycles?: number | null };
  task: PlanTask;
  taskIndex: number;
  totalCount: number;
  /** Appended to in place: the created issue on success. */
  results: CreatedIssue[];
  /** Appended to in place: the failure when the issue could not be created. */
  failures: PublishFailure[];
  eventPublisher: ReturnType<typeof getEventPublisher>;
  correlatedLogger: Logger | EnhancedLogger;
  correlationId?: string;
  beforeFallback?: () => Promise<unknown>;
}

/**
 * Creates the GitHub issue of one plan item, records the outcome in `results` or `failures` and emits
 * the matching progress event. Returns the created issue, or null when it failed.
 */
export async function publishPlanTask(options: PublishPlanTaskOptions): Promise<CreatedIssue | null> {
  const { draftId, contextConfig, task, taskIndex, totalCount, results, failures, eventPublisher, correlatedLogger } = options;
  const runUltrafix = contextConfig.runUltrafix === true;
  const result = await processTaskAndCreateIssue({
    octokit: options.octokit,
    owner: options.owner,
    repoName: options.repoName,
    task,
    taskIndex,
    draftId,
    repository: options.repository,
    runUltrafix: runUltrafix ? true : undefined,
    ultrafixGoal: runUltrafix ? contextConfig.ultrafixGoal ?? null : undefined,
    ultrafixMaxCycles: runUltrafix ? contextConfig.ultrafixMaxCycles ?? null : undefined,
    correlatedLogger,
    correlationId: options.correlationId,
    beforeFallback: options.beforeFallback,
  });

  if (result.success && result.issue) {
    results.push(result.issue);
    // Emit progress event after each successful issue creation
    await eventPublisher.publishDraftUpdate({
      draftId,
      step: 'execution',
      status: 'in_progress',
      data: {
        createdCount: results.length,
        totalCount,
        failedCount: failures.length,
        lastCreatedIssue: {
          number: result.issue.number,
          url: result.issue.url,
          title: result.issue.title
        }
      }
    });
    return result.issue;
  }

  const error = result.error || 'Unknown error';
  failures.push({ taskIndex, title: task.title, error, taskId: task.id, creationRejected: result.creationRejected === true });
  correlatedLogger.warn({
    draftId,
    taskIndex: taskIndex + 1,
    taskTitle: task.title,
    error: result.error
  }, 'Task failed, continuing with remaining tasks');

  // Emit progress event on failure as well
  await eventPublisher.publishDraftUpdate({
    draftId,
    step: 'execution',
    status: 'in_progress',
    data: {
      createdCount: results.length,
      totalCount,
      failedCount: failures.length,
      lastFailedTask: { index: taskIndex, title: task.title, error }
    }
  });
  return null;
}
