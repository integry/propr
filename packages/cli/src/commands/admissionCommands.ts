/**
 * Admission Command
 *
 * `propr admission` prints what physical agent-run admission enforces right
 * now, globally and per agent, as a table (or `--json`), followed by the other
 * limits a scheduler must respect. This is not subscription usage; see
 * `propr tank` for provider quota.
 */

import { Command } from "commander";
import { getAgentRunAdmission, type AgentRunAdmissionReport } from "../api/index.js";
import type { AdmissionConfiguration, AdmissionRuntime } from "../api/admission.js";
import { printOutput } from "../utils/index.js";
import { presentApiError } from "../utils/apiErrorPresentation.js";

export const ADMISSION_HEADERS = [
  "Agent", "Ceiling", "In use", "Running", "Reserved", "Recovering", "Draining", "Nested", "Wait global", "Wait ceiling", "Wait other", "Deferred",
];

const ceilingCell = (ceiling: number | null): string => ceiling === null ? "—" : String(ceiling);

/** One row for all agents (the global limit), then one per agent alias. */
export function formatAdmissionRows(report: AgentRunAdmissionReport): string[][] {
  const global = report.admission.global;
  if (!global) return [];
  const rows: string[][] = [[
    // A configuration admission refuses is not capacity: never print it as a limit to fill.
    "(global)", global.configuration.admitting ? String(global.limit) : "refused", String(global.inUse), String(global.holders.running), String(global.holders.reserved),
    String(global.holders.recovering), String(global.holders.draining), String(global.nested.total),
    String(global.waiting.globalLimit), String(global.waiting.agentCeiling), String(global.waiting.recovering + global.waiting.starting),
    String(global.deferred),
  ]];
  for (const agent of report.agents) {
    rows.push([
      agent.alias, ceilingCell(agent.ceiling), String(agent.inUse), String(agent.holders.running), String(agent.holders.reserved),
      String(agent.holders.recovering), String(agent.holders.draining), String(agent.nested.total),
      String(agent.waiting.globalLimit), String(agent.waiting.agentCeiling), String(agent.waiting.recovering + agent.waiting.starting),
      String(agent.deferred),
    ]);
  }
  return rows;
}

export const ADMISSION_RUNNER_HEADERS = [
  "Runner", "Connection", "Limit", "In use", "Running", "Waiting", "Wait runner", "Wait global", "Wait reasons",
];
/** Text columns of the runner table, left-aligned. */
const RUNNER_TEXT_COLUMNS = new Set([0, 1, 8]);

/** One row per runner: its limit (the effective one when the server reports it), use and waits by reason. */
export function formatAdmissionRunnerRows(report: AgentRunAdmissionReport): string[][] {
  return (report.runners ?? []).map(runner => {
    const limit = runner.effectiveLimit !== undefined ? runner.effectiveLimit : runner.limit;
    return [
      runner.runner, runner.connection ?? "—", ceilingCell(limit), String(runner.inUse), String(runner.holders.running),
      String(runner.waiting.total), String(runner.waiting.runnerLimit ?? 0), String(runner.waiting.globalLimit),
      runner.waitReasons?.length ? runner.waitReasons.join("; ") : "—",
    ];
  });
}

function table(headers: string[], rows: string[][], textColumns: Set<number> = new Set([0])): string[] {
  const all = [headers, ...rows];
  const widths = headers.map((_, column) => Math.max(...all.map(row => row[column].length)));
  const line = (row: string[]) => row.map((cell, column) => (textColumns.has(column) ? cell.padEnd(widths[column]) : cell.padStart(widths[column]))).join("  ").trimEnd();
  return [line(headers), widths.map(width => "-".repeat(width)).join("  "), ...rows.map(line)];
}

const storedText = (stored: AdmissionConfiguration["stored"]): string =>
  stored ? `limit ${stored.limit}, generation ${stored.generation}` : "unreadable";

/** What the stored admission configuration means for this one; empty when it is current. */
export function formatConfigurationLines(global: { limit: number; generation: number; configuration: AdmissionConfiguration }): string[] {
  const { status, stored } = global.configuration;
  const configured = `limit ${global.limit}, generation ${global.generation}`;
  switch (status) {
    case "mismatch":
      return [
        `Admission refuses every launch: the stored configuration (${storedText(stored)}) does not match this one (${configured}).`,
        `For a compatible protocol with a limit/generation mismatch, configure a generation higher than ${stored ? stored.generation : "the stored one"} on every process; see "Changing the global limit" in the operations docs.`,
        'For an incompatible admission protocol, draining and raising the generation are insufficient. Follow "Rolling restarts with mixed versions" in the operations docs: drain with the existing version, stop every execution process, confirm Redis holders and physical Docker work are empty, then reset only the admission configuration key. Never clear holder records to force an upgrade.',
      ];
    case "missing":
      return ["Admission refuses every launch: no configuration is stored while holder records remain (configuration missing; drain before recovery)."];
    case "pending_generation":
      return [`Generation change pending: the stored configuration is ${storedText(stored)}. The next admission attempt fences and removes every older reservation, then switches to ${configured}.`];
    case "uninitialized":
      return ["No configuration stored yet: the first admission stores this one."];
    default:
      return [];
  }
}

/** The runtime section: what restricted runs and MCP grants get on the default runtime. */
export function formatRuntimeLines(runtime: AdmissionRuntime | null | undefined, unavailable?: string): string[] {
  if (unavailable) return [`Agent runtime: unavailable: ${unavailable}`];
  if (!runtime) return [];
  const { network, mcp } = runtime;
  const mode = network.instanceMode === null ? "unreadable (runs fail closed)" : `${network.instanceMode}${network.enforced ? " (enforced)" : ""}`;
  const lines = [`Agent runtime: ${runtime.runtime} (${runtime.selectedBy === "default" ? "default" : runtime.selectedBy}) · instance network mode ${mode}`];
  if (network.restrictedRuns === "enforced") {
    lines.push(`  Restricted runs: enforced${network.enforcement ? ` by ${network.enforcement.method}` : ""}.`);
  } else {
    const when = network.refusingRuns
      ? " (the instance mode is restricted and enforced, so runs are being refused now)"
      : network.instanceMode === "restricted" ? " (the instance default is restricted but not enforced: runs whose effective policy remains restricted will be refused)" : "";
    lines.push(`  Restricted runs: REFUSED${when}.`);
    if (network.refusal) lines.push(`  ${network.refusal}`);
  }
  lines.push(`  ProPR MCP: ${mcp.transport}. ${mcp.reason}`);
  const previews = runtime.visualPreviews;
  if (previews) lines.push(`  Visual previews: images ${previews.images}, video ${previews.video}. ${previews.reason}`);
  return lines;
}

const known = (value: number | null): string => value === null ? "unknown" : String(value);

/** The human-readable report, as lines. */
export function formatAdmissionReport(report: AgentRunAdmissionReport): string[] {
  const lines: string[] = [`Agent-run admission · as of ${report.asOf}`, ""];
  const { admission } = report;
  if (!admission.enabled) {
    lines.push("Admission is off: no instance-wide agent-run limit or per-agent ceilings are enforced.");
    lines.push("Set PROPR_AGENT_RUN_LIMIT and PROPR_INSTANCE_ID to enable it (Hosted: the Fleet entitlement).");
  } else if (!admission.global) {
    lines.push(`Admission is on, but its state is unavailable: ${admission.unavailable ?? "unknown reason"}.`);
  } else {
    const global = admission.global;
    const source = global.limitSource === "hosted_entitlement" ? "Hosted entitlement" : global.limitSource;
    const nestedSource = global.nestedLimitSource === "default" ? "default" : global.nestedLimitSource;
    lines.push(`Global limit ${global.limit} (${source}) · generation ${global.generation} · nested executions per parent ${global.nestedLimit} (${nestedSource})`);
    lines.push(...formatConfigurationLines(global));
    if (!admission.agentCeilingsConfigured) lines.push("No per-agent ceilings (PROPR_AGENT_RUN_ALIAS_LIMITS unset): agents share the global limit.");
    lines.push("");
    lines.push(...table(ADMISSION_HEADERS, formatAdmissionRows(report)));
    if (report.runners?.length) {
      lines.push("", ...table(ADMISSION_RUNNER_HEADERS, formatAdmissionRunnerRows(report), RUNNER_TEXT_COLUMNS));
    }
    lines.push("");
    lines.push("In use: holders compared with the limit or ceiling. Nested: executions charged under a parent, shown apart from holders.");
    lines.push("Wait global / Wait ceiling: launches waiting at the boundary on the global limit or the agent's ceiling. Deferred: queue jobs delayed until the agent has capacity.");
    if (report.runners?.length) lines.push("Runner Limit: the effective limit of the runner (— = the global limit only). Wait runner: launches waiting on the runner's limit. See 'propr runner list'.");
    if (global.unattributedHolders) lines.push(`${global.unattributedHolders} holder(s) carry no agent alias (pre-upgrade or exempt launches) and count toward the global limit only.`);
    const tasks = report.agents.flatMap(agent => agent.tasks.map(task => ({ ...task, alias: agent.alias })));
    if (tasks.length) {
      lines.push("", "Tasks:");
      for (const task of tasks) {
        const state = task.state === "waiting" ? `waiting (${task.waitReason ?? "starting"})` : task.state;
        lines.push(`  ${task.alias}  ${state}${task.nested ? " nested" : ""}  ${task.taskId}`);
      }
    }
  }
  const workers = report.queueWorkers;
  lines.push("", `Queue workers: ${known(workers.inUse)} of ${known(workers.total)} job slots in use across ${known(workers.workers)} worker(s).`);
  lines.push(`  ${workers.label}`);
  const slots = report.repositoryWorkflowSlots;
  const slotSummary = slots.unavailable ? `unavailable: ${slots.unavailable}.` : slots.repositories.length ? "" : "none in use under a limit.";
  lines.push("", `Repository workflow slots: ${slotSummary}`.trimEnd());
  for (const slot of slots.repositories) lines.push(`  ${slot.repository}  ${slot.inUse}/${slot.limit} in use, ${slot.waiting} waiting`);
  lines.push(`  ${slots.label}`);
  const runtimeLines = formatRuntimeLines(report.runtime, report.runtimeUnavailable);
  if (runtimeLines.length) lines.push("", ...runtimeLines);
  // The server's note names MCP tools and API routes; point a CLI reader at the CLI command instead.
  lines.push("", ADMISSION_SUBSCRIPTION_USAGE_NOTE);
  return lines;
}

/** Text-output pointer to provider quota, which this report deliberately omits. */
export const ADMISSION_SUBSCRIPTION_USAGE_NOTE =
  "Subscription usage (provider quota through Agent Tank) is not part of this report; see 'propr tank'.";

export function createAdmissionCommand(): Command {
  return new Command("admission")
    .description("Show agent-run admission: the global limit, per-agent ceilings, and what is running, waiting and deferred")
    .option("-j, --json", "Output raw JSON response")
    .addHelpText("after", `
Examples:
  $ propr admission
  $ propr admission --json

This is not subscription usage; see 'propr tank' for provider quota.
`)
    .action(async (options: { json?: boolean }) => {
      try {
        const report = await getAgentRunAdmission();
        if (printOutput(report, options.json ?? false)) return;
        for (const line of formatAdmissionReport(report)) console.log(line);
      } catch (error) {
        presentApiError(error, {
          forbiddenMessage: "Error: Access denied. You do not have permission to view agent-run admission.",
          fallbackMessage: `Error fetching agent-run admission: ${(error as Error).message}`,
        });
        process.exit(1);
      }
    });
}
