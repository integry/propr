/**
 * `propr stats cost`: recorded LLM cost grouped by day, repository, agent,
 * model, reasoning level, execution type and outcome.
 */

import { Command, InvalidArgumentError, Option } from "commander";
import { ANALYTICS_TIMEFRAMES } from "@propr/shared";
import { COST_GROUP_KEYS, getCostExport, getCostExportCsv, type CostExport, type CostFigures, type CostGroupKey, type RunnerCostRow } from "../api/index.js";
import { printOutput } from "../utils/index.js";
import { presentApiError } from "../utils/apiErrorPresentation.js";

const UNKNOWN = "—";

const DIMENSION_HEADERS: Record<CostGroupKey, string> = {
  day: "Day", repository: "Repository", agent: "Agent", model: "Model",
  reasoning_level: "Effort", execution_type: "Type", outcome: "Outcome",
  runner: "Runner", compute_cost_source: "Compute source",
};
const FIGURE_HEADERS = ["Runs", "Tasks", "Input", "Output", "Cache write", "Cache read", "Cost", "Compute"];

/** Parses `--group-by day,model`; rejects a key the server does not group by. */
export function parseGroupBy(value: string): CostGroupKey[] {
  const keys = value.split(",").map(part => part.trim()).filter(Boolean);
  const unknown = keys.find(key => !(COST_GROUP_KEYS as readonly string[]).includes(key));
  if (unknown !== undefined) throw new InvalidArgumentError(`Unknown group "${unknown}". Choose from: ${COST_GROUP_KEYS.join(", ")}.`);
  return keys as CostGroupKey[];
}

const usd = (value: number | null | undefined): string => (value === null || value === undefined ? UNKNOWN : `$${value.toFixed(2)}`);
/** Compute amounts are often under a cent. */
const computeUsd = (value: number | null | undefined): string =>
  value === null || value === undefined ? UNKNOWN : value > 0 && value < 0.01 ? `$${value.toFixed(4)}` : `$${value.toFixed(2)}`;
const hours = (ms: number | null): string => (ms === null ? UNKNOWN : `${(ms / 3_600_000).toFixed(1)}h`);

const figureCells = (row: CostFigures): string[] => [
  String(row.executions), String(row.tasks), String(row.input_tokens), String(row.output_tokens),
  String(row.cache_creation_input_tokens), String(row.cache_read_input_tokens), usd(row.cost_usd), computeUsd(row.compute_cost_usd),
];

/** Per runner: runs, wall time and compute cost, and for a runner billed while idle its uptime, rate and idle cost. */
export function formatRunnerRows(runners: readonly RunnerCostRow[]): string[][] {
  return [
    ["Runner", "Runs", "Wall", "Compute", "Uptime", "Rate/h", "Idle cost"],
    ...runners.map(row => [
      row.runner, String(row.compute_runs), hours(row.compute_wall_time_ms), computeUsd(row.compute_cost_usd),
      row.billed_while_idle ? hours(row.uptime_ms) : UNKNOWN,
      row.billed_while_idle ? computeUsd(row.hourly_usd) : UNKNOWN,
      row.billed_while_idle ? computeUsd(row.idle_cost_usd) : UNKNOWN,
    ]),
  ];
}

function printTable(rows: string[][], leftColumns: number): void {
  const widths = rows[0].map((_, column) => Math.max(...rows.map(row => row[column].length)));
  for (const [index, row] of rows.entries()) {
    console.log(row.map((cell, column) => (column < leftColumns ? cell.padEnd(widths[column]) : cell.padStart(widths[column]))).join("  "));
    if (index === 0) console.log(widths.map(width => "-".repeat(width)).join("  "));
  }
}

/** Header row, then one row per group; unrecorded dimensions and costs show a dash. */
export function formatCostRows(costExport: CostExport): string[][] {
  return [
    [...costExport.group_by.map(key => DIMENSION_HEADERS[key]), ...FIGURE_HEADERS],
    ...costExport.rows.map(row => [...costExport.group_by.map(key => row[key] ?? UNKNOWN), ...figureCells(row)]),
  ];
}

export function displayCost(costExport: CostExport): void {
  console.log("");
  console.log(`LLM cost · ${costExport.period ?? "all time"} · ${costExport.repository}`);
  const compute = costExport.totals.compute_cost_usd != null ? ` · ${computeUsd(costExport.totals.compute_cost_usd)} compute` : "";
  const idle = costExport.idle_cost_usd != null ? ` · ${computeUsd(costExport.idle_cost_usd)} runner idle` : "";
  console.log(`${costExport.totals.executions} runs across ${costExport.totals.tasks} tasks · ${usd(costExport.totals.cost_usd)} recorded${compute}${idle}`);
  console.log("");
  // A runner billed while idle can have uptime and idle cost in a period without executions.
  if (costExport.rows.length === 0) console.log("No executions recorded in this period.");
  else printTable(formatCostRows(costExport), costExport.group_by.length);
  if (costExport.runners?.length) {
    console.log("");
    console.log("Compute by runner (idle cost: uptime of a runner billed while idle priced at its rate, minus what runs were charged; never attributed to a task)");
    printTable(formatRunnerRows(costExport.runners), 1);
  }
  console.log("");
  console.log("Input includes cache reads and writes. Unrecorded values show — .");
  console.log(costExport.compute_cost_note ?? "Compute cost is the list price of the measured usage, not the provider's invoice.");
}

interface CostOptions { period?: string; repository?: string; project?: string; groupBy?: CostGroupKey[]; json?: boolean; csv?: boolean }

export function createStatsCostCommand(): Command {
  return new Command("cost")
    .description("Recorded LLM and compute cost by day, repository, agent, model, effort, execution type, outcome, runner or compute cost source, with idle cost per runner")
    .addOption(new Option("--period <period>", "Timeframe (default: all time)").choices([...ANALYTICS_TIMEFRAMES]))
    .option("--repository <owner/repo>", "Limit to one repository (default: all repositories)")
    .option("-p, --project <owner/repo>", "Same as --repository")
    .option("--group-by <keys>", `Comma-separated dimensions: ${COST_GROUP_KEYS.join(", ")} (default: day; an empty list also groups by day)`, parseGroupBy)
    .addOption(new Option("-j, --json", "Output raw JSON response").conflicts("csv"))
    .addOption(new Option("--csv", "Output CSV, as GET /api/stats/cost.csv returns it").conflicts("json"))
    .addHelpText("after", `
Examples:
  $ propr stats cost --period 30d
  $ propr stats cost --group-by day,model,outcome --csv > cost.csv
  $ propr stats cost --repository acme/app --group-by model,reasoning_level --json

Without --period the report covers all recorded time (the MCP tool
get_cost_breakdown defaults to the last 30 days instead).
`)
    .action(async (options: CostOptions) => {
      const query = { period: options.period, repository: options.repository ?? options.project, groupBy: options.groupBy };
      try {
        if (options.csv) {
          process.stdout.write(await getCostExportCsv(query));
          return;
        }
        const costExport = await getCostExport(query);
        if (printOutput(costExport, options.json ?? false)) return;
        displayCost(costExport);
      } catch (error) {
        presentApiError(error, {
          forbiddenMessage: "Error: Access denied. You do not have permission to view statistics.",
          fallbackMessage: `Error fetching cost statistics: ${(error as Error).message}`,
        });
        process.exit(1);
      }
    });
}
