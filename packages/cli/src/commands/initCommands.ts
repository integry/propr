/**
 * Local repository initialization command.
 *
 * Scaffolds the .propr directory used by ProPR agent execution containers.
 */

import { Command } from "commander";
import path from "path";
import { chmod, mkdir, writeFile } from "fs/promises";
import { existsSync } from "fs";
import { PR_TEMPLATE_SCAFFOLD } from "@propr/shared";
import { printOutput } from "../utils/io.js";
import { createInitStackCommand } from "./initStack.js";

interface ScaffoldFile {
  relativePath: string;
  content: string;
  mode?: number;
}

export interface InitCommandOptions {
  cwd?: string;
  force?: boolean;
}

export interface InitCommandResult {
  directory: string;
  created: string[];
  skipped: string[];
  overwritten: string[];
}

const SETUP_SH = `#!/usr/bin/env bash
set -euo pipefail

# This hook runs before each ProPR implementation execution.
# Available environment variables:
#   PROPR_WORKSPACE   Mounted repository path inside the agent container
#   PROPR_CACHE_DIR   Writable cache directory outside the repository
#   PROPR_AGENT_TYPE  claude, codex, antigravity, opencode, vibe, or pi

cd "$PROPR_WORKSPACE"

if [ -f ".propr/package.json" ]; then
  export npm_config_cache="$PROPR_CACHE_DIR/npm"
  mkdir -p "$npm_config_cache"

  cd ".propr"
  if [ -f "package-lock.json" ]; then
    npm ci
  else
    npm install
  fi
  cd "$PROPR_WORKSPACE"
fi

# The steps below run in the repository root, not in .propr.
# Each run starts from a fresh worktree, so git-ignored files are missing.
# Create local env files from a committed example (never commit secrets):
# if [ ! -f .env ] && [ -f .env.example ]; then
#   cp .env.example .env
# fi

# Regenerate ignored code before the agent starts, for example:
# npm ci
# npm run codegen --if-present

# System packages are managed at the ProPR installation level with
# propr runtime packages ..., not from repository setup.
`;

const PACKAGE_JSON = `{
  "name": "propr-repo-tools",
  "private": true,
  "version": "0.0.0",
  "description": "Repository-local tools installed before ProPR agent executions",
  "dependencies": {}
}
`;

const GITIGNORE = `node_modules/
cache/
.cache/
`;

const README = `# ProPR Repository Setup

This directory configures repository-local setup for ProPR agent executions.

Edit \`.propr/workflow.yml\` to version lifecycle hooks, instructions, validation, previews, task limits and the auto-merge policy.

Edit \`.propr/pr-template.md\` to shape the pull request titles and descriptions ProPR writes.
Check it with \`propr repo validate\`.

Before each implementation execution, ProPR runs:

\`\`\`bash
.propr/setup.sh
\`\`\`

Use \`.propr/package.json\` for npm packages that agents need while working in this repository.
Use ProPR runtime packages for Debian system packages that should be built into the agent image.

Runtime caches and installed packages should stay out of commits.
`;

const WORKFLOW_YML = `# yaml-language-server: $schema=https://docs.propr.dev/schemas/repository-workflow.schema.json
# Policy is read from the task's base branch at the start of each run.
# Instance Settings remain the defaults and hard limits.
# .propr/setup.sh remains the implicit after_create hook when present.
# Each run starts in a fresh worktree: git-ignored env files and generated
# code are missing until after_create recreates them. Recipes:
# https://docs.propr.dev/docs/features/repository-workflow#fresh-worktrees
hooks:
  # after_create: bash .propr/setup.sh
  # Or inline, replacing setup.sh:
  # after_create: |
  #   set -euo pipefail
  #   [ -f .env ] || cp .env.example .env
  #   npm ci
  #   npm run codegen --if-present
  # before_run: npm run build --if-present
  # after_run: ./scripts/collect-artifacts.sh
  # before_remove: ./scripts/cleanup.sh
  timeout_ms: 600000
# instructions: .propr/instructions.md
# validation:
#   - npm test
#   - npm run lint
# previews:
#   types: [image]
#   instructions: "Capture the settings page at 1280px"
# limits:
#   max_parallel_tasks: 3
#   max_cost_usd: 5.00
# auto_merge:
#   enabled: true
#   method: squash
#   protected_paths:
#     - ".github/workflows/**"
#   require_up_to_date: false
#   update_before_ci: false # with require_up_to_date, update the next ordinary PR before waiting for old-head CI
#   max_branch_updates_per_hour: 3
# Stop and report a blocker (no commit, no PR) instead of delivering a reduced version.
# on_blocker: report
# Mark more paths high risk in the review digest of agent PRs and completion comments.
# review:
#   risk_paths:
#     - "src/billing/**"
`;

const SCAFFOLD_FILES: ScaffoldFile[] = [
  { relativePath: "workflow.yml", content: WORKFLOW_YML },
  { relativePath: "pr-template.md", content: PR_TEMPLATE_SCAFFOLD },
  { relativePath: "setup.sh", content: SETUP_SH, mode: 0o755 },
  { relativePath: "package.json", content: PACKAGE_JSON },
  { relativePath: ".gitignore", content: GITIGNORE },
  { relativePath: "README.md", content: README },
];

export async function scaffoldProprDirectory(
  options: InitCommandOptions = {}
): Promise<InitCommandResult> {
  const cwd = options.cwd ? path.resolve(options.cwd) : process.cwd();
  const proprDir = path.join(cwd, ".propr");
  const result: InitCommandResult = {
    directory: proprDir,
    created: [],
    skipped: [],
    overwritten: [],
  };

  await mkdir(proprDir, { recursive: true });

  for (const file of SCAFFOLD_FILES) {
    const filePath = path.join(proprDir, file.relativePath);
    const exists = existsSync(filePath);

    if (exists && !options.force) {
      result.skipped.push(file.relativePath);
      continue;
    }

    await writeFile(filePath, file.content, "utf-8");
    if (file.mode !== undefined) {
      await chmod(filePath, file.mode);
    }

    if (exists) {
      result.overwritten.push(file.relativePath);
    } else {
      result.created.push(file.relativePath);
    }
  }

  return result;
}

function displayInitResult(result: InitCommandResult): void {
  console.log(`Initialized ProPR repository setup at: ${result.directory}`);

  if (result.created.length > 0) {
    console.log(`Created: ${result.created.join(", ")}`);
  }
  if (result.overwritten.length > 0) {
    console.log(`Overwritten: ${result.overwritten.join(", ")}`);
  }
  if (result.skipped.length > 0) {
    console.log(`Skipped existing files: ${result.skipped.join(", ")}`);
    console.log("Use --force to overwrite existing scaffold files.");
  }

  console.log("");
  console.log("Add npm packages with:");
  console.log("  cd .propr && npm install <package>");
  console.log("");
  console.log("Add system packages at the ProPR installation level:");
  console.log("  propr runtime packages add <package> --wait");
}

async function runRepoScaffold(options: { force?: boolean; json?: boolean }): Promise<void> {
  try {
    const result = await scaffoldProprDirectory({ force: options.force });
    if (printOutput(result, !!options.json)) {
      return;
    }
    displayInitResult(result);
  } catch (error) {
    console.error(`Error initializing .propr directory: ${(error as Error).message}`);
    process.exit(1);
  }
}

export function createInitCommand(): Command {
  const command = new Command("init");

  // Default action (no subcommand) scaffolds the .propr repo files — preserved
  // for backward compatibility.
  command
    .description("Scaffold local setup. Default/`repo`: .propr files. `stack`: a stack root.")
    .option("-f, --force", "Overwrite existing scaffold files")
    .option("-j, --json", "Output result as JSON")
    .addHelpText("after", `
Subcommands:
  $ propr init            Scaffold .propr repository setup files (default)
  $ propr init repo       Same as the default — scaffold .propr files
  $ propr init stack      Scaffold a local stack root (.env, data/, logs/, repos/)

Examples:
  $ propr init
  $ propr init --force
  $ propr init stack
`)
    .action(async (
      _options: { force?: boolean; json?: boolean },
      actionCommand: Command,
    ) => {
      const options = actionCommand.optsWithGlobals() as { force?: boolean; json?: boolean };
      await runRepoScaffold(options);
    });

  // Explicit alias for the default repo scaffold.
  command
    .command("repo")
    .description("Scaffold .propr repository setup files in the current directory")
    .option("-f, --force", "Overwrite existing scaffold files")
    .option("-j, --json", "Output result as JSON")
    .action(async (
      _options: { force?: boolean; json?: boolean },
      actionCommand: Command,
    ) => {
      // Commander assigns duplicate parent/child options to `init`, leaving
      // the subcommand's own options object empty. Include ancestor options so
      // `init repo --json` and `init repo --force` behave as advertised.
      const options = actionCommand.optsWithGlobals() as { force?: boolean; json?: boolean };
      await runRepoScaffold(options);
    });

  // New control-plane stack scaffold.
  command.addCommand(createInitStackCommand());

  return command;
}
