/**
 * Task Management Commands
 *
 * CLI commands for managing tasks using the ProPR backend.
 * Provides the `task` command group with inspection and management subcommands.
 */

import { Command } from "commander";
import { identifierArgument } from "../utils/identifierArguments.js";
import { formatTaskAssignmentFilter, parseTaskAssignmentFilter } from "@propr/shared";
import {
  ACTIVE_TASK_LIFECYCLE_STATES,
  TASK_LIFECYCLE_STATES,
  type TaskLifecycleState,
} from "@propr/shared";
import { createConfigManager } from "../config/index.js";
import { parsePositiveInteger, resolveProject, resolveOptionalProject, ProjectResolutionError, printOutput } from "../utils/index.js";
import { classifyApiError, presentApiError } from "../utils/apiErrorPresentation.js";
import {
  listTasks,
  stopTask,
  deleteTask,
  followupTask,
  importTasks,
  getRevertPreview,
  revertTask,
  TaskSummary,
  getTaskStatus,
  TaskStatus,
  type TaskPushFailure,
} from "../api/index.js";

/** The largest task page the server returns for one request. */
export const TASK_LIST_MAX_LIMIT = 200;

function parseTaskListLimit(value: string): number {
  const limit = parsePositiveInteger(value, "Limit");
  if (limit > TASK_LIST_MAX_LIMIT) throw new Error(`Limit must be at most ${TASK_LIST_MAX_LIMIT}.`);
  return limit;
}

const TASK_LIST_STATUSES = [
  "pending",
  "queued",
  "processing",
  "completed",
  "failed",
  "cancelled",
  "all",
] as const;
const TASK_LIST_STATUS_SET = new Set<string>(TASK_LIST_STATUSES);
const TASK_INSPECTION_STATE_SET = new Set<string>(TASK_LIFECYCLE_STATES);

/**
 * Formats a task status for display.
 */
function formatStatus(status: string): string {
  const statusMap: Record<string, string> = {
    pending: "Pending",
    queued: "Queued",
    processing: "Processing",
    claude_execution: "Executing",
    post_processing: "Post-processing",
    completed: "Completed",
    failed: "Failed",
    cancelled: "Cancelled",
  };
  return statusMap[status?.toLowerCase()] || status;
}

/**
 * Formats a date string for display.
 */
function formatDate(dateStr: string | null): string {
  if (!dateStr) return "-";
  const date = new Date(dateStr);
  return date.toLocaleString();
}

function parseTimestamp(value: string | null | undefined): number | null {
  if (!value) return null;
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) ? timestamp : null;
}

function formatDuration(durationMs: number | null): string {
  if (durationMs === null) return "-";
  let seconds = Math.max(0, Math.floor(durationMs / 1000));
  const days = Math.floor(seconds / 86_400);
  seconds %= 86_400;
  const hours = Math.floor(seconds / 3_600);
  seconds %= 3_600;
  const minutes = Math.floor(seconds / 60);
  seconds %= 60;
  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${minutes}m`;
  if (minutes > 0) return `${minutes}m ${seconds}s`;
  return `${seconds}s`;
}

/** History step durations: sub-second steps keep milliseconds, longer ones read as `5m 40s`. */
function formatHistoryDuration(durationMs: unknown): string {
  const value = typeof durationMs === "number" ? durationMs : Number(durationMs);
  if (!Number.isFinite(value)) return String(durationMs);
  if (value < 1000) return `${Math.max(0, Math.round(value))}ms`;
  return formatDuration(Math.round(value / 1000) * 1000);
}

function formatUpdatedAt(value: string | null): string {
  const timestamp = parseTimestamp(value);
  if (timestamp === null) return "-";
  const age = Math.max(0, Date.now() - timestamp);
  return `${formatDuration(age)} ago`;
}

function summaryUpdatedAt(task: TaskSummary): string {
  return task.updatedAt ?? task.completedAt ?? task.processedAt ?? task.createdAt;
}

function summaryElapsedMs(task: TaskSummary, now = Date.now()): number | null {
  const startedAt = parseTimestamp(task.processedAt ?? task.createdAt);
  if (startedAt === null) return null;
  const endedAt = parseTimestamp(task.completedAt) ?? now;
  return Math.max(0, endedAt - startedAt);
}

function taskAgent(status: TaskStatus): string | null {
  if (status.taskInfo?.agentAlias) return status.taskInfo.agentAlias;
  for (let index = status.history.length - 1; index >= 0; index--) {
    const metadata = status.history[index].metadata;
    const candidate = metadata?.agentAlias ?? metadata?.agent ?? metadata?.provider;
    if (typeof candidate === "string" && candidate.length > 0) return candidate;
  }
  return null;
}

function taskModel(status: TaskStatus): string | null {
  if (status.taskInfo?.modelName) return status.taskInfo.modelName;
  for (let index = status.history.length - 1; index >= 0; index--) {
    const model = status.history[index].metadata?.model;
    if (typeof model === "string" && model.length > 0) return model;
  }
  return null;
}

function taskTiming(status: TaskStatus, now = Date.now()): {
  elapsedMs: number | null;
  updatedAt: string | null;
} {
  const firstTimestamp = status.history[0]?.timestamp ?? null;
  const updatedAt = status.history.at(-1)?.timestamp ?? null;
  const startedAtMs = parseTimestamp(firstTimestamp);
  if (startedAtMs === null) return { elapsedMs: null, updatedAt };
  const isActive = (ACTIVE_TASK_LIFECYCLE_STATES as readonly string[]).includes(
    status.currentState.toLowerCase()
  );
  const endedAtMs = isActive ? now : (parseTimestamp(updatedAt) ?? now);
  return { elapsedMs: Math.max(0, endedAtMs - startedAtMs), updatedAt };
}

interface InspectedTaskSummary {
  id: string;
  repository: string;
  title: string | null;
  state: string;
  agent: string | null;
  model: string | null;
  elapsedMs: number | null;
  updatedAt: string;
}

class TaskInspectionNotFoundError extends Error {}

function toInspectedTaskSummary(task: TaskSummary, now = Date.now()): InspectedTaskSummary {
  return {
    id: task.id,
    repository: task.repository,
    title: task.title,
    state: task.status,
    agent: task.llmProvider,
    model: task.modelName,
    elapsedMs: summaryElapsedMs(task, now),
    updatedAt: summaryUpdatedAt(task),
  };
}

/** Prints the push rejection class, unblock URL and salvage recovery for `task get`. */
function printPushFailure(pushFailure: TaskPushFailure): void {
  console.log("");
  console.log("Push Rejection:");
  console.log("-".repeat(40));
  console.log(`Class:        ${pushFailure.diagnosis.classification}`);
  console.log(`Branch:       ${pushFailure.branchName}`);
  for (const url of pushFailure.diagnosis.unblockUrls) {
    console.log(`Unblock URL:  ${url}`);
  }
  if (pushFailure.rescueRef) console.log(`Rescue ref:   ${pushFailure.rescueRef}`);
  if (pushFailure.bundlePath) console.log(`Bundle:       ${pushFailure.bundlePath}`);
  if (pushFailure.worktreePath) console.log(`Worktree:     ${pushFailure.worktreePath}`);
  // Printed verbatim: stripping the Markdown backticks would also strip literal backticks
  // inside a quoted branch name or path and change the command.
  console.log(`Recovery:     ${pushFailure.recoveryInstruction}`);
}

function taskInspectionJson(status: TaskStatus, now = Date.now()): Record<string, unknown> {
  const timing = taskTiming(status, now);
  return {
    version: 1,
    kind: "task-detail",
    task: {
      id: status.taskId,
      repository: status.taskInfo
        ? `${status.taskInfo.repoOwner}/${status.taskInfo.repoName}`
        : null,
      title: status.taskInfo?.title ?? null,
      state: status.currentState,
      agent: taskAgent(status),
      model: taskModel(status),
      elapsedMs: timing.elapsedMs,
      updatedAt: timing.updatedAt,
      inProgress: status.isInProgress,
      completed: status.isCompleted,
      failed: status.isFailed,
      failureReason: status.failureReason ?? null,
      pushFailure: status.pushFailure ?? null,
      pr: status.prNumber
        ? { number: status.prNumber, url: status.prUrl ?? null }
        : null,
      details: status.taskInfo,
      history: status.history,
    },
  };
}

/**
 * Truncates a string to a maximum length.
 */
function truncate(str: string | null | undefined, maxLen: number): string {
  if (!str) return "";
  if (str.length <= maxLen) return str;
  return str.substring(0, maxLen - 3) + "...";
}

export function resolveFollowupBodyArgument(bodyArg: string[] | undefined): string | undefined {
  return bodyArg?.join(" ");
}

export type BodySource = "argument" | "file" | "stdin" | "none";

/**
 * Picks the single text source for a command that accepts a positional
 * argument, --file, and --stdin, and rejects conflicting combinations so no
 * input is silently discarded.
 */
export function selectBodySource(sources: {
  argument?: string;
  file?: string;
  stdin?: boolean;
}): BodySource {
  const provided: BodySource[] = [];
  if (sources.argument !== undefined && sources.argument.length > 0) provided.push("argument");
  if (sources.file) provided.push("file");
  if (sources.stdin) provided.push("stdin");
  if (provided.length > 1) {
    throw new Error(
      `Provide the text via only one of: argument, --file, or --stdin (got ${provided.join(" and ")}).`
    );
  }
  return provided[0] ?? "none";
}

/**
 * Resolves command text from a variadic positional argument, --file, or
 * --stdin. Stdin is read only when --stdin is given explicitly, so commands
 * never block on an inherited-but-silent stdin pipe (cron, CI).
 */
export async function resolveTextInput(
  positional: string[] | undefined,
  options: { file?: string; stdin?: boolean }
): Promise<string | undefined> {
  const argument = resolveFollowupBodyArgument(positional);
  const source = selectBodySource({ argument, file: options.file, stdin: options.stdin });
  switch (source) {
    case "file": {
      const { readFile } = await import("node:fs/promises");
      return (await readFile(options.file!, "utf8")).trim();
    }
    case "stdin":
      return readStdinBody();
    case "argument":
      return argument;
    default:
      return undefined;
  }
}

/**
 * Displays a table of tasks with clean formatting.
 */
function displayTasksTable(tasks: TaskSummary[]): void {
  const idWidth = Math.max(
    "ID".length,
    ...tasks.map((t) => t.id.length)
  );
  const repoWidth = Math.max(
    "Repository".length,
    ...tasks.map((t) => truncate(t.repository, 25).length)
  );
  const issueWidth = Math.max(
    "Issue".length,
    ...tasks.map((t) => String(t.issueNumber || "-").length)
  );
  const statusWidth = Math.max(
    "Status".length,
    ...tasks.map((t) => formatStatus(t.status).length)
  );
  const titleWidth = Math.max(
    "Title".length,
    ...tasks.map((t) => truncate(t.title, 30).length)
  );

  const header = [
    "ID".padEnd(idWidth),
    "Repository".padEnd(repoWidth),
    "Issue".padEnd(issueWidth),
    "Status".padEnd(statusWidth),
    "Title".padEnd(titleWidth),
  ].join("  ");

  console.log(header);
  console.log("-".repeat(header.length));

  for (const task of tasks) {
    const row = [
      task.id.padEnd(idWidth),
      truncate(task.repository, 25).padEnd(repoWidth),
      String(task.issueNumber || "-").padEnd(issueWidth),
      formatStatus(task.status).padEnd(statusWidth),
      truncate(task.title, 30).padEnd(titleWidth),
    ].join("  ");

    console.log(row);
  }
}

/** Displays the focused active-task view. */
function displayTaskInspectionTable(tasks: InspectedTaskSummary[]): void {
  const columns = [
    { heading: "ID", values: tasks.map((task) => task.id) },
    { heading: "Repository", values: tasks.map((task) => truncate(task.repository, 24)) },
    { heading: "Title", values: tasks.map((task) => truncate(task.title, 28)) },
    { heading: "State", values: tasks.map((task) => formatStatus(task.state)) },
    {
      heading: "Agent / Model",
      values: tasks.map((task) => truncate(
        [task.agent, task.model].filter(Boolean).join(" / ") || "-",
        28
      )),
    },
    { heading: "Elapsed", values: tasks.map((task) => formatDuration(task.elapsedMs)) },
    { heading: "Updated", values: tasks.map((task) => formatUpdatedAt(task.updatedAt)) },
  ];
  const widths = columns.map((column) => Math.max(
    column.heading.length,
    ...column.values.map((value) => value.length)
  ));
  const header = columns
    .map((column, index) => column.heading.padEnd(widths[index]))
    .join("  ");
  console.log(header);
  console.log("-".repeat(header.length));
  for (let row = 0; row < tasks.length; row++) {
    console.log(columns
      .map((column, index) => column.values[row].padEnd(widths[index]))
      .join("  "));
  }
}

/**
 * Displays detailed task information from TaskStatus.
 */
const BUDGET_SOURCE_LABELS = { override: "task override", workflow: ".propr/workflow.yml", instance_default: "instance default" } as const;

/** Spend beside the run's cap, e.g. "$1.20 of $5.00 cap (24%, .propr/workflow.yml)". */
export function formatTaskBudget(budget: NonNullable<TaskStatus["budget"]>): string {
  const spent = `$${budget.spentUsd.toFixed(2)}`;
  if (budget.capUsd === null) return `${spent} (no spend cap)`;
  const details = [`${budget.percent ?? 0}%`, ...(budget.source ? [BUDGET_SOURCE_LABELS[budget.source]] : [])].join(", ");
  return `${spent} of $${budget.capUsd.toFixed(2)} cap (${details})${budget.exceeded ? " - stopped at cap" : ""}`;
}

function displayTaskDetails(status: TaskStatus, showInspectionTiming = false): void {
  console.log("");
  console.log("=".repeat(60));
  console.log("Task Details");
  console.log("=".repeat(60));
  console.log("");

  console.log(`ID:           ${status.taskId}`);
  console.log(`Status:       ${formatStatus(status.currentState)}`);

  if (status.taskInfo) {
    const info = status.taskInfo;
    console.log(`Repository:   ${info.repoOwner}/${info.repoName}`);
    console.log(`Type:         ${info.type}`);
    console.log(`Number:       #${info.number}`);

    if (info.title) {
      console.log(`Title:        ${info.title}`);
    }
    if (info.subtitle) {
      console.log(`Subtitle:     ${info.subtitle}`);
    }
    if (info.modelName) {
      console.log(`Model:        ${info.modelName}`);
    }
    if (info.agentAlias) {
      console.log(`Agent:        ${info.agentAlias}`);
    }
    if (info.correlationId) {
      console.log(`Correlation:  ${info.correlationId}`);
    }
    if (info.issueNumber && info.issueNumber !== info.number) {
      console.log(`Linked Issue: #${info.issueNumber}`);
    }
  }

  if (status.attemptNumber > 1 || status.replacesTaskId || status.replacedByTaskId) {
    console.log(`Attempt:      ${status.attemptNumber}`);
    if (status.replacesTaskId) console.log(`Replaces:     ${status.replacesTaskId}`);
    if (status.replacedByTaskId) console.log(`Replaced by:  ${status.replacedByTaskId}`);
  }
  if (status.budget) {
    console.log(`Spend:        ${formatTaskBudget(status.budget)}`);
  }

  if (status.prNumber) {
    console.log(`PR Number:    #${status.prNumber}`);
  }
  if (status.prUrl) {
    console.log(`PR URL:       ${status.prUrl}`);
  }

  if (showInspectionTiming) {
    const timing = taskTiming(status);
    if (!status.taskInfo?.agentAlias && taskAgent(status)) {
      console.log(`Agent:        ${taskAgent(status)}`);
    }
    if (!status.taskInfo?.modelName && taskModel(status)) {
      console.log(`Model:        ${taskModel(status)}`);
    }
    console.log(`Elapsed:      ${formatDuration(timing.elapsedMs)}`);
    console.log(`Updated:      ${timing.updatedAt ? formatDate(timing.updatedAt) : "-"}`);
  }

  if (status.isFailed && status.failureReason) {
    console.log("");
    console.log("Failure Reason:");
    console.log("-".repeat(40));
    console.log(status.failureReason);
  }

  if (status.isFailed && status.pushFailure) {
    printPushFailure(status.pushFailure);
  }

  if (status.history && status.history.length > 0) {
    console.log("");
    console.log("History:");
    console.log("-".repeat(40));

    for (const entry of status.history) {
      const timestamp = new Date(entry.timestamp).toLocaleString();
      let line = `[${timestamp}] ${formatStatus(entry.state)}`;

      if (entry.message) {
        line += ` - ${entry.message}`;
      }
      if (entry.reason) {
        line += ` (${entry.reason})`;
      }

      console.log(line);

      if (entry.metadata) {
        if (entry.metadata.model) {
          console.log(`  Model: ${entry.metadata.model}`);
        }
        if (entry.metadata.duration !== undefined) {
          console.log(`  Duration: ${formatHistoryDuration(entry.metadata.duration)}`);
        }
        if (entry.metadata.tokenUsage) {
          const usage = entry.metadata.tokenUsage;
          const parts: string[] = [];
          if (usage.input_tokens) parts.push(`input: ${usage.input_tokens}`);
          if (usage.output_tokens) parts.push(`output: ${usage.output_tokens}`);
          if (parts.length > 0) {
            console.log(`  Tokens: ${parts.join(", ")}`);
          }
        }
      }
    }
  }

  console.log("");
  console.log("=".repeat(60));
}

function displayRevertPreview(preview: Awaited<ReturnType<typeof getRevertPreview>>): void {
  console.log("");
  console.log("Revert preview");
  console.log("=".repeat(50));
  console.log(`Branch:       ${preview.branch}`);
  console.log(`Base branch:  ${preview.baseBranch}`);
  console.log(`Target:       ${preview.targetCommit.shortSha ?? preview.targetCommit.sha}`);
  console.log(`New head:     ${preview.newHead ? (preview.newHead.shortSha ?? preview.newHead.sha) : "(base branch)"}`);
  console.log(`Revert base:  ${preview.willRevertToBase ? "yes" : "no"}`);
  console.log("");
  console.log(`Commits to remove (${preview.commitsToRemove.length}):`);
  for (const commit of preview.commitsToRemove) {
    const shortSha = commit.shortSha ?? commit.sha.substring(0, 7);
    console.log(`  - ${shortSha}${commit.message ? ` ${commit.message}` : ""}`);
  }
  console.log("");
  console.log(`Commits remaining (${preview.remainingCommits.length}):`);
  if (preview.remainingCommits.length === 0) {
    console.log("  (none)");
  } else {
    for (const commit of preview.remainingCommits) {
      const shortSha = commit.shortSha ?? commit.sha.substring(0, 7);
      console.log(`  - ${shortSha}${commit.message ? ` ${commit.message}` : ""}`);
    }
  }
}

async function readStdinBody(): Promise<string | undefined> {
  if (process.stdin.isTTY) {
    throw new Error(
      "--stdin was given but stdin is a terminal. Pipe the text in, or use an argument or --file."
    );
  }
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
  }
  const input = Buffer.concat(chunks).toString("utf8").trim();
  return input || undefined;
}

/**
 * Prompts the user for confirmation.
 */
async function confirm(message: string): Promise<boolean> {
  const readline = await import("readline");
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
  });

  return new Promise((resolve) => {
    rl.question(`${message} (y/N): `, (answer) => {
      rl.close();
      resolve(answer.toLowerCase() === "y" || answer.toLowerCase() === "yes");
    });
  });
}

/**
 * Creates the `task` command group.
 */
export function createTaskCommand(): Command {
  const task = new Command("task")
    .description("Manage implementation tasks")
    .addHelpText("after", `
Examples:
  $ propr task list                              # List all tasks
  $ propr task list -s processing                # Filter by status
  $ propr task inspect                           # Inspect active tasks
  $ propr task inspect abc123                    # Inspect one task and its run history
  $ propr task get abc123                        # View task details
  $ propr task stop abc123                       # Stop a running task
  $ propr task delete abc123                     # Delete a task
  $ propr task revert myorg/myrepo 123 abc 456   # Revert a commit
`);

  // task list
  task
    .command("list")
    .description("List tasks with optional filtering by project, status, or search term")
    .option("-p, --project <project>", "Filter by project (owner/repo)")
    .option(
      "-s, --status <status>",
      "Filter by status (pending, queued, processing, completed, failed, cancelled, or all)",
      "all"
    )
    .option("-l, --limit <limit>", `Maximum number of tasks to show (1-${TASK_LIST_MAX_LIMIT})`, "50")
    .option("--search <term>", "Search tasks by term")
    .option("--assignee <assignee>", "Filter by assignee: all, me, unassigned, or comma-separated GitHub logins")
    .option("-j, --json", "Output as JSON for programmatic use")
    .addHelpText("after", `
Status Values:
  pending      Task waiting to be queued
  queued       Task in queue waiting for worker
  processing   Task being executed
  completed    Task finished successfully
  failed       Task failed with error
  cancelled    Task was cancelled
  all          Show all tasks (default)

Examples:
  $ propr task list                           # List all tasks
  $ propr task list -p myorg/myrepo           # Filter by project
  $ propr task list -s processing             # Filter by status
  $ propr task list --search "auth" -l 100    # Search with limit
  $ propr task list --assignee me             # Tasks assigned to you
  $ propr task list --json                    # JSON output
`)
    .action(
      async (options: {
        project?: string;
        status: string;
        limit: string;
        search?: string;
        assignee?: string;
        json?: boolean;
      }) => {
        try {
          const listOptions: {
            status?: string;
            repository?: string;
            limit?: number;
            search?: string;
            assignee?: string;
          } = {};

          const status = options.status.toLowerCase();
          if (!TASK_LIST_STATUS_SET.has(status)) {
            throw new Error(
              `Invalid status "${options.status}". Expected one of: ${TASK_LIST_STATUSES.join(", ")}.`
            );
          }
          if (status !== "all") {
            listOptions.status = status;
          }

          const project = resolveOptionalProject(options);
          if (project !== undefined) {
            listOptions.repository = project;
          }

          listOptions.limit = parseTaskListLimit(options.limit);

          if (options.search) {
            listOptions.search = options.search;
          }

          if (options.assignee !== undefined) {
            const parsed = parseTaskAssignmentFilter(options.assignee);
            if (!parsed.ok) {
              throw new Error(`Invalid --assignee: ${parsed.error}`);
            }
            listOptions.assignee = formatTaskAssignmentFilter(parsed.filter);
          }

          const result = await listTasks(listOptions);

          if (printOutput(result, options.json ?? false)) {
            return;
          }

          console.log("Fetching tasks...");

          if (result.tasks.length === 0) {
            console.log("");
            console.log("No tasks found.");
            if (project !== undefined) {
              console.log(`Project filter: ${project}`);
            }
            if (status !== "all") {
              console.log(`Status filter: ${status}`);
            }
            if (listOptions.assignee !== undefined) {
              console.log(`Assignee filter: ${listOptions.assignee}`);
            }
            return;
          }

          console.log("");
          displayTasksTable(result.tasks);

          console.log("");
          console.log(`Showing ${result.tasks.length} of ${result.total} task(s)`);

          if (result.tasks.length < result.total) {
            console.log(
              `Use --limit to show more (currently showing ${result.limit})`
            );
          }
        } catch (error) {
          if (error instanceof ProjectResolutionError) {
            console.error(`Error: ${error.message}`);
          } else {
            presentApiError(error, {
              forbiddenMessage: "Error: Access denied. You do not have permission to view tasks.",
              fallbackMessage: (message) => `Error listing tasks: ${message}`,
            });
          }
          process.exit(1);
        }
      }
    );

  // task inspect
  task
    .command("inspect")
    .addArgument(identifierArgument("[task-id]"))
    .description("Inspect active tasks, or the full details and run history for one task")
    .option("-s, --state <state>", "Fetch one authoritative lifecycle state instead of all active states")
    .option("--status <state>", "Alias for --state")
    .option("-p, --project <project>", "Filter active tasks by project (owner/repo)")
    .option("-l, --limit <limit>", `Maximum number of tasks to show (1-${TASK_LIST_MAX_LIMIT})`, "50")
    .option("-j, --json", "Output the documented version 1 inspection JSON shape")
    .addHelpText("after", `
Without a task ID, this command fetches each active state from the server:
  pending, queued, processing, claude_execution, post_processing

Use --state to request one exact server lifecycle state. State, project, and
limit filters apply only when no task ID is supplied.

JSON shapes:
  List:   { "version": 1, "kind": "task-list", "states": [...], "tasks": [...], "total": number }
  Detail: { "version": 1, "kind": "task-detail", "task": { ..., "details": object, "history": [...] } }

Examples:
  $ propr task inspect
  $ propr task inspect --state queued
  $ propr task inspect --state claude_execution -p myorg/myrepo
  $ propr task inspect abc123-task-id
  $ propr task inspect abc123-task-id --json
`)
    .action(async (
      taskId: string | undefined,
      options: {
        state?: string;
        status?: string;
        project?: string;
        limit: string;
        json?: boolean;
      }
    ) => {
      try {
        if (options.state && options.status) {
          throw new Error("Use only one of --state or --status.");
        }

        if (taskId) {
          if (options.state || options.status || options.project) {
            throw new Error("--state, --status, and --project cannot be used with a task ID.");
          }
          const status = await getTaskStatus(taskId);
          if (status.history.length === 0 && status.taskInfo === null) {
            throw new TaskInspectionNotFoundError(taskId);
          }
          if (options.json) {
            console.log(JSON.stringify(taskInspectionJson(status), null, 2));
            return;
          }
          displayTaskDetails(status, true);
          return;
        }

        const requestedState = options.state ?? options.status;
        let states: readonly TaskLifecycleState[] = ACTIVE_TASK_LIFECYCLE_STATES;
        if (requestedState) {
          const normalizedState = requestedState.toLowerCase();
          if (!TASK_INSPECTION_STATE_SET.has(normalizedState)) {
            throw new Error(
              `Invalid state "${requestedState}". Expected one of: ${TASK_LIFECYCLE_STATES.join(", ")}.`
            );
          }
          states = [normalizedState as TaskLifecycleState];
        }

        const project = resolveOptionalProject(options);
        const limit = parseTaskListLimit(options.limit);
        const results = await Promise.all(states.map((state) => listTasks({
          status: state,
          repository: project,
          limit,
        })));
        const now = Date.now();
        const allTasks = results
          .flatMap((result) => result.tasks)
          .sort((left, right) => {
            const timeDifference = (parseTimestamp(summaryUpdatedAt(right)) ?? 0)
              - (parseTimestamp(summaryUpdatedAt(left)) ?? 0);
            return timeDifference || left.id.localeCompare(right.id);
          });
        const inspectedTasks = allTasks.slice(0, limit).map((item) =>
          toInspectedTaskSummary(item, now)
        );
        const total = results.reduce((sum, result) => sum + result.total, 0);

        if (options.json) {
          console.log(JSON.stringify({
            version: 1,
            kind: "task-list",
            states: [...states],
            tasks: inspectedTasks,
            total,
          }, null, 2));
          return;
        }

        if (inspectedTasks.length === 0) {
          console.log("No tasks found in the selected lifecycle state(s).");
          console.log(`States: ${states.join(", ")}`);
          if (project) console.log(`Project filter: ${project}`);
          return;
        }

        displayTaskInspectionTable(inspectedTasks);
        console.log("");
        console.log(`Showing ${inspectedTasks.length} of ${total} task(s) in: ${states.join(", ")}`);
        if (inspectedTasks.length < total) {
          console.log(`Use --limit to show more (currently showing ${limit})`);
        }
      } catch (error) {
        if (error instanceof ProjectResolutionError) {
          console.error(`Error: ${error.message}`);
        } else if (taskId) {
          const classification = classifyApiError(error);
          if (error instanceof TaskInspectionNotFoundError || classification.status === 404) {
            console.error(`Error: Task not found: ${taskId}`);
          } else {
            presentApiError(error, {
              forbiddenMessage: "Error: Access denied. You do not have permission to view this task.",
              fallbackMessage: (message) => `Error inspecting task: ${message}`,
            });
          }
        } else {
          presentApiError(error, {
            forbiddenMessage: "Error: Access denied. You do not have permission to view tasks.",
            fallbackMessage: (message) => `Error inspecting tasks: ${message}`,
          });
        }
        process.exit(1);
      }
    });

  // task get
  task
    .command("get")
    .addArgument(identifierArgument("<task-id>"))
    .description("Get detailed information about a specific task including history and metadata")
    .option("-j, --json", "Output as JSON for programmatic use")
    .addHelpText("after", `
Argument:
  task-id    The unique identifier of the task

Examples:
  $ propr task get abc123-task-id
  $ propr task get abc123-task-id --json
`)
    .action(async (taskId: string, options: { json?: boolean }) => {
      try {
        const status = await getTaskStatus(taskId);
        // The status endpoint answers an unknown ID with an empty pending
        // record; no history and no task info means there is no such task.
        if ((status.history?.length ?? 0) === 0 && !status.taskInfo) {
          throw new TaskInspectionNotFoundError(taskId);
        }

        if (printOutput(status, options.json ?? false)) {
          return;
        }

        displayTaskDetails(status);
      } catch (error) {
        const classification = classifyApiError(error);
        const errorMessage = classification.message;
        if (
          classification.kind === "unauthorized" ||
          classification.kind === "forbidden"
        ) {
          presentApiError(error, {
            forbiddenMessage: "Error: Access denied. You do not have permission to view this task.",
            fallbackMessage: `Error fetching task: ${errorMessage}`,
          });
        } else if (
          error instanceof TaskInspectionNotFoundError ||
          classification.status === 404 ||
          (classification.status === undefined &&
            (errorMessage.includes("404") || errorMessage.includes("not found")))
        ) {
          console.error(`Error: Task not found: ${taskId}`);
        } else {
          presentApiError(error, {
            forbiddenMessage: "Error: Access denied. You do not have permission to view this task.",
            fallbackMessage: `Error fetching task: ${errorMessage}`,
          });
        }
        process.exit(1);
      }
    });

  // task stop
  task
    .command("stop")
    .addArgument(identifierArgument("<task-id>"))
    .description("Stop a running task (only works for active tasks)")
    .addHelpText("after", `
Argument:
  task-id    The unique identifier of the task to stop

Note:
  This command only works for tasks in active states (pending, queued, processing).
  Tasks in terminal states (completed, failed, cancelled) cannot be stopped.

Example:
  $ propr task stop abc123-task-id
`)
    .action(async (taskId: string) => {
      try {
        let currentStatus: string | undefined;
        try {
          const status = await getTaskStatus(taskId);
          currentStatus = status.currentState;

          const terminalStates = ["completed", "failed", "cancelled"];
          if (terminalStates.includes(currentStatus.toLowerCase())) {
            console.log(`Task is already in "${formatStatus(currentStatus)}" state.`);
            console.log("No action needed.");
            return;
          }

          console.log(`Current status: ${formatStatus(currentStatus)}`);
        } catch {
          // If we can't fetch the status, continue with stop attempt
        }

        console.log(`Stopping task ${taskId}...`);

        const result = await stopTask(taskId);

        if (result.success) {
          console.log(result.message || "Task stopped successfully.");
        } else {
          console.error(`Failed to stop task: ${result.message}`);
          process.exit(1);
        }
      } catch (error) {
        const classification = classifyApiError(error);
        const errorMessage = classification.message;
        if (
          classification.kind === "unauthorized" ||
          classification.kind === "forbidden"
        ) {
          presentApiError(error, {
            forbiddenMessage: "Error: Access denied. You do not have permission to stop this task.",
            fallbackMessage: `Error stopping task: ${errorMessage}`,
          });
        } else if (
          classification.status === 404 ||
          (classification.status === undefined &&
            (errorMessage.includes("404") || errorMessage.includes("not found")))
        ) {
          console.error(`Error: Task not found: ${taskId}`);
        } else if (
          classification.status === 400 ||
          (classification.status === undefined && errorMessage.includes("400"))
        ) {
          console.error(
            "Error: Task cannot be stopped in its current state."
          );
        } else {
          presentApiError(error, {
            forbiddenMessage: "Error: Access denied. You do not have permission to stop this task.",
            fallbackMessage: `Error stopping task: ${errorMessage}`,
          });
        }
        process.exit(1);
      }
    });

  // task delete
  task
    .command("delete")
    .addArgument(identifierArgument("<task-id>"))
    .description("Delete a task from the system permanently")
    .option("-f, --force", "Skip the confirmation prompt and allow deleting active tasks")
    .addHelpText("after", `
Argument:
  task-id    The unique identifier of the task to delete

Note:
  Without --force, the CLI asks for confirmation before deleting.
  Active tasks require --force flag to delete.
  Consider using 'propr task stop' first for running tasks.

Examples:
  $ propr task delete abc123-task-id           # Prompts for confirmation
  $ propr task delete abc123-task-id --force   # No prompt; also deletes an active task
`)
    .action(async (taskId: string, options: { force?: boolean }) => {
      try {
        let taskInfo: string = taskId;
        let currentStatus: string | undefined;
        try {
          const status = await getTaskStatus(taskId);
          currentStatus = status.currentState;

          if (status.taskInfo) {
            const info = status.taskInfo;
            taskInfo = `${info.repoOwner}/${info.repoName}#${info.number}`;
            if (info.title) {
              taskInfo += ` - ${info.title}`;
            }
          }

          console.log(`Task: ${taskInfo}`);
          console.log(`Status: ${formatStatus(currentStatus)}`);
          console.log("");

          const activeStates = [
            "pending",
            "queued",
            "processing",
            "claude_execution",
            "post_processing",
          ];
          if (activeStates.includes(currentStatus.toLowerCase())) {
            if (!options.force) {
              console.log(
                "Warning: This task is currently active. Use --force to delete anyway."
              );
              console.log(
                "Alternatively, stop the task first with 'propr task stop'."
              );
              console.log("");
            }
          }
        } catch {
          console.log(`Task ID: ${taskId}`);
          console.log("");
        }

        if (!options.force) {
          const confirmed = await confirm(
            "Are you sure you want to delete this task?"
          );
          if (!confirmed) {
            console.log("Deletion cancelled.");
            return;
          }
        }

        console.log(`Deleting task ${taskId}...`);
        await deleteTask(taskId, options.force || false);
        console.log("Task deleted successfully.");
      } catch (error) {
        const classification = classifyApiError(error);
        const errorMessage = classification.message;
        if (
          classification.kind === "unauthorized" ||
          classification.kind === "forbidden"
        ) {
          presentApiError(error, {
            forbiddenMessage: "Error: Access denied. You do not have permission to delete this task.",
            fallbackMessage: `Error deleting task: ${errorMessage}`,
          });
        } else if (
          classification.status === 404 ||
          (classification.status === undefined &&
            (errorMessage.includes("404") || errorMessage.includes("not found")))
        ) {
          console.error(`Error: Task not found: ${taskId}`);
        } else if (
          classification.status === 400 ||
          (classification.status === undefined && errorMessage.includes("400"))
        ) {
          console.error(
            "Error: Cannot delete task in active state. Stop the task first or use --force."
          );
        } else {
          presentApiError(error, {
            forbiddenMessage: "Error: Access denied. You do not have permission to delete this task.",
            fallbackMessage: `Error deleting task: ${errorMessage}`,
          });
        }
        process.exit(1);
      }
    });

  // task followup
  task
    .command("followup")
    .addArgument(identifierArgument("<task-id>"))
    .argument("[body...]")
    .description("Post and queue a follow-up instruction for a task")
    .option("-f, --file <path>", "Read follow-up body from a file")
    .option("--stdin", "Read follow-up body from standard input")
    .addHelpText("after", `
The body must come from exactly one source: the argument, --file, or --stdin.

Examples:
  $ propr task followup abc123 Please also add tests
  $ propr task followup abc123 --file followup.md
  $ echo "Address the review comments" | propr task followup abc123 --stdin
`)
    .action(async (taskId: string, bodyArg: string[] | undefined, options: { file?: string; stdin?: boolean }) => {
      try {
        const body = await resolveTextInput(bodyArg, options);
        if (!body || body.trim().length === 0) {
          console.error("Error: Follow-up body is required via an argument, --file, or --stdin.");
          process.exit(1);
        }

        const result = await followupTask(taskId, body.trim());
        console.log(result.message);
        console.log(`Comment ID: ${result.commentId}`);
        console.log(`Job ID: ${result.jobId}`);
      } catch (error) {
        presentApiError(error, {
          forbiddenMessage: "Error: Access denied. You do not have permission to post a follow-up.",
          fallbackMessage: (message) => `Error posting follow-up: ${message}`,
        });
        process.exit(1);
      }
    });

  // task import
  task
    .command("import [description...]")
    .description("Reconcile or recover tasks from GitHub for a repository")
    .option("-p, --project <project>", "Target project (owner/repo)")
    .option("-f, --file <path>", "Read import description from a file")
    .option("--stdin", "Read import description from standard input")
    .addHelpText("after", `
The description must come from at most one source: the argument, --file, or
--stdin. When omitted, a default reconcile description is used.

Examples:
  $ propr task import -p myorg/myrepo Recover missing GitHub tasks
  $ propr task import --file import.md
  $ echo "Recover missing GitHub tasks" | propr task import --stdin
`)
    .action(async (descriptionArg: string[] | undefined, options: { project?: string; file?: string; stdin?: boolean }) => {
      try {
        const configManager = await createConfigManager();
        const project = resolveProject(options, configManager);
        const taskDescription =
          (await resolveTextInput(descriptionArg, options)) ?? "Reconcile and recover tasks from GitHub";
        const result = await importTasks(project, taskDescription);
        console.log(`Task import queued for ${project}.`);
        console.log(`Job ID: ${result.jobId}`);
      } catch (error) {
        if (error instanceof ProjectResolutionError) {
          console.error(`Error: ${error.message}`);
        } else {
          presentApiError(error, {
            forbiddenMessage: "Error: Access denied. You do not have permission to import tasks.",
            fallbackMessage: (message) => `Error importing tasks: ${message}`,
          });
        }
        process.exit(1);
      }
    });

  // task revert
  task
    .command("revert <repo> <pr> <commit>")
    .addArgument(identifierArgument("[commentId]"))
    .description("Revert changes from a specific commit in a pull request")
    .option("-o, --owner <owner>", "Repository owner (required if repo is not in owner/repo format)")
    .option("--dry-run", "Preview the branch reset without queueing a revert task")
    .option("-j, --json", "Output as JSON for programmatic use")
    .addHelpText("after", `
Arguments:
  repo         Repository name (owner/repo format) or just repo name with -o flag
  pr           Pull request number
  commit       Commit hash to revert
  commentId    ID of the comment that triggered the revert (not required and ignored with --dry-run)

Examples:
  $ propr task revert myorg/myrepo 123 abc123def 456789
  $ propr task revert myorg/myrepo 123 abc123def --dry-run
  $ propr task revert myrepo 123 abc123def 456789 -o myorg
`)
    .action(
      async (
        repo: string,
        pr: string,
        commit: string,
        commentId: string | undefined,
        options: { owner?: string; dryRun?: boolean; json?: boolean }
      ) => {
        try {
          let owner = options.owner;
          let repoName = repo;

          if (repo.includes("/")) {
            const parts = repo.split("/");
            if (parts.length === 2) {
              owner = owner || parts[0];
              repoName = parts[1];
            }
          }

          if (!owner) {
            const configManager = await createConfigManager();
            const defaultProject = configManager.getDefaultProject();
            if (defaultProject && defaultProject.includes("/")) {
              owner = defaultProject.split("/")[0];
            }
          }

          if (!owner) {
            console.error(
              "Error: Owner must be provided via --owner flag, in repo argument as owner/repo, or in propr config"
            );
            process.exit(1);
          }

          const prNumber = parseInt(pr, 10);
          const commentIdNum = commentId ? parseInt(commentId, 10) : NaN;

          if (isNaN(prNumber) || prNumber <= 0) {
            console.error("Error: PR number must be a positive integer");
            process.exit(1);
          }

          if (!options.dryRun && (isNaN(commentIdNum) || commentIdNum <= 0)) {
            console.error("Error: Comment ID must be a positive integer");
            process.exit(1);
          }

          if (!commit || commit.trim().length === 0) {
            console.error("Error: Commit hash is required");
            process.exit(1);
          }

          if (options.dryRun) {
            if (commentId !== undefined) {
              console.warn("Note: commentId is ignored with --dry-run; no revert task is queued.");
            }
            const preview = await getRevertPreview(owner, repoName, prNumber, commit);
            if (printOutput(preview, options.json ?? false)) {
              return;
            }
            displayRevertPreview(preview);
            return;
          }

          const result = await revertTask(owner, repoName, prNumber, commit, commentIdNum);

          if (printOutput(result, options.json ?? false)) {
            if (!result.success) {
              process.exit(1);
            }
            return;
          }

          if (result.success) {
            console.log("");
            console.log("Revert task queued successfully!");
            console.log(`Job ID: ${result.jobId}`);
            console.log(`Correlation ID: ${result.correlationId}`);
            console.log(`Message: ${result.message}`);
            console.log("");
            console.log("You can check the status of this task with:");
            console.log(`  propr task list -p ${owner}/${repoName}`);
          } else {
            console.error(`Failed to queue revert task: ${result.message}`);
            process.exit(1);
          }
        } catch (error) {
          const classification = classifyApiError(error);
          const errorMessage = classification.message;
          if (
            classification.kind === "unauthorized" ||
            classification.kind === "forbidden"
          ) {
            presentApiError(error, {
              forbiddenMessage: "Error: Access denied. You do not have permission to revert this PR.",
              fallbackMessage: `Error reverting task: ${errorMessage}`,
            });
          } else if (
            classification.status === 404 ||
            (classification.status === undefined &&
              (errorMessage.includes("404") || errorMessage.includes("not found")))
          ) {
            console.error("Error: Repository, PR, or commit not found.");
          } else if (
            classification.status === 400 ||
            (classification.status === undefined && errorMessage.includes("400"))
          ) {
            console.error("Error: Invalid parameters provided.");
          } else {
            presentApiError(error, {
              forbiddenMessage: "Error: Access denied. You do not have permission to revert this PR.",
              fallbackMessage: `Error reverting task: ${errorMessage}`,
            });
          }
          process.exit(1);
        }
      }
    );

  return task;
}
