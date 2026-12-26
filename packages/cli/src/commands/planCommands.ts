/**
 * Plan Management Commands
 *
 * CLI commands for managing plans using the ProPR backend.
 * Provides the `plan` command group with `list`, `create`, `get`, `delete`, and `abort` subcommands.
 */

import { Command } from "commander";
import { identifierArgument } from "../utils/identifierArguments.js";
import { openAsBlob } from "node:fs";
import { basename, extname } from "node:path";
import {
  createPlan,
  getPlan,
  deletePlan,
  abortPlan,
  generatePlan,
  finalizePlan,
  listPlanIssues,
  Plan,
  PlanSummary,
  PlanStatus,
} from "../api/index.js";
import { createConfigManager } from "../config/index.js";
import { resolveProject, ProjectResolutionError, printOutput, parsePositiveInteger } from "../utils/index.js";
import { listPlansWindow, PLAN_LIST_MAX_LIMIT, uploadPlanAttachment } from "../api/plans.js";
import { classifyApiError, presentApiError } from "../utils/apiErrorPresentation.js";
import { formatPlanSpendLines } from "./planSpendDisplay.js";

/**
 * Formats a plan status for display with color hints.
 */
export function formatStatus(status: PlanStatus): string {
  const statusMap: Record<PlanStatus, string> = {
    draft: "Draft",
    review: "Review",
    generating: "Generating",
    refining: "Refining",
    executing: "Executing",
    executed: "Executed",
    approved: "Approved",
    merged: "Merged",
    pr_created: "PR Created",
    failed: "Failed",
  };
  return statusMap[status] || status;
}

class PlanListUsageError extends Error {}

/** Validate `plan list --limit/--offset`. */
export function parsePlanListWindow(options: { limit?: string; offset?: string }): { limit?: number; offset?: number } {
  let limit: number | undefined;
  let offset: number | undefined;
  try {
    if (options.limit !== undefined) limit = parsePositiveInteger(options.limit, "--limit");
  } catch (error) {
    throw new PlanListUsageError((error as Error).message);
  }
  if (limit !== undefined && limit > PLAN_LIST_MAX_LIMIT) {
    throw new PlanListUsageError(`--limit must be at most ${PLAN_LIST_MAX_LIMIT}.`);
  }
  if (options.offset !== undefined) {
    if (!/^\d+$/.test(options.offset) || !Number.isSafeInteger(Number(options.offset))) {
      throw new PlanListUsageError("--offset must be a non-negative integer.");
    }
    offset = Number(options.offset);
  }
  return { limit, offset };
}

/**
 * Formats a date string for display.
 */
function formatDate(dateStr: string): string {
  const date = new Date(dateStr);
  return date.toLocaleString();
}

/**
 * Displays detailed plan information.
 */
function displayPlanDetails(plan: Plan): void {
  console.log("");
  console.log("=".repeat(60));
  console.log("Plan Details");
  console.log("=".repeat(60));
  console.log("");

  console.log(`ID:          ${plan.draft_id}`);
  console.log(`Name:        ${plan.name || plan.task_title || "(Untitled)"}`);
  console.log(`Repository:  ${plan.repository}`);
  console.log(`Status:      ${formatStatus(plan.status)}`);
  console.log(`Created:     ${formatDate(plan.created_at)}`);
  console.log(`Updated:     ${formatDate(plan.updated_at)}`);

  if (plan.initial_prompt) {
    console.log("");
    console.log("Initial Prompt:");
    console.log("-".repeat(40));
    console.log(plan.initial_prompt);
  }

  // Display plan items (tasks/issues)
  if (plan.plan_json && Array.isArray(plan.plan_json) && plan.plan_json.length > 0) {
    console.log("");
    console.log("Plan Items:");
    console.log("-".repeat(40));

    for (let i = 0; i < plan.plan_json.length; i++) {
      const item = plan.plan_json[i] as Record<string, unknown>;
      const title = item.title || item.name || `Item ${i + 1}`;
      const description = item.description || "";
      console.log(`${i + 1}. ${title}`);
      if (description) {
        const truncated = description.toString().length > 100
          ? description.toString().substring(0, 100) + "..."
          : description;
        console.log(`   ${truncated}`);
      }
    }
  }

  // Display attachments if any
  if (plan.attachments && plan.attachments.length > 0) {
    console.log("");
    console.log("Attachments:");
    console.log("-".repeat(40));
    for (const attachment of plan.attachments) {
      console.log(`- ${attachment.filename} (${attachment.contentType}, ${attachment.size} bytes)`);
    }
  }

  const spendLines = formatPlanSpendLines(plan.spend);
  if (spendLines.length > 0) {
    console.log("");
    console.log("Spend:");
    console.log("-".repeat(40));
    for (const line of spendLines) console.log(line);
  }

  // Display chat history count if any
  if (plan.chat_history && plan.chat_history.length > 0) {
    console.log("");
    console.log(`Chat History: ${plan.chat_history.length} message(s)`);
  }

  console.log("");
  console.log("=".repeat(60));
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

interface StartPlanOptions {
  project?: string;
  branch?: string;
  model?: string;
  wait?: boolean;
  json?: boolean;
}

interface PlanImportOptions extends StartPlanOptions {
  file?: string;
  stdin?: boolean;
}

function addStartPlanOptions(command: Command): Command {
  return command
    .option("-p, --project <project>", "Target project (owner/repo)")
    .option("-b, --branch <branch>", "Target branch")
    .option("-m, --model <model>", "Planning model (agent:model)")
    .option("-w, --wait", "Wait for the plan to reach Review")
    .option("-j, --json", "Output as JSON");
}

async function startPlan(
  prompt: string,
  options: StartPlanOptions,
  source?: { file: Blob; filename: string } | "stdin",
): Promise<void> {
  const project = resolveProject(options, await createConfigManager());
  const log = (message: string) => { if (!options.json) console.log(message); };
  log(`${source ? "Importing" : "Creating"} plan for ${project}...`);
  let draft = await createPlan(project, prompt, source ? { mode: "import" } : {});
  log(`Plan created with ID: ${draft.draft_id}`);
  log(`Status: ${formatStatus(draft.status)}`);

  if (source && source !== "stdin") await uploadPlanAttachment(draft.draft_id, source.file, source.filename);
  const started = await generatePlan(draft.draft_id, { baseBranch: options.branch, generationModel: options.model });

  if (!options.wait) {
    if (options.json) console.log(JSON.stringify({ ...draft, ...started, status: "generating" }, null, 2));
    else log(`Generation started. Use 'propr plan get ${draft.draft_id}' to check status.`);
    return;
  }

  log("Waiting for plan to reach Review...");
  const deadline = Date.now() + 600_000;
  const terminalStatuses: PlanStatus[] = ["review", "approved", "failed", "executed", "merged", "pr_created"];
  let sawActivity = false;
  let done = false;
  do {
    const previousStatus = draft.status;
    draft = await getPlan(draft.draft_id);
    if (draft.status !== previousStatus && !terminalStatuses.includes(draft.status)) log(`Status: ${formatStatus(draft.status)}`);
    sawActivity ||= draft.status === "generating" || draft.status === "refining";
    done = terminalStatuses.includes(draft.status) || (sawActivity && draft.status === "draft");
    if (done) break;
    await new Promise(resolve => setTimeout(resolve, 3_000));
  } while (Date.now() < deadline);

  if (options.json) console.log(JSON.stringify(draft, null, 2));
  if (draft.status === "failed") {
    const detail = draft.generation_trace?.error;
    throw new Error(typeof detail === "string" ? detail : "Plan generation failed.");
  }
  if (!done) {
    log(`Timeout. Use 'propr plan get ${draft.draft_id}' to check status.`);
    return;
  }
  log(`Final status: ${formatStatus(draft.status)}`);
  if (draft.name) log(`Name: ${draft.name}`);
}

async function readPlanImportStdin(): Promise<string> {
  if (process.stdin.isTTY) throw new Error("Pipe plan text into --stdin, or use --file.");
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    size += bytes.length;
    if (size > 1024 * 1024) throw new Error("Plan text from stdin exceeds the 1 MiB request limit. Use a smaller source.");
    chunks.push(bytes);
  }
  const input = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
  if (!input.trim() || input.includes("\0")) throw new Error("Provide a non-empty text plan via --stdin.");
  return input;
}

function reportStartPlanError(error: unknown, action: "create" | "import"): never {
  if (error instanceof ProjectResolutionError) console.error(`Error: ${error.message}`);
  else presentApiError(error, {
    forbiddenMessage: `Error: Access denied. You do not have permission to ${action} plans.`,
    fallbackMessage: message => `Error trying to ${action} plan: ${message}`,
  });
  process.exit(1);
}

/**
 * Creates the `plan` command group.
 */
export function createPlanCommand(): Command {
  const plan = new Command("plan")
    .description("Manage implementation plans")
    .addHelpText("after", `
Examples:
  $ propr plan list                          # List all plans
  $ propr plan create "Add dark mode" -w     # Create and wait for generation
  $ propr plan import --file epic.md --wait  # Import an existing plan
  $ propr plan get abc123                    # View plan details
  $ propr plan generate abc123 --wait        # Trigger generation for existing draft
  $ propr plan finalize abc123               # Start publishing GitHub issues
  $ propr plan issues abc123                 # List plan issues
  $ propr plan delete abc123                 # Delete a plan
  $ propr plan abort abc123                  # Abort generation
`);

  // plan list
  plan
    .command("list")
    .description("List all implementation plans for a project")
    .option("-p, --project <project>", "Target project (owner/repo)")
    .option("-l, --limit <limit>", `Maximum number of plans to show (max ${PLAN_LIST_MAX_LIMIT}; server default 10)`)
    .option("--offset <offset>", "Number of plans to skip, newest first (default 0)")
    .option("-j, --json", "Output as JSON for programmatic use")
    .addHelpText("after", `
Examples:
  $ propr plan list                    # Use default project
  $ propr plan list -p myorg/myrepo    # Specify project
  $ propr plan list -l 50              # Show 50 plans
  $ propr plan list -l 50 --offset 50  # The next 50
  $ propr plan list --json             # JSON output
`)
    .action(async (options: { project?: string; limit?: string; offset?: string; json?: boolean }) => {
      try {
        const window = parsePlanListWindow(options);
        const configManager = await createConfigManager();
        const project = resolveProject(options, configManager);

        const result = await listPlansWindow(project, window);

        if (options.json) {
          console.log(JSON.stringify(result, null, 2));
          return;
        }

        if (result.drafts.length === 0) {
          console.log(`No plans found for project: ${project}`);
          console.log("");
          console.log("To create a new plan, use:");
          console.log("  propr plan create \"<prompt>\"");
          return;
        }

        console.log(`Plans for ${project}:`);
        console.log("");

        const idWidth = Math.max(
          "ID".length,
          ...result.drafts.map((p: PlanSummary) => p.draft_id.length)
        );
        const nameWidth = Math.max(
          "Name".length,
          ...result.drafts.map((p: PlanSummary) => p.name.length)
        );
        const statusWidth = Math.max(
          "Status".length,
          ...result.drafts.map((p: PlanSummary) => formatStatus(p.status).length)
        );

        const header = `${"ID".padEnd(idWidth)}  ${"Name".padEnd(nameWidth)}  ${"Status".padEnd(statusWidth)}`;
        console.log(header);
        console.log("-".repeat(header.length));

        for (const p of result.drafts) {
          console.log(
            `${p.draft_id.padEnd(idWidth)}  ${p.name.padEnd(nameWidth)}  ${formatStatus(p.status).padEnd(statusWidth)}`
          );
        }

        const offset = result.offset ?? (result.page - 1) * result.limit;
        console.log("");
        console.log(`Showing ${offset + 1}-${offset + result.drafts.length} of ${result.total} plan(s)`);

        if (result.hasMore) {
          const next = offset + result.drafts.length;
          console.log(`More plans available. Use --offset ${next}${window.limit === undefined ? "" : ` --limit ${window.limit}`} to show the next page.`);
        }
      } catch (error) {
        if (error instanceof ProjectResolutionError || error instanceof PlanListUsageError) {
          console.error(`Error: ${error.message}`);
          process.exit(1);
        }
        presentApiError(error, {
          forbiddenMessage: "Error: Access denied. You do not have permission to view plans.",
          fallbackMessage: (message) => `Error fetching plans: ${message}`,
        });
        process.exit(1);
      }
    });

  addStartPlanOptions(plan.command("create <prompt>")
    .description("Create a new implementation plan from a natural language prompt"))
    .action(async (prompt: string, options: StartPlanOptions) => {
      try {
        await startPlan(prompt, options);
      } catch (error) {
        reportStartPlanError(error, "create");
      }
    });

  addStartPlanOptions(plan.command("import")
    .description("Import an existing plan from text")
    .option("--file <path>", "Upload the plan from a text file")
    .option("--stdin", "Read the plan from standard input"))
    .action(async (options: PlanImportOptions) => {
      try {
        if (Boolean(options.file) === Boolean(options.stdin)) throw new Error("Provide exactly one of --file or --stdin.");
        if (options.file) {
          const filename = basename(options.file);
          const extension = extname(filename).toLowerCase();
          const type = extension === ".md" ? "text/markdown" : "text/plain";
          const file = await openAsBlob(options.file, { type });
          await startPlan("", options, { file, filename });
        } else {
          await startPlan(await readPlanImportStdin(), options, "stdin");
        }
      } catch (error) {
        reportStartPlanError(error, "import");
      }
    });

  // plan get
  plan
    .command("get")
    .addArgument(identifierArgument("<draft-id>"))
    .alias("show")
    .description("Get detailed information about a specific plan, including what it has cost so far")
    .option("-j, --json", "Output as JSON for programmatic use")
    .addHelpText("after", `
Argument:
  draft-id    The unique identifier of the plan

Examples:
  $ propr plan get abc123-def456
  $ propr plan get abc123-def456 --json
`)
    .action(async (draftId: string, options: { json?: boolean }) => {
      try {
        const fetchedPlan = await getPlan(draftId);

        if (printOutput(fetchedPlan, options.json ?? false)) {
          return;
        }

        displayPlanDetails(fetchedPlan);
      } catch (error) {
        const classification = classifyApiError(error);
        const errorMessage = classification.message;
        if (
          classification.kind === "unauthorized" ||
          classification.kind === "forbidden"
        ) {
          presentApiError(error, {
            forbiddenMessage: "Error: Access denied. You do not have permission to view this plan.",
            fallbackMessage: `Error fetching plan: ${errorMessage}`,
          });
        } else if (
          classification.status === 404 ||
          (classification.status === undefined &&
            (errorMessage.includes("404") || errorMessage.includes("not found")))
        ) {
          console.error(`Error: Plan not found: ${draftId}`);
        } else {
          presentApiError(error, {
            forbiddenMessage: "Error: Access denied. You do not have permission to view this plan.",
            fallbackMessage: `Error fetching plan: ${errorMessage}`,
          });
        }
        process.exit(1);
      }
    });

  // plan delete
  plan
    .command("delete")
    .addArgument(identifierArgument("<draft-id>"))
    .description("Delete a plan from the system permanently")
    .option("-f, --force", "Skip confirmation prompt")
    .addHelpText("after", `
Argument:
  draft-id    The unique identifier of the plan to delete

Examples:
  $ propr plan delete abc123-def456           # With confirmation
  $ propr plan delete abc123-def456 --force   # Skip confirmation
`)
    .action(async (draftId: string, options: { force?: boolean }) => {
      try {
        let planName = draftId;
        try {
          const fetchedPlan = await getPlan(draftId);
          planName = fetchedPlan.name || fetchedPlan.task_title || draftId;
          console.log(`Plan: ${planName}`);
          console.log(`Repository: ${fetchedPlan.repository}`);
          console.log(`Status: ${formatStatus(fetchedPlan.status)}`);
          console.log("");
        } catch {
          console.log(`Plan ID: ${draftId}`);
          console.log("");
        }

        if (!options.force) {
          const confirmed = await confirm(`Are you sure you want to delete this plan?`);
          if (!confirmed) {
            console.log("Deletion cancelled.");
            return;
          }
        }

        console.log(`Deleting plan ${draftId}...`);
        await deletePlan(draftId);
        console.log("Plan deleted successfully.");
      } catch (error) {
        const classification = classifyApiError(error);
        const errorMessage = classification.message;
        if (
          classification.kind === "unauthorized" ||
          classification.kind === "forbidden"
        ) {
          presentApiError(error, {
            forbiddenMessage: "Error: Access denied. You do not have permission to delete this plan.",
            fallbackMessage: `Error deleting plan: ${errorMessage}`,
          });
        } else if (
          classification.status === 404 ||
          (classification.status === undefined &&
            (errorMessage.includes("404") || errorMessage.includes("not found")))
        ) {
          console.error(`Error: Plan not found: ${draftId}`);
        } else {
          presentApiError(error, {
            forbiddenMessage: "Error: Access denied. You do not have permission to delete this plan.",
            fallbackMessage: `Error deleting plan: ${errorMessage}`,
          });
        }
        process.exit(1);
      }
    });

  // plan abort
  plan
    .command("abort")
    .addArgument(identifierArgument("<draft-id>"))
    .description("Abort ongoing LLM generation for a plan (only works for generating/refining plans)")
    .addHelpText("after", `
Argument:
  draft-id    The unique identifier of the plan with active generation

Note:
  This command only works for plans in 'generating' or 'refining' status.

Example:
  $ propr plan abort abc123-def456
`)
    .action(async (draftId: string) => {
      try {
        try {
          const fetchedPlan = await getPlan(draftId);
          if (fetchedPlan.status !== "generating" && fetchedPlan.status !== "refining") {
            console.log(`Plan status: ${formatStatus(fetchedPlan.status)}`);
            console.log("");
            console.log("Warning: This plan is not currently generating or refining.");
            console.log("The abort command is only effective for plans in 'generating' or 'refining' status.");
            console.log("");
          }
        } catch {
          // If we can't fetch the plan, continue with abort attempt
        }

        console.log(`Aborting generation for plan ${draftId}...`);
        const result = await abortPlan(draftId);

        if (result.success) {
          console.log(result.message || "Generation aborted successfully.");
        } else {
          console.error(`Failed to abort: ${result.message}`);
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
            forbiddenMessage: "Error: Access denied. You do not have permission to abort this plan.",
            fallbackMessage: `Error aborting plan: ${errorMessage}`,
          });
        } else if (
          classification.status === 404 ||
          (classification.status === undefined &&
            (errorMessage.includes("404") || errorMessage.includes("not found")))
        ) {
          console.error(`Error: Plan not found: ${draftId}`);
        } else if (
          classification.status === 400 ||
          (classification.status === undefined && errorMessage.includes("400"))
        ) {
          console.error("Error: Plan is not in a state that can be aborted (must be 'generating' or 'refining').");
        } else {
          presentApiError(error, {
            forbiddenMessage: "Error: Access denied. You do not have permission to abort this plan.",
            fallbackMessage: `Error aborting plan: ${errorMessage}`,
          });
        }
        process.exit(1);
      }
    });

  // plan generate
  plan
    .command("generate")
    .addArgument(identifierArgument("<draft-id>"))
    .description("Trigger plan generation for an existing draft")
    .option("-w, --wait", "Wait for generation to complete")
    .addHelpText("after", `
Argument:
  draft-id    The unique identifier of the plan draft

Examples:
  $ propr plan generate abc123-def456
  $ propr plan generate abc123-def456 --wait
`)
    .action(async (draftId: string, options: { wait?: boolean }) => {
      try {
        console.log(`Triggering generation for plan ${draftId}...`);
        await generatePlan(draftId);
        console.log("Generation started.");

        if (!options.wait) {
          console.log(`Use 'propr plan get ${draftId}' to check status.`);
          return;
        }

        console.log("");
        console.log("Waiting for generation to complete...");

        const terminalStatuses: PlanStatus[] = ["draft", "review", "approved", "failed", "executed", "merged", "pr_created"];
        const pollIntervalMs = 3000;
        const maxWaitMs = 600000;
        const startTime = Date.now();
        let lastStatus = "generating" as PlanStatus;

        while (Date.now() - startTime < maxWaitMs) {
          await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));

          const currentPlan = await getPlan(draftId);

          if (currentPlan.status !== lastStatus) {
            console.log(`Status: ${formatStatus(currentPlan.status)}`);
            lastStatus = currentPlan.status;
          }

          if (terminalStatuses.includes(currentPlan.status)) {
            if (currentPlan.status === "failed") {
              console.error("Plan generation failed.");
              process.exit(1);
            }
            console.log("Generation completed.");
            return;
          }
        }

        console.log(`Timeout after ${Math.round((Date.now() - startTime) / 1000)} seconds.`);
      } catch (error) {
        presentApiError(error, {
          forbiddenMessage: "Error: Access denied. You do not have permission to generate this plan.",
          fallbackMessage: (message) => `Error generating plan: ${message}`,
        });
        process.exit(1);
      }
    });

  // plan finalize
  plan
    .command("finalize")
    .addArgument(identifierArgument("<draft-id>"))
    .description("Finalize a plan by creating GitHub issues from its items")
    .option("-j, --json", "Output as JSON for programmatic use")
    .addHelpText("after", `
Argument:
  draft-id    The unique identifier of the plan to finalize

Publication runs in the background; a successful exit means the request was accepted.

Examples:
  $ propr plan finalize abc123-def456
  $ propr plan get abc123-def456       # Check publication status
  $ propr plan issues abc123-def456    # See published issues
`)
    .action(async (draftId: string, options: { json?: boolean }) => {
      try {
        if (!options.json) console.log(`Finalizing plan ${draftId}...`);
        const result = await finalizePlan(draftId);
        if (result?.success !== true) {
          throw new Error(typeof result?.message === "string" && result.message ? result.message : "Plan finalization was not accepted by the server.");
        }

        if (printOutput(result, options.json ?? false)) {
          return;
        }

        // The current API acknowledges admission before any issue is created.
        // Only a legacy response explicitly confirming an issue count or an
        // already-finalized no-op can report synchronous completion.
        if (result.status === "executing") {
          console.log("Plan publishing started in the background. Issue creation is not confirmed yet.");
        } else if (result.alreadyExecuted === true) {
          console.log("Plan was already finalized.");
          return;
        } else if (typeof result.issuesCreated === "number" && Number.isSafeInteger(result.issuesCreated) && result.issuesCreated >= 0) {
          console.log(`Created ${result.issuesCreated} GitHub issue(s).`);
          return;
        } else {
          console.log("Plan finalization request accepted. Issue creation is not confirmed.");
        }
        console.log(`Use 'propr plan get ${draftId}' to check status and 'propr plan issues ${draftId}' to see published issues.`);
      } catch (error) {
        presentApiError(error, {
          forbiddenMessage: "Error: Access denied. You do not have permission to finalize this plan.",
          fallbackMessage: (message) => `Error finalizing plan: ${message}`,
        });
        process.exit(1);
      }
    });

  // plan issues
  plan
    .command("issues")
    .addArgument(identifierArgument("<draft-id>"))
    .description("List GitHub issues created from a plan")
    .option("-j, --json", "Output as JSON for programmatic use")
    .addHelpText("after", `
Argument:
  draft-id    The unique identifier of the plan

Example:
  $ propr plan issues abc123-def456
  $ propr plan issues abc123-def456 --json
`)
    .action(async (draftId: string, options: { json?: boolean }) => {
      try {
        const issues = await listPlanIssues(draftId);

        if (printOutput(issues, options.json ?? false)) {
          return;
        }

        if (issues.length === 0) {
          console.log("No issues found for this plan.");
          console.log("Use 'propr plan finalize' to create issues from plan items.");
          return;
        }

        console.log(`Issues for plan ${draftId}:`);
        console.log("");

        const numWidth = Math.max("Issue".length, ...issues.map((i) => String(i.issue_number).length));
        const statusWidth = Math.max("Status".length, ...issues.map((i) => i.status.length));
        const modelWidth = Math.max("Model".length, ...issues.map((i) => (i.model_name || "-").length));

        const header = `${"Issue".padEnd(numWidth)}  ${"Status".padEnd(statusWidth)}  ${"Model".padEnd(modelWidth)}  Task ID`;
        console.log(header);
        console.log("-".repeat(header.length + 20));

        for (const issue of issues) {
          console.log(
            `#${String(issue.issue_number).padEnd(numWidth - 1)}  ${issue.status.padEnd(statusWidth)}  ${(issue.model_name || "-").padEnd(modelWidth)}  ${issue.task_id || "-"}`
          );
        }

        console.log("");
        console.log(`Total: ${issues.length} issue(s)`);
      } catch (error) {
        presentApiError(error, {
          forbiddenMessage: "Error: Access denied. You do not have permission to view this plan's issues.",
          fallbackMessage: (message) => `Error listing plan issues: ${message}`,
        });
        process.exit(1);
      }
    });

  return plan;
}
