// Minimal CLI for the agent image. Keep unrelated CLI dependencies out of the sandbox.
import { Command } from "commander";
import { createRunnerCommand } from "./commands/runnerCommands.js";

new Command().name("propr").addCommand(createRunnerCommand()).parseAsync().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
