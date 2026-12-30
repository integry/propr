import { matchesMonitoredBranch, selectMonitoredBranch, trimGitBranchInput } from '@propr/shared';
import type { ConnectInlinePreviewPolicy, GitHubAttachmentCapacity, GitHubAttachmentPlanOverride } from '@propr/shared';
/**
 * Repository Configuration API
 *
 * Functions for interacting with the ProPR backend repository configuration endpoints.
 * These functions provide a typed interface to list, add, update, and remove monitored repositories.
 */

import { ApiClient, createApiClient } from "./index.js";
import type { RequestOptions } from "./types.js";

/**
 * Progress information for repository indexing.
 */
export interface RepositoryIndexingProgress {
  /**
   * Total number of files to process.
   */
  totalFiles: number;

  /**
   * Number of files already processed.
   */
  processedFiles: number;

  /**
   * Percentage of indexing completed (0-100).
   */
  percentComplete: number;

  /**
   * Total input tokens used during indexing.
   */
  inputTokens: number;

  /**
   * Total output tokens used during indexing.
   */
  outputTokens: number;

  /**
   * Current phase of indexing.
   */
  phase: "files" | "directories" | "done";

  /**
   * Total number of directories to process.
   */
  totalDirectories: number;

  /**
   * Number of directories already processed.
   */
  processedDirectories: number;
}

/**
 * Status information for a repository's indexing state.
 */
export interface RepositoryIndexingStatus {
  /**
   * The full repository name in "owner/repo" format.
   */
  full_name: string;

  /**
   * The branch being indexed.
   */
  branch: string;

  /**
   * Current indexing status.
   */
  indexing_status: "idle" | "indexing" | "completed" | "failed";

  /**
   * Timestamp of when the repository was last indexed.
   */
  last_indexed_at: string | null;

  /**
   * Git hash of the last indexed commit.
   */
  last_indexed_hash: string | null;

  /**
   * Message of the last indexed commit.
   */
  last_indexed_commit_message: string | null;

  /**
   * Path to the repository's icon file discovered during indexing.
   */
  icon_path: string | null;

  /**
   * Progress information if indexing is in progress.
   */
  progress?: RepositoryIndexingProgress;
}

/**
 * Response from the trigger indexing endpoint.
 */
export interface TriggerIndexingResponse {
  /**
   * Whether the indexing was successfully triggered.
   */
  success: boolean;

  /**
   * The job ID for tracking the indexing job.
   */
  jobId?: string;

  /**
   * Correlation ID for the indexing job.
   */
  correlationId?: string;

  /**
   * The repository being indexed.
   */
  repository?: string;

  /**
   * Whether this is a full reindex.
   */
  fullReindex?: boolean;

  /**
   * The base branch being indexed.
   */
  baseBranch?: string;

  /**
   * Error message if the request failed.
   */
  error?: string;
}

/**
 * Response from the get indexing status endpoint.
 */
export interface GetIndexingStatusResponse {
  /**
   * Array of repository indexing statuses.
   */
  repositories: RepositoryIndexingStatus[];
}

/**
 * A monitored repository configuration.
 */
export interface MonitoredRepo {
  /**
   * Unique identifier for the repository configuration.
   */
  id: string;

  /**
   * The full repository name in "owner/repo" format.
   */
  name: string;

  /**
   * Whether monitoring is enabled for this repository.
   */
  enabled: boolean;

  /**
   * Whether failed CI should trigger automatic follow-up work for this repository.
   */
  autoFollowupOnFailedCi: boolean;

  /**
   * Whether Inbox and push notifications are generated for this repository.
   * Omitted by older servers; treat omission as enabled.
   */
  notificationsEnabled?: boolean;

  /**
   * Repository-wide override of the instance merge-conflict auto-resolve
   * default. Omitted or null means the repository inherits the instance value.
   */
  autoResolveMergeConflicts?: boolean | null;

  /**
   * Whether the repository's GitHub pull request template is appended to PR
   * descriptions when it has no .propr/pr-template.md. Omission reads as enabled.
   */
  githubPrTemplateFallback?: boolean;

  /**
   * Whether ProPR pull requests are assigned automatically. Omitted by older
   * servers; treat omission as disabled.
   */
  autoAssignPullRequests?: boolean;

  /**
   * Whether the pull request title shows the PR state as a leading emoji.
   * Controls the title only. Omitted by older servers; treat omission as enabled.
   */
  prTitleStatus?: boolean;
  autoPlanOnIntake?: boolean;
  needsInputLabel?: string;

  /**
   * GitHub login assigned instead of the issue author; null or omitted means
   * the issue author is assigned.
   */
  autoAssignDefaultAssignee?: string | null;

  /**
   * Whether a GitHub review is requested from the assigned user. Omission reads as disabled.
   */
  autoAssignRequestReview?: boolean;

  /**
   * Visual evidence generated for changes with a user-visible result.
   */
  visualPreview?: VisualPreviewSettings;

  /**
   * Optional display alias for the repository.
   */
  alias?: string;

  /**
   * Optional base branch name (defaults to main/master if not specified).
   */
  baseBranch?: string;
}

export interface VisualPreviewSettings {
  githubAttachmentPlan?: GitHubAttachmentPlanOverride;
  connectInlinePreview?: ConnectInlinePreviewPolicy;
  githubAttachmentCapacity?: GitHubAttachmentCapacity;
  enabled: boolean;
  types: Array<'image' | 'video'>;
  instructions?: string;
}

/**
 * Response from the get repos endpoint.
 */
export interface GetReposResponse {
  /**
   * Array of monitored repository configurations.
   */
  repos_to_monitor: MonitoredRepo[];
}

/**
 * Options for adding a new repository.
 */
export interface AddRepoOptions {
  /** Skip an existing entry and require an optimistic revision for the write. */
  ifMissing?: boolean;
  /**
   * Optional display alias for the repository.
   */
  alias?: string;

  /**
   * Optional base branch name.
   */
  baseBranch?: string;

  /**
   * Whether monitoring is enabled. Defaults to true.
   */
  enabled?: boolean;

  /**
   * Whether failed CI should trigger automatic follow-up work. Defaults to false.
   */
  autoFollowupOnFailedCi?: boolean;

  /**
   * Whether Inbox and push notifications are generated. When omitted, the
   * server inherits the repository-wide value, defaulting to true.
   */
  notificationsEnabled?: boolean;

  /**
   * Merge-conflict auto-resolve override. Omitted keeps the repository's stored
   * override; null clears it so the repository inherits the instance default.
   */
  autoResolveMergeConflicts?: boolean | null;

  /** Automatic pull request assignment. Omitted keeps the stored repository-wide value (off by default). */
  autoAssignPullRequests?: boolean;

  /** The PR state emoji in the title. Omitted keeps the stored repository-wide value (on by default). */
  prTitleStatus?: boolean;
  autoPlanOnIntake?: boolean;
  needsInputLabel?: string;

  /** Login assigned instead of the issue author. Omitted keeps the stored value; null assigns the issue author. */
  autoAssignDefaultAssignee?: string | null;

  /** Request a GitHub review from the assigned user. Omitted keeps the stored value (off by default). */
  autoAssignRequestReview?: boolean;

  /** Visual preview policy. Defaults to disabled with image capture selected. */
  visualPreview?: VisualPreviewSettings;
}

/**
 * Options for updating a repository.
 */
export interface UpdateRepoOptions {
  /** Select the existing branch entry; baseBranch is its new value. */
  selectBranch?: string;
  /**
   * Optional new display alias.
   */
  alias?: string;

  /**
   * Optional new base branch name.
   */
  baseBranch?: string;

  /**
   * Optional new enabled state.
   */
  enabled?: boolean;

  /**
   * Optional new automatic failed-CI follow-up state.
   */
  autoFollowupOnFailedCi?: boolean;

  /** Optional repository-wide notification state. */
  notificationsEnabled?: boolean;

  /** Optional repository-wide merge-conflict auto-resolve override; null inherits the instance default. */
  autoResolveMergeConflicts?: boolean | null;

  /** Optional repository-wide GitHub pull request template fallback state. */
  githubPrTemplateFallback?: boolean;

  /** Automatic pull request assignment. Omitted keeps the stored repository-wide value (off by default). */
  autoAssignPullRequests?: boolean;

  /** The PR state emoji in the title. Omitted keeps the stored repository-wide value (on by default). */
  prTitleStatus?: boolean;
  autoPlanOnIntake?: boolean;
  needsInputLabel?: string;

  /** Login assigned instead of the issue author. Omitted keeps the stored value; null assigns the issue author. */
  autoAssignDefaultAssignee?: string | null;

  /** Request a GitHub review from the assigned user. Omitted keeps the stored value (off by default). */
  autoAssignRequestReview?: boolean;

  /** Optional visual preview policy update. */
  visualPreview?: Omit<Partial<VisualPreviewSettings>, 'instructions'> & { instructions?: string | null };
}

/**
 * Response from add/update/remove operations.
 */
export interface RepoConfigResponse {
  /**
   * Whether the operation was successful.
   */
  success: boolean;

  /**
   * Updated list of monitored repositories.
   */
  repos_to_monitor: MonitoredRepo[];
}

/**
 * Fetches the list of monitored repositories.
 *
 * @param client - Optional ApiClient instance. If not provided, one will be created.
 * @returns A promise resolving to the list of monitored repositories.
 *
 * @example
 * ```typescript
 * const result = await getRepos();
 * console.log(`Monitoring ${result.repos_to_monitor.length} repositories`);
 * for (const repo of result.repos_to_monitor) {
 *   console.log(`- ${repo.name} (${repo.enabled ? 'enabled' : 'disabled'})`);
 * }
 * ```
 */
export async function getRepos(client?: ApiClient): Promise<GetReposResponse> {
  const apiClient = client ?? (await createApiClient());

  const response = await apiClient.get<GetReposResponse>("/api/config/repos");

  return response.data;
}

/**
 * Adds a new repository to the monitored list.
 *
 * @param fullName - The full repository name in "owner/repo" format.
 * @param options - Optional configuration for the repository.
 * @param client - Optional ApiClient instance. If not provided, one will be created.
 * @returns A promise resolving to the updated repository configuration.
 *
 * @example
 * ```typescript
 * // Add a repository with default settings
 * const result = await addRepo("owner/repo");
 *
 * // Add a repository with custom settings
 * const result = await addRepo("owner/repo", {
 *   alias: "my-project",
 *   baseBranch: "develop"
 * });
 * ```
 */
export async function addRepo(
  fullName: string,
  options: AddRepoOptions = {},
  client?: ApiClient
): Promise<RepoConfigResponse> {
  const apiClient = client ?? (await createApiClient());

  // First, fetch the current list of repos
  const snapshot = await apiClient.get<GetReposResponse>("/api/config/repos");
  const currentRepos = snapshot.data;

  // Check if repo already exists
  const existingRepo = currentRepos.repos_to_monitor.find(
    (r) => options.ifMissing && !options.baseBranch ? r.name.toLowerCase() === fullName.toLowerCase() : matchesMonitoredBranch(r, fullName, options.baseBranch)
  );
  if (existingRepo) {
    if (options.ifMissing) return { ...currentRepos, success: true };
    throw new Error(`Repository "${fullName}" is already being monitored`);
  }

  const expectedRevision = snapshot.headers?.get("X-ProPR-Config-Revision");
  if (options.ifMissing && !expectedRevision) throw new Error("This instance does not support revision-checked repository setup. Use the Repositories page.");

  // Create new repo entry
  const newRepo: MonitoredRepo = {
    id: crypto.randomUUID(),
    name: currentRepos.repos_to_monitor.find(r => r.name.toLowerCase() === fullName.toLowerCase())?.name ?? fullName,
    enabled: options.enabled ?? true,
    autoFollowupOnFailedCi: options.autoFollowupOnFailedCi ?? false,
    // Omitted so the server inherits the repository-wide value (enabled for new repositories).
    ...(options.notificationsEnabled !== undefined && { notificationsEnabled: options.notificationsEnabled }),
    // Omitted keeps the stored repository-wide override; explicit null clears it (inherit the instance default).
    ...(options.autoResolveMergeConflicts !== undefined && { autoResolveMergeConflicts: options.autoResolveMergeConflicts }),
    // Omitted keeps the stored repository-wide value; the server applies an explicit value to every branch entry.
    ...(options.autoAssignPullRequests !== undefined && { autoAssignPullRequests: options.autoAssignPullRequests }),
    ...(options.autoAssignDefaultAssignee !== undefined && { autoAssignDefaultAssignee: options.autoAssignDefaultAssignee }),
    ...(options.autoAssignRequestReview !== undefined && { autoAssignRequestReview: options.autoAssignRequestReview }),
    ...(options.autoPlanOnIntake !== undefined && { autoPlanOnIntake: options.autoPlanOnIntake }),
    ...(options.needsInputLabel !== undefined && { needsInputLabel: options.needsInputLabel }),
    ...(options.prTitleStatus !== undefined && { prTitleStatus: options.prTitleStatus }),
    visualPreview: options.visualPreview ?? { enabled: false, types: ['image'] },
    alias: options.alias?.trim() || undefined,
    baseBranch: trimGitBranchInput(options.baseBranch ?? '') || undefined,
  };

  // Add to list and save
  const updatedRepos = options.ifMissing ? [newRepo] : [...currentRepos.repos_to_monitor, newRepo];

  const response = await apiClient.post<RepoConfigResponse>("/api/config/repos", {
    body: { repos_to_monitor: updatedRepos, ...(expectedRevision && { expectedRevision }), ...(options.ifMissing && { addOnly: true }) },
  });

  return response.data;
}

/**
 * Updates an existing monitored repository.
 *
 * @param fullName - The full repository name in "owner/repo" format.
 * @param updates - The fields to update.
 * @param client - Optional ApiClient instance. If not provided, one will be created.
 * @returns A promise resolving to the updated repository configuration.
 *
 * @example
 * ```typescript
 * // Enable a repository
 * const result = await updateRepo("owner/repo", { enabled: true });
 *
 * // Update multiple fields
 * const result = await updateRepo("owner/repo", {
 *   alias: "new-alias",
 *   baseBranch: "main"
 * });
 * ```
 */
export async function updateRepo(
  fullName: string,
  updates: UpdateRepoOptions,
  client?: ApiClient
): Promise<RepoConfigResponse> {
  const apiClient = client ?? (await createApiClient());

  // Fetch current repos
  const snapshot = await apiClient.get<GetReposResponse>("/api/config/repos");
  const currentRepos = snapshot.data;
  const expectedRevision = snapshot.headers?.get("X-ProPR-Config-Revision");

  // Find the repo to update
  const selected = selectMonitoredBranch(currentRepos.repos_to_monitor, fullName, updates.selectBranch);
  const repoIndex = currentRepos.repos_to_monitor.indexOf(selected);
  if (updates.baseBranch !== undefined && currentRepos.repos_to_monitor.some(r =>
    r !== selected && matchesMonitoredBranch(r, fullName, updates.baseBranch))) {
    throw new Error(`Repository "${fullName}" already has that branch entry`);
  }

  // Apply updates
  const existingRepo = currentRepos.repos_to_monitor[repoIndex];
  const connectInlinePreview = updates.visualPreview?.connectInlinePreview ?? existingRepo.visualPreview?.connectInlinePreview;
  const updatedInstructions = updates.visualPreview?.instructions === undefined
    ? existingRepo.visualPreview?.instructions
    : updates.visualPreview.instructions?.trim() || undefined;
  const updatedRepo: MonitoredRepo = {
    ...existingRepo,
    ...(updates.enabled !== undefined && { enabled: updates.enabled }),
    ...(updates.autoFollowupOnFailedCi !== undefined && { autoFollowupOnFailedCi: updates.autoFollowupOnFailedCi }),
    ...(updates.notificationsEnabled !== undefined && { notificationsEnabled: updates.notificationsEnabled }),
    // The server applies the change to every branch entry of the repository; null clears it.
    ...(updates.autoResolveMergeConflicts !== undefined && { autoResolveMergeConflicts: updates.autoResolveMergeConflicts }),
    // Omitted keeps the stored repository-wide value; the server applies an explicit value to every branch entry.
    ...(updates.autoAssignPullRequests !== undefined && { autoAssignPullRequests: updates.autoAssignPullRequests }),
    ...(updates.autoAssignDefaultAssignee !== undefined && { autoAssignDefaultAssignee: updates.autoAssignDefaultAssignee }),
    ...(updates.autoAssignRequestReview !== undefined && { autoAssignRequestReview: updates.autoAssignRequestReview }),
    ...(updates.autoPlanOnIntake !== undefined && { autoPlanOnIntake: updates.autoPlanOnIntake }),
    ...(updates.needsInputLabel !== undefined && { needsInputLabel: updates.needsInputLabel }),
    ...(updates.prTitleStatus !== undefined && { prTitleStatus: updates.prTitleStatus }),
    ...(updates.visualPreview !== undefined && {
      visualPreview: {
        ...((updates.visualPreview.githubAttachmentPlan ?? existingRepo.visualPreview?.githubAttachmentPlan) !== undefined
          ? { githubAttachmentPlan: updates.visualPreview.githubAttachmentPlan ?? existingRepo.visualPreview?.githubAttachmentPlan } : {}),
        ...(connectInlinePreview !== undefined && { connectInlinePreview }),
        enabled: updates.visualPreview.enabled ?? existingRepo.visualPreview?.enabled ?? false,
        types: updates.visualPreview.types ?? existingRepo.visualPreview?.types ?? ['image'],
        ...(updatedInstructions ? { instructions: updatedInstructions } : {})
      }
    }),
    ...(updates.alias !== undefined && { alias: updates.alias?.trim() || undefined }),
    ...(updates.baseBranch !== undefined && { baseBranch: trimGitBranchInput(updates.baseBranch ?? '') || undefined }),
  };

  // Replace in list. The template fallback is repository-wide, so every branch entry follows it.
  const updatedRepos = currentRepos.repos_to_monitor.map((repo) =>
    updates.githubPrTemplateFallback !== undefined && repo.name.toLowerCase() === fullName.toLowerCase()
      ? { ...repo, githubPrTemplateFallback: updates.githubPrTemplateFallback }
      : repo
  );
  updatedRepos[repoIndex] = {
    ...updatedRepo,
    ...(updates.githubPrTemplateFallback !== undefined && { githubPrTemplateFallback: updates.githubPrTemplateFallback }),
  };

  const response = await apiClient.post<RepoConfigResponse>("/api/config/repos", {
    body: { repos_to_monitor: updatedRepos, ...(expectedRevision && { expectedRevision }) },
  });

  return response.data;
}

/**
 * Removes a repository from the monitored list.
 *
 * @param fullName - The full repository name in "owner/repo" format.
 * @param client - Optional ApiClient instance. If not provided, one will be created.
 * @returns A promise resolving to the updated repository configuration.
 *
 * @example
 * ```typescript
 * const result = await removeRepo("owner/repo");
 * console.log(`Now monitoring ${result.repos_to_monitor.length} repositories`);
 * ```
 */
export async function removeRepo(
  fullName: string,
  client?: ApiClient,
  selectBranch?: string
): Promise<RepoConfigResponse> {
  const apiClient = client ?? (await createApiClient());

  // Fetch current repos
  const snapshot = await apiClient.get<GetReposResponse>("/api/config/repos");
  const currentRepos = snapshot.data;
  const expectedRevision = snapshot.headers?.get("X-ProPR-Config-Revision");

  // Find the repo to remove
  const selected = selectMonitoredBranch(currentRepos.repos_to_monitor, fullName, selectBranch);
  const repoIndex = currentRepos.repos_to_monitor.indexOf(selected);

  // Remove from list
  const updatedRepos = currentRepos.repos_to_monitor.filter(
    (_, index) => index !== repoIndex
  );

  const response = await apiClient.post<RepoConfigResponse>("/api/config/repos", {
    body: { repos_to_monitor: updatedRepos, ...(expectedRevision && { expectedRevision }) },
  });

  return response.data;
}

/**
 * Triggers indexing for a repository.
 *
 * @param fullName - The full repository name in "owner/repo" format.
 * @param options - Optional indexing options.
 * @param options.fullReindex - Whether to perform a full reindex. Defaults to true.
 * @param options.baseBranch - The base branch to index.
 * @param client - Optional ApiClient instance. If not provided, one will be created.
 * @returns A promise resolving to the trigger indexing response.
 *
 * @example
 * ```typescript
 * // Trigger full reindexing for a repository
 * const result = await triggerIndexing("owner/repo");
 * console.log(`Indexing started with job ID: ${result.jobId}`);
 *
 * // Trigger indexing for a specific branch
 * const result = await triggerIndexing("owner/repo", { baseBranch: "develop" });
 * ```
 */
export async function triggerIndexing(
  fullName: string,
  options: { fullReindex?: boolean; baseBranch?: string } = {},
  client?: ApiClient,
  request: Pick<RequestOptions, "signal" | "timeout" | "retry"> = {},
): Promise<TriggerIndexingResponse> {
  const apiClient = client ?? (await createApiClient());

  const response = await apiClient.post<TriggerIndexingResponse>(
    "/api/config/repos/trigger-indexing",
    {
      ...request,
      body: {
        repository: fullName,
        fullReindex: options.fullReindex ?? true,
        baseBranch: options.baseBranch,
      },
    }
  );

  return response.data;
}

/**
 * Gets the indexing status for all repositories or filters for a specific repository.
 *
 * @param fullName - Optional. The full repository name in "owner/repo" format to filter by.
 * @param client - Optional ApiClient instance. If not provided, one will be created.
 * @returns A promise resolving to the indexing status response.
 *
 * @example
 * ```typescript
 * // Get indexing status for all repositories
 * const result = await getIndexingStatus();
 * for (const repo of result.repositories) {
 *   console.log(`${repo.full_name}: ${repo.indexing_status}`);
 * }
 *
 * // Get indexing status for a specific repository
 * const result = await getIndexingStatus("owner/repo");
 * const status = result.repositories[0];
 * if (status?.progress) {
 *   console.log(`Progress: ${status.progress.percentComplete}%`);
 * }
 * ```
 */
export async function getIndexingStatus(
  fullName?: string,
  client?: ApiClient,
  request: Pick<RequestOptions, "signal" | "timeout" | "retry"> = {},
): Promise<GetIndexingStatusResponse> {
  const apiClient = client ?? (await createApiClient());

  const response = await apiClient.get<GetIndexingStatusResponse>(
    "/api/config/repos/indexing-status",
    request,
  );

  // Filter by fullName if provided
  if (fullName) {
    const filtered = response.data.repositories.filter(
      (repo) => repo.full_name.toLowerCase() === fullName.toLowerCase()
    );
    return { repositories: filtered };
  }

  return response.data;
}

/**
 * Repository API namespace providing all repository configuration operations.
 *
 * @example
 * ```typescript
 * import { reposApi } from "@propr/cli/api";
 *
 * // List all monitored repos
 * const { repos_to_monitor } = await reposApi.getRepos();
 *
 * // Add a new repo
 * await reposApi.addRepo("owner/repo", { alias: "my-project" });
 *
 * // Update a repo
 * await reposApi.updateRepo("owner/repo", { enabled: false });
 *
 * // Remove a repo
 * await reposApi.removeRepo("owner/repo");
 *
 * // Trigger indexing
 * await reposApi.triggerIndexing("owner/repo");
 *
 * // Get indexing status
 * const status = await reposApi.getIndexingStatus("owner/repo");
 * ```
 */
export const reposApi = {
  getRepos,
  addRepo,
  updateRepo,
  removeRepo,
  triggerIndexing,
  getIndexingStatus,
} as const;
