/**
 * Type definitions for GitHub issue job processing.
 */

import type { Logger } from 'pino';
import type { WorkerStateManager, IssueJobData, IssuePublicationCheckpoint, WorktreeInfo, CommitResult, ClaudeCodeResponse } from '@propr/core';
import type { PostProcessingResult } from '../issueJobHelpers.js';
import type { GitHubToken } from '../githubTypes.js';

export type { GitHubToken };

export interface IssueExecutionLifecycle {
  /** Internal staged durable claim; absent for every normal production execution. */
  worktreeAuthority?: import('@propr/core').DurableIssueWorktreeAuthority;
  bindTask(taskId: string): Promise<void>;
  startWork(): Promise<void>;
  finishRuntime(): Promise<void>;
  candidateProviderRetry(error: unknown, terminationReason?: string): void;
  waitForRateLimit(payload: IssueJobData, retryAt: number, reason?: 'publication_verification_pending' | 'publication_create_pending'): Promise<void>;
}

export interface JobContext {
  processingLabelPending?: boolean;
  lifecycle?: IssueExecutionLifecycle;
  repositoryWorkflow?: import('@propr/core').ResolvedRepositoryWorkflow;
  jobId: string | undefined;
  jobName: string;
  issueRef: IssueJobData;
  correlationId: string;
  correlatedLogger: Logger;
  stateManager: WorkerStateManager;
  agentAlias: string;
  modelName: string;
  taskId: string;
  AI_PROCESSING_TAG: string;
  AI_DONE_TAG: string;
  AI_WAITING_TAG: string;
  AI_PRIMARY_TAG: string;
  PR_LABEL: string;
}

export interface CurrentIssueData {
  data: {
    state?: string;
    title: string;
    body: string | null | undefined;
    body_html?: string;
    labels: Array<{ name: string }>;
    created_at: string;
    updatedAt?: string;
    user: { login: string };
  };
}

export interface IssueComment {
  id: number;
  body: string;
  created_at?: string;
  updated_at?: string;
  body_html?: string;  // HTML with signed image URLs
  user: { login: string; type?: string };
}

export interface LabelCheckResult {
  skip: boolean;
  reason?: string;
  /** Recorded on the skipped job's task, which otherwise stays pending. */
  terminalReason?: import('@propr/core').TaskTerminalReason;
}

export interface TaskCompletionParams {
  dispatchManaged?: boolean;
  stateManager: WorkerStateManager;
  taskId: string;
  issueRef: IssueJobData;
  currentIssueLabels: string[];
  claudeResult: ClaudeCodeResponse | null;
  postProcessingResult: PostProcessingResult | null;
  commitResult: CommitResult | null;
  correlatedLogger: Logger;
}

export interface ExecuteWorktreeParams {
  job: import('bullmq').Job<IssueJobData>;
  context: JobContext;
  octokit: Awaited<ReturnType<typeof import('@propr/core').getAuthenticatedOctokit>>;
  currentIssueData: CurrentIssueData;
  repoValidation: import('@propr/core').RepoValidationResult;
  githubToken: GitHubToken;
  repoUrl: string;
  localRepoPath: string;
}

/** Publish the PR handoff before closing intake, or release it when no PR is possible. */
export type FinishIssueUpdates = (pr: number | undefined) => Promise<void>;

export interface ExecuteWorktreeResult {
  issuePublication?: IssuePublicationCheckpoint;
  finishIssueUpdates?: FinishIssueUpdates;
  worktreeInfo: WorktreeInfo;
  claudeResult: ClaudeCodeResponse;
  postProcessingResult: PostProcessingResult | null;
  commitResult: CommitResult | null;
}

export interface ExecutionParams {
  octokit: Awaited<ReturnType<typeof import('@propr/core').getAuthenticatedOctokit>>;
  worktreeInfo: WorktreeInfo;
  fileChangesBase: string;
  issueRef: IssueJobData;
  githubToken: GitHubToken;
  currentIssueData: CurrentIssueData;
  issueComments: IssueComment[];
  issueUpdatePrompt?: string;
  /** Effective preview settings for the whole run, shared by the prompt and post-processing. */
  visualPreviewSettings: import('@propr/core').VisualPreviewSettings;
}
