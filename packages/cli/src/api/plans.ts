/**
 * Plan Management API
 *
 * Functions for interacting with the ProPR backend plan endpoints.
 * These functions provide a typed interface to list, create, and fetch plans.
 */

import { encodeId, requireNonBlankId } from "../utils/identifiers.js";
import { ApiClient, createApiClient, ApiResponse } from "./index.js";
import type { RequestOptions } from "./types.js";

/**
 * Per-request cancellation and timeout. The signal aborts the in-flight request
 * and any retry of it.
 */
export type PlanRequestOptions = Pick<RequestOptions, "signal" | "timeout">;

/**
 * Plan status values.
 */
export type PlanStatus =
  | "draft"
  | "review"
  | "generating"
  | "refining"
  | "executing"
  | "executed"
  | "approved"
  | "merged"
  | "pr_created"
  | "failed";

/**
 * Issue summary for a plan, showing counts by status.
 */
export interface PlanIssueSummary {
  total: number;
  pending: number;
  implementing: number;
  completed: number;
  failed: number;
}

/**
 * Plan summary returned when listing plans.
 */
export interface PlanSummary {
  draft_id: string;
  name: string;
  repository: string;
  status: PlanStatus;
  initial_prompt: string | null;
  created_at: string;
  updated_at: string;
  issue_summary?: PlanIssueSummary;
}

/**
 * Context configuration for a plan.
 */
export interface PlanContextConfig {
  [key: string]: unknown;
}

/**
 * Attachment in a plan.
 */
export interface PlanAttachment {
  id: string;
  filename: string;
  contentType: string;
  size: number;
}

/**
 * Chat message in plan history.
 */
export interface PlanChatMessage {
  role: "user" | "assistant";
  content: string;
  timestamp?: string;
}

/**
 * Full plan details returned when fetching a single plan.
 */
export interface Plan {
  draft_id: string;
  user_id: string;
  repository: string;
  name: string;
  task_title?: string;
  initial_prompt: string | null;
  plan_json: unknown[];
  context_config: PlanContextConfig;
  status: PlanStatus;
  created_at: string;
  updated_at: string;
  attachments: PlanAttachment[];
  generation_trace: Record<string, unknown>;
  chat_history: PlanChatMessage[];
  generated_context: string | null;
  /** What the plan has cost so far; null when the server could not read it, absent from older servers. */
  spend?: PlanSpend | null;
}

/** What one plan issue has cost so far, in USD. */
export interface PlanIssueSpend {
  issueNumber: number;
  repository: string;
  prNumber: number | null;
  totalUsd: number;
  implementationUsd: number;
  pullRequestUsd: number;
  /** Compute cost of the issue's runs (part of `totalUsd`). */
  computeUsd?: number;
  taskCount: number;
}

/** What a plan has cost so far, in USD (the same object MCP `get_plan` returns). */
export interface PlanSpend {
  draftId: string;
  totalUsd: number;
  /** `computeUsd` is the list price of the plan's runs' measured sandbox usage, not the provider's invoice (absent from older servers). */
  breakdown: { planningUsd: number; implementationUsd: number; pullRequestsUsd: number; computeUsd?: number };
  issues: PlanIssueSpend[];
  epicPullRequest: { prNumber: number | null; totalUsd: number; computeUsd?: number; taskCount: number };
  /** The total is a lower bound: a linked task is still running or has no recorded cost. */
  lowerBound: boolean;
  pendingTaskCount: number;
  taskCount: number;
}

/**
 * Response when listing plans.
 */
export interface ListPlansResponse {
  drafts: PlanSummary[];
  total: number;
  page: number;
  limit: number;
  hasMore: boolean;
}

/**
 * Options for listing plans.
 */
export interface ListPlansOptions {
  /**
   * Page number (1-indexed). Defaults to 1.
   */
  page?: number;

  /**
   * Number of items per page (max 100). Defaults to 10.
   */
  limit?: number;

  /**
   * Search term to filter by name or prompt.
   */
  search?: string;

  /**
   * Filter by status.
   */
  status?: PlanStatus | "all";

  /**
   * Comma-separated list of statuses to exclude.
   */
  excludeStatuses?: string;
}

/**
 * Options for creating a plan.
 */
export interface CreatePlanOptions {
  mode?: "generate" | "import";
  /**
   * Initial context configuration.
   */
  contextConfig?: PlanContextConfig;

  /**
   * Additional options for plan creation.
   */
  [key: string]: unknown;
}

/**
 * Fetches plans for a specific repository.
 *
 * @param project - The repository identifier (e.g., "owner/repo").
 * @param options - Optional filtering and pagination options.
 * @param client - Optional ApiClient instance. If not provided, one will be created.
 * @returns A promise resolving to the list of plans with pagination info.
 *
 * @example
 * ```typescript
 * const result = await listPlans("owner/repo");
 * console.log(`Found ${result.total} plans`);
 * for (const plan of result.drafts) {
 *   console.log(`- ${plan.name} (${plan.status})`);
 * }
 * ```
 */
export async function listPlans(
  project: string,
  options: ListPlansOptions = {},
  client?: ApiClient
): Promise<ListPlansResponse> {
  const apiClient = client ?? (await createApiClient());

  const params: Record<string, string | number | boolean | undefined> = {
    repository: project,
    page: options.page,
    limit: options.limit,
    search: options.search,
    status: options.status,
    excludeStatuses: options.excludeStatuses,
  };

  const response = await apiClient.get<ListPlansResponse>("/api/planner/drafts", {
    params,
  });

  return response.data;
}

/** Most plans the server returns per page. */
export const PLAN_LIST_MAX_LIMIT = 100;

/** Server default page size when no limit is given. */
export const PLAN_LIST_DEFAULT_LIMIT = 10;

/**
 * Lists `limit` plans starting at `offset` (0-based). The server pages by
 * page number, so an offset that is not a multiple of the limit reads the
 * two pages covering the window and slices it. The response keeps the
 * `ListPlansResponse` shape, plus the `offset` it starts at.
 */
export async function listPlansWindow(
  project: string,
  window: { limit?: number; offset?: number } = {},
  client?: ApiClient
): Promise<ListPlansResponse & { offset?: number }> {
  if (window.offset === undefined || window.offset === 0) {
    const result = await listPlans(project, { limit: window.limit }, client);
    return window.offset === undefined ? result : { ...result, offset: 0 };
  }
  const apiClient = client ?? (await createApiClient());
  const limit = window.limit ?? PLAN_LIST_DEFAULT_LIMIT;
  const offset = window.offset;
  const page = Math.floor(offset / limit) + 1;
  const skip = offset % limit;
  const first = await listPlans(project, { page, limit }, apiClient);
  let drafts = first.drafts.slice(skip);
  if (skip > 0 && first.hasMore) {
    const second = await listPlans(project, { page: page + 1, limit }, apiClient);
    drafts = drafts.concat(second.drafts);
  }
  drafts = drafts.slice(0, limit);
  return {
    drafts,
    total: first.total,
    page: first.page,
    limit,
    offset,
    hasMore: offset + drafts.length < first.total,
  };
}

/**
 * Submits a new plan generation request.
 *
 * @param project - The repository identifier (e.g., "owner/repo").
 * @param prompt - The initial prompt describing the plan.
 * @param options - Optional additional options for plan creation.
 * @param client - Optional ApiClient instance. If not provided, one will be created.
 * @param request - Optional cancellation signal and per-attempt timeout.
 * @returns A promise resolving to the created plan.
 *
 * @example
 * ```typescript
 * const plan = await createPlan("owner/repo", "Add user authentication feature");
 * console.log(`Created plan: ${plan.draft_id}`);
 * ```
 */
export async function createPlan(
  project: string,
  prompt: string,
  options: CreatePlanOptions = {},
  client?: ApiClient,
  request: PlanRequestOptions = {}
): Promise<Plan> {
  const apiClient = client ?? (await createApiClient());

  const body = {
    repository: project,
    prompt,
    ...options,
  };

  const response = await apiClient.post<Plan>("/api/planner/drafts", {
    body,
    ...request,
  });

  return response.data;
}

/** Attach a text document to the plan through the same endpoint as Planner Studio. */
export async function uploadPlanAttachment(planId: string, file: Blob, filename: string): Promise<void> {
  const apiClient = await createApiClient();
  const body = new FormData();
  body.append("file", file, filename);
  await apiClient.post(`/api/planner/drafts/${encodeId(planId, "Plan ID")}/attachments`, { body });
}

/**
 * Fetches details of a specific plan.
 *
 * @param planId - The unique identifier of the plan (draft_id).
 * @param client - Optional ApiClient instance. If not provided, one will be created.
 * @param request - Optional cancellation signal and per-attempt timeout.
 * @returns A promise resolving to the plan details.
 *
 * @example
 * ```typescript
 * const plan = await getPlan("abc123-uuid");
 * console.log(`Plan status: ${plan.status}`);
 * console.log(`Plan items: ${plan.plan_json.length}`);
 * ```
 */
export async function getPlan(
  planId: string,
  client?: ApiClient,
  request: PlanRequestOptions = {}
): Promise<Plan> {
  const apiClient = client ?? (await createApiClient());

  const response = await apiClient.get<Plan>(`/api/planner/drafts/${encodeId(planId, "Plan ID")}`, request);

  return response.data;
}

/**
 * Deletes a specific plan.
 *
 * @param planId - The unique identifier of the plan (draft_id).
 * @param client - Optional ApiClient instance. If not provided, one will be created.
 * @returns A promise that resolves when the plan is deleted.
 *
 * @example
 * ```typescript
 * await deletePlan("abc123-uuid");
 * console.log("Plan deleted successfully");
 * ```
 */
export async function deletePlan(
  planId: string,
  client?: ApiClient
): Promise<void> {
  const apiClient = client ?? (await createApiClient());

  await apiClient.delete(`/api/planner/drafts/${encodeId(planId, "Plan ID")}`);
}

/**
 * Response from abort plan operations.
 */
export interface AbortPlanResponse {
  success: boolean;
  message: string;
}

/**
 * Aborts an ongoing plan generation.
 *
 * @param planId - The unique identifier of the plan (draft_id).
 * @param client - Optional ApiClient instance. If not provided, one will be created.
 * @returns A promise resolving to the abort response.
 *
 * @example
 * ```typescript
 * const result = await abortPlan("abc123-uuid");
 * console.log(result.message); // "Generation aborted"
 * ```
 */
export async function abortPlan(
  planId: string,
  client?: ApiClient
): Promise<AbortPlanResponse> {
  requireNonBlankId(planId, "Plan ID");
  const apiClient = client ?? (await createApiClient());

  const response = await apiClient.post<AbortPlanResponse>("/api/planner/abort", {
    body: { draftId: planId },
  });

  return response.data;
}

/** The current API accepts publication asynchronously; older servers (and an
 * already-finalized no-op) can return explicit, synchronous results. */
export type FinalizePlanResponse =
  | { success: true; status: "executing"; message: string }
  | {
      success: boolean;
      status?: Exclude<PlanStatus, "executing">;
      message?: string;
      alreadyExecuted?: boolean;
      issuesCreated?: number;
      results?: Array<{ issueNumber: number; title: string }>;
    };

/**
 * Starts publishing GitHub issues from a plan. The current API returns as
 * soon as execution is accepted, not when issue creation has completed.
 *
 * @param draftId - The unique identifier of the plan draft.
 * @param client - Optional ApiClient instance. If not provided, one will be created.
 * @param request - Optional cancellation signal and per-attempt timeout.
 * @returns A promise resolving to the accepted or explicit synchronous response.
 */
export async function finalizePlan(
  draftId: string,
  client?: ApiClient,
  request: PlanRequestOptions = {}
): Promise<FinalizePlanResponse> {
  requireNonBlankId(draftId, "Plan ID");
  const apiClient = client ?? (await createApiClient());

  const response = await apiClient.post<FinalizePlanResponse>(
    "/api/planner/finalize",
    { body: { draftId }, ...request }
  );

  return response.data;
}

/**
 * Options for triggering plan generation.
 */
export interface GeneratePlanOptions {
  baseBranch?: string;
  granularity?: string;
  contextLevel?: string;
  compress?: boolean;
  generationModel?: string;
}

/**
 * Triggers plan generation for an existing draft.
 *
 * @param draftId - The unique identifier of the plan draft.
 * @param options - Optional generation configuration.
 * @param client - Optional ApiClient instance. If not provided, one will be created.
 * @param request - Optional cancellation signal and per-attempt timeout.
 * @returns A promise resolving to the generation response.
 */
export async function generatePlan(
  draftId: string,
  options: GeneratePlanOptions = {},
  client?: ApiClient,
  request: PlanRequestOptions = {}
): Promise<{ success: boolean; message?: string }> {
  requireNonBlankId(draftId, "Plan ID");
  const apiClient = client ?? (await createApiClient());

  const body: Record<string, unknown> = { draftId, ...options };

  const response = await apiClient.post<{ success: boolean; message?: string }>(
    "/api/planner/generate",
    { body, ...request }
  );

  return response.data;
}

/**
 * A plan issue record from the backend.
 */
export interface PlanIssue {
  id: number;
  draft_id: string;
  repository: string;
  issue_number: number;
  pr_number: number | null;
  status: string;
  agent_alias: string | null;
  model_name: string | null;
  task_id: string | null;
  created_at: string;
  updated_at: string;
}

/**
 * Lists issues associated with a plan.
 *
 * @param planId - The unique identifier of the plan (draft_id).
 * @param client - Optional ApiClient instance. If not provided, one will be created.
 * @param request - Optional cancellation signal and per-attempt timeout.
 * @returns A promise resolving to the list of plan issues.
 */
export async function listPlanIssues(
  planId: string,
  client?: ApiClient,
  request: PlanRequestOptions = {}
): Promise<PlanIssue[]> {
  const apiClient = client ?? (await createApiClient());

  const response = await apiClient.get<PlanIssue[]>(
    `/api/planner/drafts/${encodeId(planId, "Plan ID")}/issues`,
    request
  );

  return response.data;
}
