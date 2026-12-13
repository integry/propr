/**
 * `propr start` — launch the local ProPR stack with a live dashboard.
 */

import { Command, Option } from "commander";
import { createConfigManager } from "../config/index.js";
import { runStart, type StartOptions } from "../tui/render.js";

export function createStartCommand(): Command {
  return new Command("start")
    .description("Start the local ProPR stack and show a live status dashboard")
    .option("--root <dir>", "Stack root directory (where .env/data/logs/repos live)")
    .addOption(new Option("--channel <channel>", "Select a complete Docker image set; back up your data before switching").choices(["stable", "dev"]))
    .option("--confirm-backup", "Confirm a backup and compatible schema when returning from dev to stable")
    .option("--no-tui", "Skip the live dashboard; start and print a status snapshot")
    .option("--no-pull", "Skip pulling images before starting")
    .option("--restart", "Recreate services if the stack is already running")
    .option(
      "--profile <profile>",
      "Stack profile: full (default, one container per component + UI) or minimal (redis + one all-in-one container that also serves the UI)"
    )
    .addHelpText("after", `
Keys (live dashboard):
  b  background (keep the stack running)    q  stop the stack
  l  follow logs for the selected service   ↑/↓  select a service
  u  toggle the UI service                  r  refresh    ?  help

Examples:
  $ propr start
  $ propr start --restart
  $ propr start --channel dev --restart    # install or refresh the latest nightly
  $ propr start --channel stable --restart --confirm-backup # after checking database compatibility
  $ propr start --no-tui
  $ propr start --root ~/propr
  $ propr start --profile minimal          # small VPS / laptop footprint

The profile can also be set with PROPR_PROFILE in the stack .env. In the
minimal profile PROPR_INDEXING=inline|separate|off places the indexing worker.
`)
    .action(async (options: StartOptions) => {
      try {
        const configManager = await createConfigManager();
        await runStart(configManager, options);
      } catch (error) {
        console.error(`Error starting stack: ${(error as Error).message}`);
        process.exit(1);
      }
    });
}
