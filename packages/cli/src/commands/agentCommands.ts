/**
 * Agent Management Commands
 *
 * CLI commands for managing AI agent configurations.
 * Provides commands to list, add, update and delete configured agents.
 */

import { Command } from "commander";
import { identifierArgument, parseIdentifier } from "../utils/identifierArguments.js";
import { requireNonBlankId } from "../utils/identifiers.js";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  listAgents,
  addAgent,
  deleteAgent,
  setAgentEnabled,
  setAgentRuntime,
  AgentConfig,
  AgentType,
  AGENT_TYPES,
} from "../api/agents.js";
import { createConfigManager } from "../config/index.js";
import { getHostConfig } from "../orchestrator/index.js";
import { DEFAULT_PI_LOGIN_PROVIDER, localImagePresent, planAgentLogin, loginableAgents } from "./agentValidation.js";
import { ApiError, NetworkError, NotFoundError } from "../api/errors.js";
import {
  printOutput,
  readJsonInput,
  validateJsonFields,
  JsonInputError,
} from "../utils/index.js";
import { presentApiError } from "../utils/apiErrorPresentation.js";
import { createAgentPoolCommand } from "./agentPoolCommands.js";
import { AGENT_RUNNER_ID_PATTERN, normalizePiModelId, redactAgentConfigsSecrets } from "@propr/shared";

const AGENT_TYPE_LIST = AGENT_TYPES.join(", ");

const AGENT_ADD_FILE_KEYS = new Set(["alias", "type", "models", "defaultModel", "dockerImage", "configPath", "enabled", "runtime"]);

function parseRuntime(value: unknown): string | string[] {
  const entries = typeof value === "string" ? value.split(",") : Array.isArray(value) ? value : [];
  if (!entries.every((id) => typeof id === "string")) throw new Error("Runtime must be a runner ID or an ordered list of runner IDs");
  const ids = [...new Set((entries as string[]).map((id) => id.trim().toLowerCase()).filter(Boolean))];
  if (ids.length === 0) throw new Error("Specify at least one runner ID for --runtime");
  for (const id of ids) {
    if (!AGENT_RUNNER_ID_PATTERN.test(id)) throw new Error(`Invalid runner ID ${JSON.stringify(id)}; use lowercase letters, digits and hyphens, starting with a letter`);
  }
  return ids.length === 1 ? ids[0] : ids;
}

function formatRuntime(runtime: AgentConfig["runtime"]): string {
  return (Array.isArray(runtime) ? runtime.join(",") : runtime) || "Instance default";
}

/**
 * Formats an agent type for display.
 */
function formatType(type: string): string {
  const typeMap: Record<string, string> = {
    claude: "Claude",
    codex: "Codex",
    antigravity: "Antigravity",
    opencode: "OpenCode",
    vibe: "Mistral Vibe",
    grok: "Grok",
    pi: "Pi",
  };
  return typeMap[type?.toLowerCase()] || type;
}

/**
 * Truncates a string to a maximum length.
 */
function truncate(str: string | null | undefined, maxLen: number): string {
  if (!str) return "";
  if (str.length <= maxLen) return str;
  return str.substring(0, maxLen - 3) + "...";
}

/**
 * Displays a table of agents with clean formatting.
 */
function displayAgentsTable(agents: AgentConfig[]): void {
  const aliasWidth = Math.max(
    "Alias".length,
    ...agents.map((a) => a.alias.length)
  );
  const typeWidth = Math.max(
    "Type".length,
    ...agents.map((a) => formatType(a.type).length)
  );
  const enabledWidth = "Enabled".length;
  const runtimeWidth = Math.max("Runtime".length, ...agents.map((agent) => formatRuntime(agent.runtime).length));
  const defaultModelWidth = Math.max(
    "Default Model".length,
    ...agents.map((a) => truncate(a.defaultModel, 30).length)
  );
  const modelsWidth = Math.max(
    "Supported Models".length,
    ...agents.map((a) => truncate(a.supportedModels.join(", "), 40).length)
  );

  const header = [
    "Alias".padEnd(aliasWidth),
    "Type".padEnd(typeWidth),
    "Enabled".padEnd(enabledWidth),
    "Runtime".padEnd(runtimeWidth),
    "Default Model".padEnd(defaultModelWidth),
    "Supported Models".padEnd(modelsWidth),
  ].join("  ");

  console.log(header);
  console.log("-".repeat(header.length));

  for (const agent of agents) {
    const row = [
      agent.alias.padEnd(aliasWidth),
      formatType(agent.type).padEnd(typeWidth),
      (agent.enabled ? "Yes" : "No").padEnd(enabledWidth),
      formatRuntime(agent.runtime).padEnd(runtimeWidth),
      truncate(agent.defaultModel, 30).padEnd(defaultModelWidth),
      truncate(agent.supportedModels.join(", "), 40).padEnd(modelsWidth),
    ].join("  ");

    console.log(row);
  }
}

/**
 * Validates that the agent type is valid.
 */
function isValidAgentType(type: string): type is AgentType {
  return AGENT_TYPES.includes(type.toLowerCase() as AgentType);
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
 * Creates the `agent` command group.
 */
export function createAgentCommand(): Command {
  const agent = new Command("agent")
    .description("Manage AI agent configurations")
    .addHelpText("after", `
Examples:
  $ propr agent list                              # List all agents
  $ propr agent add my-claude -t claude -m ...    # Add an agent
  $ propr agent set my-claude --runtime flym4,docker # Change runner preference
  $ propr agent delete my-agent                   # Delete an agent
`);

  agent.addCommand(createAgentPoolCommand());

  // agent list
  agent
    .command("list")
    .description("List all configured AI agents with their models and status")
    .option("-j, --json", "Output as JSON for programmatic use")
    .addHelpText("after", `
Examples:
  $ propr agent list
  $ propr agent list --json
`)
    .action(async (options: { json?: boolean }) => {
      try {
        const result = await listAgents();

        // Never print env var values, even from a server that predates redaction.
        if (printOutput({ ...result, agents: redactAgentConfigsSecrets(result.agents ?? []) }, options.json ?? false)) {
          return;
        }

        console.log("Fetching agents...");

        if (result.agents.length === 0) {
          console.log("");
          console.log("No agents configured.");
          console.log("");
          console.log("To add an agent, use:");
          console.log("  propr agent add <alias> --type <type> --model <models>");
          console.log("");
          console.log("Example:");
          console.log("  propr agent add claude-prod --type claude --model claude-sonnet-5-5,claude-opus-5-5");
          return;
        }

        console.log("");
        displayAgentsTable(result.agents);

        console.log("");
        console.log(`Total: ${result.agents.length} agent(s)`);
      } catch (error) {
        if (error instanceof NetworkError) {
          console.error("Error: cannot reach the ProPR backend. Start the stack first: propr start");
        } else {
          presentApiError(error, {
            forbiddenMessage: "Error: Access denied. You do not have permission to view agents.",
            fallbackMessage: (message) => `Error listing agents: ${message}`,
          });
        }
        process.exit(1);
      }
    });

  // agent add
  agent
    .command("add")
    .addArgument(identifierArgument("[alias]"))
    .description("Add a new AI agent configuration for code implementation")
    .option("-t, --type <type>", `Agent type (${AGENT_TYPE_LIST})`)
    .option("-m, --model <models>", "Comma-separated list of supported models")
    .option("-d, --default-model <model>", "Default model to use (defaults to first model)")
    .option("--docker-image <image>", "Docker image for the agent")
    .option("--config-path <path>", "Host path to mount for configuration")
    .option("--runtime <ids>", "Runner ID or comma-separated fallback IDs in preference order (overrides --file runtime)", parseIdentifier)
    .option("--disabled", "Create the agent in disabled state")
    .option("-f, --file <path>", "Load agent configuration from JSON file (use '-' for stdin)")
    .option("-j, --json", "Output result as JSON")
    .addHelpText("after", `
Argument:
  alias    Unique identifier for the agent (required unless using --file)

Agent Types:
  claude       Anthropic Claude models
  codex        OpenAI Codex models
  antigravity  Antigravity models
  opencode     OpenCode models
  grok         Grok Build models
  vibe         Mistral Vibe models
  pi           Pi coding agent models (pi-<provider>/<model>)

JSON File Format:
  {
    "alias": "my-agent",
    "type": "claude",
    "models": ["claude-opus-5-5", "claude-fable-5-2"],
    "defaultModel": "claude-opus-5-5",
    "dockerImage": "optional-image",
    "configPath": "/optional/path",
    "runtime": ["flym4", "docker"],
    "enabled": true
  }

Examples:
  $ propr agent add my-claude -t claude -m claude-opus-5-5
  $ propr agent add opencode -t opencode -m opencode-big-pickle
  $ propr agent add pi -t pi -m pi-anthropic/claude-sonnet-5-5
  $ propr agent add prod-agent -t claude -m claude-opus-5-5,claude-fable-5-2 -d claude-opus-5-5
  $ propr agent add test-agent -t antigravity -m antigravity-gemini-4-hydrogen --disabled
  $ propr agent add --file agent-config.json
  $ cat config.json | propr agent add --file -
`)
    .action(
      async (
        aliasArg: string | undefined,
        options: {
          type?: string;
          model?: string;
          defaultModel?: string;
          dockerImage?: string;
          configPath?: string;
          runtime?: string;
          disabled?: boolean;
          file?: string;
          json?: boolean;
        }
      ) => {
        try {
          let alias: string;
          let type: string;
          let models: string[];
          let defaultModel: string | undefined;
          let dockerImage: string | undefined;
          let configPath: string | undefined;
          let enabled: boolean;
          let runtime: string | string[] | undefined;

          if (options.file) {
            try {
              const jsonConfig = await readJsonInput<{
                alias: string;
                type: string;
                models: string[];
                defaultModel?: string;
                dockerImage?: string;
                configPath?: string;
                runtime?: unknown;
                enabled?: boolean;
              }>(options.file);

              validateJsonFields(jsonConfig, ["alias", "type", "models"]);
              for (const key of Object.keys(jsonConfig)) {
                if (!AGENT_ADD_FILE_KEYS.has(key)) console.error(`Warning: Unknown agent configuration key ${JSON.stringify(key)} ignored`);
              }

              alias = requireNonBlankId(jsonConfig.alias, "Agent alias");
              type = jsonConfig.type.toLowerCase();
              models = jsonConfig.models;
              defaultModel = jsonConfig.defaultModel;
              dockerImage = jsonConfig.dockerImage;
              configPath = jsonConfig.configPath;
              enabled = jsonConfig.enabled !== false;
              if (jsonConfig.runtime !== undefined && options.runtime === undefined) runtime = parseRuntime(jsonConfig.runtime);
            } catch (error) {
              if (error instanceof JsonInputError) {
                console.error(`Error: ${error.message}`);
              } else {
                console.error(`Error reading JSON file: ${(error as Error).message}`);
              }
              process.exit(1);
            }
          } else {
            if (!aliasArg) {
              console.error("Error: Alias is required. Provide it as an argument or use --file.");
              process.exit(1);
            }
            if (!options.type) {
              console.error("Error: --type is required when not using --file");
              process.exit(1);
            }
            if (!options.model) {
              console.error("Error: --model is required when not using --file");
              process.exit(1);
            }

            alias = aliasArg;
            type = options.type.toLowerCase();
            models = options.model
              .split(",")
              .map((m) => m.trim())
              .filter((m) => m.length > 0);
            defaultModel = options.defaultModel;
            dockerImage = options.dockerImage;
            configPath = options.configPath;
            enabled = !options.disabled;
          }

          if (options.runtime !== undefined) runtime = parseRuntime(options.runtime);

          if (!isValidAgentType(type)) {
            console.error(
              `Error: Invalid agent type '${type}'. Must be one of: ${AGENT_TYPE_LIST}`
            );
            process.exit(1);
          }

          if (type === "pi") {
            // Pi provider ids are lowercase everywhere they are compared.
            models = models.map(normalizePiModelId);
            if (defaultModel) defaultModel = normalizePiModelId(defaultModel);
          }

          if (models.length === 0) {
            console.error("Error: At least one model must be specified");
            process.exit(1);
          }

          if (defaultModel && !models.includes(defaultModel)) {
            console.error(
              `Error: Default model '${defaultModel}' is not in the list of supported models`
            );
            process.exit(1);
          }

          if (!options.json) {
            console.log(`Adding agent '${alias}'...`);
          }

          const result = await addAgent({
            alias,
            type,
            models,
            defaultModel,
            dockerImage,
            configPath,
            enabled,
            runtime,
          });

          if (result.success) {
            if (printOutput({ ...result, agents: redactAgentConfigsSecrets(result.agents ?? []) }, options.json ?? false)) {
              return;
            }

            console.log("");
            console.log(`Agent '${alias}' added successfully!`);
            console.log("");
            console.log("Configuration:");
            console.log(`  Type:           ${formatType(type)}`);
            console.log(`  Enabled:        ${enabled ? "Yes" : "No"}`);
            console.log(`  Runtime:        ${formatRuntime(runtime)}`);
            console.log(`  Models:         ${models.join(", ")}`);
            console.log(`  Default Model:  ${defaultModel || models[0]}`);
            console.log("");
            console.log(`Total agents configured: ${result.agents.length}`);
          } else {
            console.error("Failed to add agent");
            process.exit(1);
          }
        } catch (error) {
          if (error instanceof NetworkError) {
            console.error("Error: cannot reach the ProPR backend. Start the stack first: propr start");
          } else if (
            error instanceof ApiError &&
            error.status !== 401 &&
            error.status !== 403 &&
            error.message.includes("already exists")
          ) {
            console.error(`Error: ${(error as Error).message}`);
          } else {
            presentApiError(error, {
              forbiddenMessage: "Error: Access denied. You do not have permission to add agents.",
              fallbackMessage: (message) => `Error adding agent: ${message}`,
            });
          }
          process.exit(1);
        }
      }
    );

  agent
    .command("set")
    .addArgument(identifierArgument("<alias>"))
    .description("Update a configured agent without replacing the agent list")
    .requiredOption("--runtime <ids>", "Runner ID or comma-separated fallback IDs in preference order", parseIdentifier)
    .option("-j, --json", "Output result as JSON")
    .action(async (alias: string, options: { runtime: string; json?: boolean }) => {
      try {
        const result = await setAgentRuntime(alias, parseRuntime(options.runtime));
        if (!result?.success || !result.runtime) throw new Error("The API did not confirm the agent runtime update");
        if (!printOutput({ success: result.success, alias: result.alias, runtime: result.runtime }, options.json ?? false)) {
          console.log(`Agent '${result.alias}' runtime: ${formatRuntime(result.runtime)}`);
        }
      } catch (error) {
        presentApiError(error, {
          forbiddenMessage: "Error: Access denied. You do not have permission to update agents.",
          fallbackMessage: (message) => `Error updating agent runtime: ${message}`,
        });
        process.exitCode = 1;
      }
    });

  // agent enable / disable
  const applyEnabled = async (alias: string, enabled: boolean): Promise<void> => {
    try {
      const result = await setAgentEnabled(alias, enabled);
      if (result.success) {
        console.log(`Agent '${alias}' ${enabled ? "enabled" : "disabled"}.`);
      } else {
        console.error(`Failed to ${enabled ? "enable" : "disable"} agent '${alias}'`);
        process.exit(1);
      }
    } catch (error) {
      if (error instanceof NetworkError) {
        console.error("Error: cannot reach the ProPR backend. Start the stack first: propr start");
      } else if (error instanceof NotFoundError || (error instanceof Error && error.message.includes("not found"))) {
        console.error(`Error: Agent '${alias}' not found`);
      } else {
        presentApiError(error, {
          forbiddenMessage: "Error: Access denied. You do not have permission to update agents.",
          fallbackMessage: (message) => `Error updating agent: ${message}`,
        });
      }
      process.exit(1);
    }
  };

  agent
    .command("enable")
    .addArgument(identifierArgument("<alias>"))
    .description("Enable an agent (requires the stack to be running)")
    .addHelpText("after", `
Example:
  $ propr agent enable claude-prod
`)
    .action(async (alias: string) => {
      await applyEnabled(alias, true);
    });

  agent
    .command("disable")
    .addArgument(identifierArgument("<alias>"))
    .description("Disable an agent (requires the stack to be running)")
    .addHelpText("after", `
Example:
  $ propr agent disable claude-prod
`)
    .action(async (alias: string) => {
      await applyEnabled(alias, false);
    });

  // agent delete
  agent
    .command("delete")
    .addArgument(identifierArgument("<alias>"))
    .description("Delete an AI agent configuration permanently")
    .option("-f, --force", "Skip confirmation prompt")
    .addHelpText("after", `
Argument:
  alias    The alias of the agent to delete

Examples:
  $ propr agent delete my-agent           # With confirmation
  $ propr agent delete my-agent --force   # Skip confirmation
`)
    .action(async (alias: string, options: { force?: boolean }) => {
      try {
        if (!options.force) {
          console.log(`About to delete agent: ${alias}`);
          console.log("");
          const confirmed = await confirm(
            "Are you sure you want to delete this agent?"
          );
          if (!confirmed) {
            console.log("Deletion cancelled.");
            return;
          }
        }

        console.log(`Deleting agent '${alias}'...`);

        const result = await deleteAgent(alias);

        if (result.success) {
          console.log("");
          console.log(`Agent '${alias}' deleted successfully!`);
          console.log(`Remaining agents: ${result.agents.length}`);
        } else {
          console.error("Failed to delete agent");
          process.exit(1);
        }
      } catch (error) {
        if (error instanceof NotFoundError) {
          console.error(`Error: Agent '${alias}' not found`);
        } else if (error instanceof NetworkError) {
          console.error("Error: cannot reach the ProPR backend. Start the stack first: propr start");
        } else {
          presentApiError(error, {
            forbiddenMessage: "Error: Access denied. You do not have permission to delete agents.",
            fallbackMessage: (message) => `Error deleting agent: ${message}`,
          });
        }
        process.exit(1);
      }
    });

  // agent login
  agent
    .command("login [type]")
    .description("Authenticate an agent by logging in through its Docker image (writes host credentials)")
    .option("--root <dir>", "Stack root directory (where .env/data/logs/repos live)")
    .option("--provider <provider>", `Provider to sign in to (pi only, default ${DEFAULT_PI_LOGIN_PROVIDER})`)
    .option("--api-key", "Save a provider API key instead of signing in with an account (pi only)")
    .addHelpText("after", `
Logs in using the agent's own pinned CLI inside its image, with the credential
directory mounted — so the credentials match exactly what runs jobs (no host
install or host/image version drift). Useful after a failed image check.

Pi signs in to one provider per login (\`pi auth login <provider> --no-browser\`):
a device code, or a URL to open and the redirect URL to paste back. Providers
that only take an API key (e.g. google) always use --api-key. Run it once per
provider your Pi models use.

Antigravity: the container has no OS keyring, so agy saves a file token
(~/.gemini/antigravity-cli/antigravity-oauth-token) that tasks can read, even
when your desktop agy login lives in the keyring. To reuse a host login instead,
sign in once with \`AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1 agy\`.

Examples:
  $ propr agent login antigravity
  $ propr agent login opencode
  $ propr agent login pi --provider openai-codex
  $ propr agent login pi --provider openrouter --api-key
`)
    .action(async (type: string | undefined, options: { root?: string; provider?: string; apiKey?: boolean }) => {
      try {
        const available = loginableAgents();
        if (!type) {
          console.log("Usage: propr agent login <type>");
          console.log(`Agents with interactive login: ${available.join(", ")}`);
          return;
        }
        if (!process.stdin.isTTY || !process.stdout.isTTY) {
          console.error("Error: propr agent login requires an interactive terminal because Docker login runs with -it.");
          process.exit(1);
        }

        const configManager = await createConfigManager();
        const { orch, cfg } = await getHostConfig({ configManager, root: options.root });

        const tmp = mkdtempSync(join(tmpdir(), "propr-login-"));
        const workspaceDir = join(tmp, "workspace");
        mkdirSync(workspaceDir, { recursive: true });
        try {
          const loginType = type.toLowerCase();
          const { plan, error } = planAgentLogin(loginType, cfg, workspaceDir, orch.validateDockerBindPath, {
            ...(options.provider ? { provider: options.provider } : {}),
            ...(options.apiKey ? { apiKey: true } : {}),
          });
          if (error || !plan) {
            console.error(`Error: ${error ?? "could not plan login"}`);
            if (available.length > 0) console.error(`Agents with interactive login: ${available.join(", ")}`);
            process.exit(1);
          }

          if (!localImagePresent(orch, plan.image)) {
            console.error(`Image ${plan.image} is not present locally. Pull it first: propr images pull`);
            process.exit(1);
          }

          mkdirSync(plan.hostDir, { recursive: true, mode: 0o700 });
          console.log(`Logging in to ${loginType} via ${plan.image}`);
          console.log(`Credentials will be written to ${plan.hostDir}`);
          console.log("");
          const res = spawnSync("docker", plan.dockerArgs, { stdio: "inherit" });
          if (res.status === 0) {
            console.log("");
            console.log(`${loginType} login finished. Verify with: propr check agents --agents ${loginType}`);
          } else {
            console.error(`\n${loginType} login exited with code ${res.status ?? "?"}.`);
            process.exit(1);
          }
        } finally {
          rmSync(tmp, { recursive: true, force: true });
        }
      } catch (error) {
        console.error(`Error during agent login: ${(error as Error).message}`);
        process.exit(1);
      }
    });

  return agent;
}
