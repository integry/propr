/**
 * E2E test helpers — shared types, client construction, polling utilities.
 */

import { execSync } from "node:child_process";
import { ApiClient } from "../../packages/cli/src/api/client.js";
import { ApiError } from "../../packages/cli/src/api/errors.js";
import type { ApiResponse, RequestOptions } from "../../packages/cli/src/api/types.js";
import { abortableSleep, E2E_JOB_DEADLINE, PlanDeadlineError } from "./planGeneration.js";
import { ConfigManager } from "../../packages/cli/src/config/ConfigManager.js";
import { getTaskStatus, type TaskStatus } from "../../packages/cli/src/api/implement.js";
import { listLlmLogs } from "../../packages/cli/src/api/logs.js";
import {
  listPlanIssues,
  type PlanIssue,
} from "../../packages/cli/src/api/plans.js";
import {
  implementIssue,
  type ImplementIssueResponse,
} from "../../packages/cli/src/api/implement.js";
import { findUnclaimedModelTask } from "./taskMatching.js";
import { listRecentRepositoryTasks } from "./taskDiscovery.js";
import { parseModelTaskTimeoutMs, MODEL_TASK_DISCOVERY_POLLS, MODEL_TASK_POLL_INTERVAL_MS } from "./modelTaskTimeout.js";
import { isProviderUsageLimitFailure } from "./providerUsageLimit.js";
import { isProviderAuthenticationFailure } from "./providerAuthentication.js";

// ---------------------------------------------------------------------------
// Environment
// ---------------------------------------------------------------------------

export const API_URL = process.env.PROPR_E2E_API_URL;
export const REPO = process.env.PROPR_E2E_REPO;
export const SKIP_SLOW = process.env.PROPR_E2E_SKIP_SLOW === "1";
export const NO_CLEANUP = process.env.PROPR_E2E_NO_CLEANUP === "1";
export const MODEL_TASK_TIMEOUT_MS = parseModelTaskTimeoutMs(
  process.env.PROPR_E2E_MODEL_TASK_TIMEOUT_MS,
);

export function resolveToken(): string | undefined {
  if (process.env.PROPR_E2E_TOKEN) return process.env.PROPR_E2E_TOKEN;
  try {
    return execSync("gh auth token", { encoding: "utf-8" }).trim();
  } catch {
    return undefined;
  }
}

export const TOKEN = resolveToken();
export const MISSING_ENV = !API_URL || !TOKEN || !REPO;

// ---------------------------------------------------------------------------
// Client
// ---------------------------------------------------------------------------

export function createTestClient(): ApiClient {
  const configManager = new ConfigManager("/tmp/propr-e2e-config");
  return new ApiClient(configManager, { baseUrl: API_URL!, token: TOKEN! });
}

// Scoped clients keep implementation requests and polling under the same job
// deadline. Cleanup uses the original client and retains its independent budget.
const workSignals = new WeakMap<ApiClient, AbortSignal>();

export async function withE2EWork<T>(
  client: ApiClient,
  parentSignal: AbortSignal,
  work: (client: ApiClient, sleep: (ms: number) => Promise<void>) => Promise<T>,
  deadline = E2E_JOB_DEADLINE,
): Promise<T> {
  const operation = new AbortController();
  const signal = AbortSignal.any([parentSignal, operation.signal]);
  const checkpoint = () => {
    signal.throwIfAborted();
    if (deadline !== undefined && Date.now() >= deadline) {
      throw new PlanDeadlineError("E2E implementation reached its job deadline.");
    }
  };
  checkpoint();
  const timer = deadline === undefined ? undefined : setTimeout(
    () => operation.abort(new PlanDeadlineError("E2E implementation reached its job deadline.")),
    Math.min(Math.max(0, deadline - Date.now()), 2 ** 31 - 1),
  );
  timer?.unref();
  const scoped = Object.create(client) as ApiClient;
  scoped.request = async <R>(endpoint: string, options: RequestOptions = {}): Promise<ApiResponse<R>> => {
    checkpoint();
    const requestSignal = options.signal ? AbortSignal.any([signal, options.signal]) : signal;
    requestSignal.throwIfAborted();
    const response = await client.request<R>(endpoint, {
      ...options, signal: requestSignal,
      timeout: Math.max(1, Math.min(options.timeout ?? 30_000, deadline === undefined ? Infinity : deadline - Date.now())),
    });
    checkpoint();
    return response;
  };
  workSignals.set(scoped, signal);
  try {
    const result = await work(scoped, async ms => {
      checkpoint();
      await abortableSleep(ms, signal);
      checkpoint();
    });
    checkpoint();
    return result;
  } finally {
    clearTimeout(timer);
    // No detached continuation may keep using this scope's mutation authority.
    operation.abort();
  }
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface ModelTestResult {
  agent_alias: string;
  model_name: string;
  issueNumber: number;
  taskId: string | null;
  finalState: string | null;
  observedStates: Set<string>;
  hasHistory: boolean;
  historyCount: number;
  hasLogs: boolean;
  logCount: number;
  prNumber: number | null;
  prUrl: string | null;
  failureReason: string | null;
  durationMs: number | null;
  inputTokens: number;
  outputTokens: number;
  testMode: string;
}

export function newModelResult(
  pair: { agent_alias: string; model_name: string },
  issueNumber: number,
  testMode: string,
): ModelTestResult {
  return {
    agent_alias: pair.agent_alias,
    model_name: pair.model_name,
    issueNumber,
    taskId: null,
    finalState: null,
    observedStates: new Set(),
    hasHistory: false,
    historyCount: 0,
    hasLogs: false,
    logCount: 0,
    prNumber: null,
    prUrl: null,
    failureReason: null,
    durationMs: null,
    inputTokens: 0,
    outputTokens: 0,
    testMode,
  };
}

// ---------------------------------------------------------------------------
// Utilities
// ---------------------------------------------------------------------------

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return abortableSleep(ms, signal);
}

export interface AgentModelPair {
  agent_alias: string;
  model_name: string;
}

// ---------------------------------------------------------------------------
// Plan helpers
// ---------------------------------------------------------------------------

export {
  createAndGeneratePlan,
  createPlanWithRetries,
  isPlannerAuthenticationFailure,
} from "./planGeneration.js";

// ---------------------------------------------------------------------------
// Task tracking helpers
// ---------------------------------------------------------------------------

export interface SingleModelAttempt {
  draftId: string;
  result: ModelTestResult;
}

/** A refusal is a failing result; an uncertain reply also needs normal, bounded task discovery. */
export async function dispatchSingleModelAttempts(
  attempts: readonly SingleModelAttempt[],
  client: ApiClient,
  onAttempt?: (result: ModelTestResult) => void,
): Promise<{
  possiblyDispatched: ModelTestResult[];
  dispatchFailures: string[];
}> {
  const possiblyDispatched: ModelTestResult[] = [];
  const dispatchFailures: string[] = [];
  const signal = workSignals.get(client);
  for (const { draftId, result } of attempts) {
    signal?.throwIfAborted();
    onAttempt?.(result);
    let failure: string;
    let uncertain = false;
    try {
      const pair = { agent_alias: result.agent_alias, model_name: result.model_name };
      const reply = await implementIssue(draftId, result.issueNumber, { models: [pair] }, client);
      signal?.throwIfAborted();
      if (reply?.success === true) {
        possiblyDispatched.push(result);
        continue;
      }
      uncertain = reply?.success !== false;
      failure = uncertain ? "No conclusive planner acknowledgement" : "Planner refused to dispatch";
    } catch (error) {
      // The scoped client can report deadline expiry while a response is still unwinding.
      signal?.throwIfAborted();
      if (error instanceof PlanDeadlineError) throw error;
      const status = error instanceof ApiError ? error.status : 0;
      // These authenticated API rejections occur before a task is admitted. Treat all other
      // responses (including timeout, conflict, unavailable or non-API replies) as ambiguous.
      const refused = [400, 401, 403, 404, 422].includes(status);
      uncertain = !refused;
      failure = refused ? `Planner refused to dispatch (HTTP ${status})` : "Planner dispatch outcome was not confirmed";
    }
    if (uncertain) possiblyDispatched.push(result);
    // Do not copy raw replies, response bodies, or exception text into reports or Actions logs.
    result.failureReason = failure;
    dispatchFailures.push(`issue #${result.issueNumber}: ${failure}`);
  }
  return { possiblyDispatched, dispatchFailures };
}

export async function waitForTasks(
  results: ModelTestResult[],
  repo: string,
  client: ApiClient,
  timeoutPolls = MODEL_TASK_DISCOVERY_POLLS,
): Promise<void> {
  if (results.length === 0) return;

  const claimedTaskIds = new Set(results.map((result) => result.taskId).filter(Boolean) as string[]);
  for (let poll = 0; poll < timeoutPolls; poll++) {
    await sleep(MODEL_TASK_POLL_INTERVAL_MS, workSignals.get(client));
    const tasks = await listRecentRepositoryTasks(repo, client, (seen) => {
      const claimed = new Set(claimedTaskIds);
      return results.every((r) => {
        if (r.taskId) return true;
        const task = findUnclaimedModelTask(seen, r, claimed);
        if (task) claimed.add(task.id);
        return task !== undefined;
      });
    });

    let allFound = true;
    for (const r of results) {
      if (r.taskId) continue;
      const task = findUnclaimedModelTask(tasks, r, claimedTaskIds);
      if (task) {
        r.taskId = task.id;
        claimedTaskIds.add(task.id);
        console.log(`    Task for #${r.issueNumber} (${r.agent_alias}/${r.model_name}): ${task.id.substring(0, 50)}...`);
      } else {
        allFound = false;
      }
    }
    if (allFound) return;

    if (poll % 6 === 0) {
      const found = results.filter((r) => r.taskId).length;
      console.log(`    Tasks: ${found}/${results.length}`);
    }
  }

  const missing = results.filter((result) => !result.taskId);
  throw new Error(
    `Timed out waiting for ${missing.length}/${results.length} model task(s): ${missing
      .map((result) => `${result.agent_alias}/${result.model_name}`)
      .join(", ")}`,
  );
}

export async function pollTasksToCompletion(
  results: ModelTestResult[],
  client: ApiClient,
  timeoutMs = MODEL_TASK_TIMEOUT_MS,
): Promise<void> {
  const withTasks = results.filter((r) => r.taskId);
  if (withTasks.length === 0) return;

  const terminalStates = new Set(["completed", "failed", "cancelled"]);
  let pollCount = 0;
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    await sleep(MODEL_TASK_POLL_INTERVAL_MS, workSignals.get(client));
    pollCount++;

    for (const r of withTasks) {
      if (r.finalState && terminalStates.has(r.finalState)) continue;

      const status = await getTaskStatus(r.taskId!, client);
      const prevSize = r.observedStates.size;
      r.observedStates.add(status.currentState);
      if (r.observedStates.size > prevSize) {
        console.log(`    [${r.agent_alias}/${r.model_name}] #${r.issueNumber}: ${status.currentState}`);
      }
      if (terminalStates.has(status.currentState)) {
        r.finalState = status.currentState;
        r.hasHistory = status.history.length > 0;
        r.historyCount = status.history.length;
        r.prNumber = status.prNumber ?? null;
        r.prUrl = status.prUrl ?? null;
        r.failureReason = status.failureReason ?? null;

        if (status.history.length >= 2) {
          const first = new Date(status.history[0].timestamp).getTime();
          const last = new Date(status.history[status.history.length - 1].timestamp).getTime();
          r.durationMs = last - first;
        }

        if (status.isCompleted && status.prNumber) {
          console.log(`    [${r.agent_alias}/${r.model_name}] PR: #${status.prNumber}`);
        }
        if (status.isFailed) {
          console.log(`    [${r.agent_alias}/${r.model_name}] FAILED: ${status.failureReason}`);
        }
      }
    }

    if (pollCount % 5 === 0) {
      const done = withTasks.filter((r) => r.finalState && terminalStates.has(r.finalState)).length;
      console.log(`    Progress: ${done}/${withTasks.length} done`);
    }

    if (withTasks.every((r) => r.finalState && terminalStates.has(r.finalState))) return;
  }

  const unfinished = withTasks.filter((result) =>
    !result.finalState || !terminalStates.has(result.finalState));
  throw new Error(
    `Timed out waiting for ${unfinished.length}/${withTasks.length} model task(s): ${unfinished
      .map((result) => `${result.agent_alias}/${result.model_name}`)
      .join(", ")}`,
  );
}

function describeModelTask(result: ModelTestResult): string {
  const state = result.finalState ?? "unknown";
  const reason = result.failureReason?.replace(/\s+/g, " ").trim();
  return `${result.agent_alias}/${result.model_name}: ${state}${reason ? ` — ${reason.slice(0, 300)}` : ""}`;
}

/**
 * Requires every model task to complete. Tasks that failed only because the
 * provider account ran out of credits or explicitly rejected an invalidated
 * OAuth token are reported but tolerated, as long as at least one model
 * completed so the run still validated a live model.
 */
export function assertModelTasksSucceeded(results: ModelTestResult[]): void {
  const unsuccessful = results.filter((result) => result.finalState !== "completed");
  if (unsuccessful.length === 0) return;

  const usageLimited = unsuccessful.filter((result) =>
    isProviderUsageLimitFailure(result.finalState, result.failureReason));
  const authenticationFailed = unsuccessful.filter((result) =>
    isProviderAuthenticationFailure(result.finalState, result.failureReason));
  const unexpected = unsuccessful.filter((result) =>
    !usageLimited.includes(result) && !authenticationFailed.includes(result));

  if (unexpected.length === 0 && results.some((result) => result.finalState === "completed")) {
    if (usageLimited.length > 0) {
      console.log(
        `    WARNING: ${usageLimited.length}/${results.length} model task(s) hit provider usage limits: ${usageLimited.map(describeModelTask).join("; ")}`,
      );
    }
    if (authenticationFailed.length > 0) {
      console.log(
        `    WARNING: ${authenticationFailed.length}/${results.length} model task(s) hit provider authentication failures; reauthenticate the affected provider account: ${authenticationFailed.map(describeModelTask).join("; ")}`,
      );
    }
    return;
  }

  throw new Error(
    `${unsuccessful.length}/${results.length} model task(s) did not complete successfully: ${unsuccessful.map(describeModelTask).join("; ")}`,
  );
}

// ---------------------------------------------------------------------------
// Plan issue status helpers
// ---------------------------------------------------------------------------

/**
 * In-progress statuses for plan issues.
 * Issues in these states are actively being processed.
 */
export const IN_PROGRESS_STATUSES = new Set([
  "processing",
  "under_review",
  "in_refinement",
  "refinement_processing",
]);

/**
 * Terminal statuses for plan issues.
 * Once an issue reaches these states, it is considered complete.
 */
export const TERMINAL_STATUSES = new Set(["merged", "closed"]);

/**
 * Checks if any plan issue is currently in-progress.
 */
export function hasInProgressIssue(issues: PlanIssue[]): boolean {
  return issues.some((issue) => IN_PROGRESS_STATUSES.has(issue.status));
}

/**
 * Gets counts of issues by status category.
 */
export function getIssueStatusCounts(issues: PlanIssue[]): {
  pending: number;
  inProgress: number;
  terminal: number;
  total: number;
} {
  let pending = 0;
  let inProgress = 0;
  let terminal = 0;

  for (const issue of issues) {
    if (issue.status === "pending") {
      pending++;
    } else if (IN_PROGRESS_STATUSES.has(issue.status)) {
      inProgress++;
    } else if (TERMINAL_STATUSES.has(issue.status)) {
      terminal++;
    }
  }

  return { pending, inProgress, terminal, total: issues.length };
}

/**
 * Waits for plan issues to reach expected states.
 *
 * @param draftId - The plan draft ID
 * @param client - API client
 * @param condition - Function that returns true when the condition is met
 * @param timeoutMs - Maximum time to wait (default 300s)
 * @param pollIntervalMs - Interval between polls (default 5s)
 * @returns The final list of plan issues
 */
export async function waitForPlanIssueCondition(
  draftId: string,
  client: ApiClient,
  condition: (issues: PlanIssue[]) => boolean,
  timeoutMs = 300_000,
  pollIntervalMs = 5_000,
): Promise<PlanIssue[]> {
  const startTime = Date.now();

  while (Date.now() - startTime < timeoutMs) {
    const issues = await listPlanIssues(draftId, client);
    if (condition(issues)) {
      return issues;
    }
    await sleep(pollIntervalMs, workSignals.get(client));
  }

  // Return final state even if condition wasn't met
  return listPlanIssues(draftId, client);
}

/**
 * Triggers the first pending issue with Epic PR auto-merge enabled.
 *
 * @param draftId - The plan draft ID
 * @param client - API client
 * @returns Result of the single issue implementation request
 */
export async function triggerSequentialImplementation(
  draftId: string,
  client: ApiClient,
): Promise<ImplementIssueResponse> {
  const issues = await listPlanIssues(draftId, client);
  const firstPendingIssue = issues.find((issue) => issue.status === "pending");
  if (!firstPendingIssue) {
    throw new Error(`No pending issues found for draft ${draftId}`);
  }
  const result = await implementIssue(
    draftId,
    firstPendingIssue.issue_number,
    { useEpic: true, autoMerge: true },
    client,
  );
  return result;
}
