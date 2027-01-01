/**
 * System Settings Commands
 *
 * CLI commands for managing system settings using the ProPR backend.
 * Provides the `setting` command group with `get` and `update` subcommands.
 */

import { Command } from "commander";
import { DASHBOARD_AI_ACTIVITY_AVAILABLE } from "@propr/shared";
import {
  getSettings,
  updateSetting,
  getConfigValue,
  updateConfigValue,
  triggerSummarizationReindexAll,
  isValidSettingKey,
  parseSettingValue,
  parseStringList,
  VALID_SETTING_KEYS,
  NAMED_CONFIG_ENDPOINTS,
  SystemSettings,
  SettingKey,
  NamedConfigEndpoint,
  UpdateSettingsResponse,
} from "../api/index.js";
import {
  printOutput,
} from "../utils/index.js";
import { classifyApiError, presentApiError } from "../utils/apiErrorPresentation.js";

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** One value inside an array or object row: nested containers stay readable as JSON. */
function formatNestedValue(value: unknown): string {
  if (value === null || value === undefined) return "null";
  if (typeof value === "object") return JSON.stringify(value);
  return String(value);
}

/**
 * Formats a setting value for display. Object-valued rows (for example
 * agent_watchdog_effective) are rendered as compact `key=value` pairs.
 */
export function formatValue(value: unknown): string {
  if (Array.isArray(value)) {
    if (value.length === 0) {
      return "(empty)";
    }
    return value.map(formatNestedValue).join(", ");
  }
  if (isPlainObject(value)) {
    const entries = Object.entries(value);
    if (entries.length === 0) {
      return "(empty)";
    }
    return entries.map(([key, item]) => `${key}=${formatNestedValue(item)}`).join(", ");
  }
  if (value === null || value === undefined || value === "") {
    return "(not set)";
  }
  return String(value);
}

/**
 * Gets a human-readable description for a setting key.
 */
function getSettingDescription(key: SettingKey): string {
  const descriptions: Record<SettingKey, string> = {
    usage_tips_enabled: "Show daily documentation tips on the dashboard",
    default_agent_alias: "Alias of the default implementation agent",
    worker_concurrency: "Number of concurrent workers for processing tasks",
    max_provider_replacements: "Replacement attempts after transient provider failures (0 disables)",
    github_user_whitelist: "GitHub usernames allowed to use the system",
    analysis_model_fast: "Used by /review to gather repository context before the review",
    planner_context_model: "Model for planner context generation",
    planner_generation_model: "Model for planner generation",
    clean_branch_update_mode: "Automatically update cleanly behind PR branches: off (default), failing_or_active or all_open",
    auto_resolve_merge_conflicts: "Automatically resolve merge conflicts",
    auto_resolve_merge_conflicts_max_attempts: "Maximum automatic merge-conflict resolution attempts per PR in 24h (1-50, default 3)",
    dashboard_summary_enabled: DASHBOARD_AI_ACTIVITY_AVAILABLE
      ? "Experimental: enable AI-generated dashboard activity summaries (off by default)"
      : "Paused in this release. Saves the preference only; no summaries or LLM calls.",
    ultrafix_independent: "Pin independent reviewer and fixer models for Ultrafix by default",
    followup_requires_assignment: "Only users assigned to a task may start follow-ups on it (no effect on unassigned tasks)",
    review_status_check_enabled: "Publish each review result as a `ProPR review` check run or commit status on the reviewed commit (on by default)",
    epic_tracking_issue_enabled: "Starting an epic plan creates a GitHub tracking issue whose sub-issues are the plan's issues; closed when the plan lands (off by default)",
    plan_dependency_links_readback: "Graph epics read the GitHub \"blocked by\" links of unstarted issues at start, resume and retry, and schedule by them (on by default)",
    model_reasoning_level: "Reasoning level for GPT and Claude agents (empty = agent default)",
    pr_review_model: "Model for full PR reviews",
    pr_review_use_panel: "Use the configured multi-agent review panel for plain /review commands (true/false, default false)",
    pr_review_prompt: "Override for the PR review prompt guidance (empty = built-in default)",
    pr_review_context_enabled: "Gather related unchanged code before PR reviews",
    pr_review_context_model: "Model for read-only PR review context scouting",
    pr_review_max_context_tokens: "Legacy absolute PR review input token cap (0 = none; lower of cap and budget applies)",
    pr_review_context_budget_percent: "Review context budget: % of each reviewer's safe input capacity (10-100, steps of 10)",
    epic_review_sub_pr_coverage: "Credit independently reviewed sub-PRs when checking a complete epic: on (default) or off",
    pr_review_repository_access: "Read-only checkout of the reviewed head for reviewers: off, partial (only when files were omitted) or always",
    ultrafix_escalation_enabled: 'Enable automatic Ultrafix reasoning and model escalation (true/false)',
    ultrafix_escalation_models: 'Ordered escalation models as a comma-separated list or JSON array of model IDs or agent:model pairs',
    ultrafix_escalation_patience: 'Stalled reviews before each escalation step (positive integer)',
    ultrafix_escalation_max_reasoning_levels: 'Maximum reasoning increases per model (0 for direct model handoff)',
    ultrafix_review_panel_size: 'Distinct reviewers per Ultrafix review cycle (1-5, default 1)',
    planner_peer_review_enabled: 'Enable plan peer review',
    planner_peer_review_models: 'Plan reviewer models',
    planner_peer_review_panel_size: 'Reviewers per plan',
    planner_peer_review_max_cycles: 'Maximum plan review cycles',
    ultrafix_review_models: 'Optional reviewer pool as a JSON array of model IDs or agent:model pairs (empty expands pr_review_model Synthetic pool)',
    ultrafix_review_exclude_author: 'Exclude the PR authoring model/provider when picking multi-agent Ultrafix reviewers (true/false, default true)',
    ultrafix_rating_goal: "Target quality rating for ultrafix cycles",
    ultrafix_max_cycles: "Maximum number of ultrafix cycles",
    ultrafix_pause_seconds: "Pause duration between ultrafix cycles",
    ultrafix_stall_limit: "Ultrafix reviews without a better score before the loop stops as stalled (0 = off, default 4)",
    ultrafix_validation: "When ultrafix loops validate findings before a fix: off, static or on_stall (default on_stall)",
    default_max_cost_usd: "Default per-run spend cap in USD (0 = no cap; task override and workflow.yml take precedence)",
    default_max_plan_cost_usd: "Default plan spend ceiling in USD for plans without their own maxPlanCostUsd (0 = none); a plan that reaches it pauses",
    plan_unattended_max_issues: "Largest plan an epic or auto-merge start accepts without acknowledging the preflight (0 = no limit, default 25)",
    ultrafix_ci_wait_timeout_ms: "Milliseconds an Ultrafix review waits for blocking CI before stopping (default 7200000)",
    goal_question_max_wait_ms: "Milliseconds a Claude goal question waits for an operator answer (default 86400000; bounded by the agent timeout)",
    agent_run_usage_pause_percent: "Defer or skip unattended agent runs at or above this % of provider subscription usage (50-100, default 90)",
    automation_unproductive_run_threshold: "Consecutive unproductive scheduled automation runs before the owner is notified (1-50, default 3)",
    agent_stall_timeout_ms: "Stop an agent run silent this long, in ms (0 disables; \"default\" = env AGENT_STALL_TIMEOUT_MS)",
    agent_tool_stall_timeout_ms: "Silence allowed while a tool call runs, in ms (0 disables; \"default\" = env AGENT_TOOL_STALL_TIMEOUT_MS)",
    agent_degenerate_output_limit: "Consecutive whitespace-only deltas that stop a run (0 disables; \"default\" = env AGENT_DEGENERATE_OUTPUT_LIMIT)",
    agent_network_mode: "Agent container network: open or restricted (\"default\" = env AGENT_NETWORK_MODE)",
    agent_network_mode_enforced: "With restricted mode, stop repositories choosing open (true/false; \"default\" = env AGENT_NETWORK_MODE_ENFORCED)",
    agent_network_allow: "Comma-separated hosts every restricted run may reach (\"default\" = env AGENT_NETWORK_ALLOW)",
    agent_network_ignore_repository_allow: "With enforced restricted mode, ignore hosts repositories add in network.allow (true/false; \"default\" = env AGENT_NETWORK_IGNORE_REPOSITORY_ALLOW)",
    token_outlier_multiplier: "Alert when a run uses more than this multiple of its baseline median tokens (1.5-100, default 4)",
    token_outlier_min_tokens: "Runs at or below this many total tokens never raise a token alert (default 500000)",
    token_outlier_baseline_runs: "Successful runs (same repository, model and execution type) in the baseline median (8-200, default 20)",
    token_outlier_pause_alerts: "Skip a repository's scheduled automations after this many token alerts in the window (0 = off)",
    token_outlier_pause_window_hours: "Hours over which token alerts count toward the automation pause (1-720, default 24)",
  };
  return descriptions[key];
}

function formatSettingKeysHelp(): string {
  return VALID_SETTING_KEYS
    .map((key) => `  ${key.padEnd(32)} ${getSettingDescription(key)}`)
    .join("\n");
}

function printValidSettingKeys(includeDescriptions = false): void {
  console.log("Valid setting keys:");
  for (const validKey of VALID_SETTING_KEYS) {
    const description = includeDescriptions ? `: ${getSettingDescription(validKey)}` : "";
    console.log(`  - ${validKey}${description}`);
  }
}

const EXTRA_CONFIG_ENDPOINTS = {
  "pr-label": {
    endpoint: NAMED_CONFIG_ENDPOINTS.prLabel,
    field: "pr_label",
    description: "GitHub label applied to ProPR-created PRs",
    type: "string",
  },
  "ai-primary-tag": {
    endpoint: NAMED_CONFIG_ENDPOINTS.aiPrimaryTag,
    field: "ai_primary_tag",
    description: "Primary AI tag used for issue/PR processing",
    type: "string",
  },
  "primary-processing-labels": {
    endpoint: NAMED_CONFIG_ENDPOINTS.primaryProcessingLabels,
    field: "primary_processing_labels",
    description: "Labels that enable processing on existing PRs",
    type: "array",
  },
  "followup-ignore-keywords": {
    endpoint: NAMED_CONFIG_ENDPOINTS.followupIgnoreKeywords,
    field: "followup_ignore_keywords",
    description: "Keywords that suppress PR follow-up processing",
    type: "array",
  },
  "followup-keywords": {
    endpoint: NAMED_CONFIG_ENDPOINTS.followupKeywords,
    field: "followup_keywords",
    description: "Keywords that trigger PR follow-up processing",
    type: "array",
  },
} as const;

type ExtraConfigKey = keyof typeof EXTRA_CONFIG_ENDPOINTS;
type ExtraConfigGetter = (endpoint: NamedConfigEndpoint) => Promise<Record<string, unknown>>;
type DisplaySettings = Record<string, unknown>;

function isExtraConfigKey(key: string): key is ExtraConfigKey {
  return Object.prototype.hasOwnProperty.call(EXTRA_CONFIG_ENDPOINTS, key);
}

function formatExtraConfigKeysHelp(): string {
  return Object.entries(EXTRA_CONFIG_ENDPOINTS)
    .map(([key, config]) => `  ${key.padEnd(32)} ${config.description}`)
    .join("\n");
}

export function parseExtraConfigValue(key: ExtraConfigKey, value: string): string | string[] {
  const config = EXTRA_CONFIG_ENDPOINTS[key];
  if (config.type === "array") {
    return parseStringList(value);
  }
  const trimmed = value.trim();
  if (!trimmed) {
    throw new Error(`Setting "${key}" requires a non-empty value.`);
  }
  return trimmed;
}

export function isSuccessfulExtraConfigUpdate(result: unknown): boolean {
  return !(
    result &&
    typeof result === "object" &&
    !Array.isArray(result) &&
    (result as { success?: unknown }).success === false
  );
}

export async function getExtraConfigSetting(
  key: ExtraConfigKey,
  getter: ExtraConfigGetter = getConfigValue
): Promise<unknown> {
  const config = EXTRA_CONFIG_ENDPOINTS[key];
  const result = await getter(config.endpoint);
  return result[config.field];
}

export async function getAllDisplaySettings(
  settings: SystemSettings,
  getter: ExtraConfigGetter = getConfigValue
): Promise<{ settings: DisplaySettings; errors: string[] }> {
  const extras = await Promise.allSettled(
    (Object.keys(EXTRA_CONFIG_ENDPOINTS) as ExtraConfigKey[]).map(async (key) => [
      key,
      await getExtraConfigSetting(key, getter),
    ] as const)
  );
  const { auto_followup_score_threshold: _retiredThreshold, ...currentSettings } = settings;
  const displaySettings: DisplaySettings = {
    ...currentSettings,
    ...Object.fromEntries(
      extras
        .filter((result): result is PromiseFulfilledResult<readonly [ExtraConfigKey, unknown]> => result.status === "fulfilled")
        .map((result) => result.value)
    ),
  };
  const errors = extras
    .map((result, index) => ({ result, key: (Object.keys(EXTRA_CONFIG_ENDPOINTS) as ExtraConfigKey[])[index] }))
    .filter((item): item is { result: PromiseRejectedResult; key: ExtraConfigKey } => item.result.status === "rejected")
    .map(({ key, result }) => `${key}: ${result.reason instanceof Error ? result.reason.message : String(result.reason)}`);
  return { settings: displaySettings, errors };
}

function printAllValidKeys(includeDescriptions = false): void {
  printValidSettingKeys(includeDescriptions);
  console.log("Additional config keys:");
  for (const [key, config] of Object.entries(EXTRA_CONFIG_ENDPOINTS)) {
    console.log(`  - ${key}${includeDescriptions ? `: ${config.description}` : ""}`);
  }
}

/**
 * Displays all settings in a formatted table.
 */
function displaySettingsTable(settings: DisplaySettings): void {
  const keys = Object.keys(settings);
  const keyWidth = Math.max("Setting".length, ...keys.map((k) => k.length));
  const valueWidth = Math.max(
    "Value".length,
    ...keys.map((k) => formatValue(settings[k]).length)
  );

  const header = [
    "Setting".padEnd(keyWidth),
    "Value".padEnd(valueWidth),
  ].join("  ");

  console.log(header);
  console.log("-".repeat(header.length));

  for (const key of keys) {
    const value = settings[key];
    const row = [
      key.padEnd(keyWidth),
      formatValue(value).padEnd(valueWidth),
    ].join("  ");

    console.log(row);
  }
}

/**
 * Displays detailed information about a single setting.
 */
function displaySettingDetail(key: string, value: unknown, description: string): void {
  console.log("");
  console.log("=".repeat(50));
  console.log(`Setting: ${key}`);
  console.log("=".repeat(50));
  console.log("");
  console.log(`Description: ${description}`);
  console.log(`Value:       ${formatValue(value)}`);
  console.log("");
}

/**
 * Creates the `setting` command group.
 */
export function createSettingCommand(): Command {
  const setting = new Command("setting")
    .description("Manage system settings")
    .addHelpText("after", `
Examples:
  $ propr setting get                                    # Show all settings
  $ propr setting get -k worker_concurrency              # Show specific setting
  $ propr setting get -k followup-keywords               # Show label/keyword setting
  $ propr setting update worker_concurrency 10           # Update a setting
  $ propr setting reindex-summaries                      # Reindex all summaries
`);

  // setting get
  setting
    .command("get")
    .description("View current system settings for ProPR backend")
    .option("-k, --key <key>", "Show only a specific setting key")
    .option("-j, --json", "Output settings as JSON")
    .addHelpText("after", `
Valid Setting Keys:
${formatSettingKeysHelp()}
${formatExtraConfigKeysHelp()}

Examples:
  $ propr setting get                                 # Show all settings
  $ propr setting get -k worker_concurrency           # Show specific setting
  $ propr setting get --json                          # Output as JSON
`)
    .action(
      async (options: { key?: string; json?: boolean }) => {
        try {
          if (options.key && isExtraConfigKey(options.key)) {
            const value = await getExtraConfigSetting(options.key);
            if (options.json) {
              printOutput({ [options.key]: value }, true);
            } else {
              displaySettingDetail(options.key, value, EXTRA_CONFIG_ENDPOINTS[options.key].description);
            }
            return;
          }

          if (options.key) {
            if (!isValidSettingKey(options.key)) {
              console.error(`Error: Invalid setting key: ${options.key}`);
              console.log("");
              printAllValidKeys();
              process.exit(1);
            }
            const settings = await getSettings();
            if (options.json) {
              printOutput({ [options.key]: settings[options.key] }, true);
            } else {
              displaySettingDetail(options.key, settings[options.key], getSettingDescription(options.key));
            }
            return;
          }

          const settings = await getSettings();
          const { settings: displaySettings, errors: warnings } = await getAllDisplaySettings(settings);

          if (options.json) {
            printOutput(
              warnings.length > 0
                ? { ...displaySettings, extraConfigErrors: warnings }
                : displaySettings,
              true
            );
            return;
          }

          console.log("");
          displaySettingsTable(displaySettings);
          for (const warning of warnings) {
            console.warn(`Warning: Could not fetch extra config setting ${warning}`);
          }
          console.log("");
          console.log(`Total: ${Object.keys(displaySettings).length} setting(s)`);
        } catch (error) {
          presentApiError(error, {
            forbiddenMessage: "Error: Access denied. You do not have permission to view settings.",
            fallbackMessage: (message) => `Error fetching settings: ${message}`,
          });
          process.exit(1);
        }
      }
    );

  // setting update
  setting
    .command("update <key> <value>")
    .description("Update a system setting")
    .addHelpText(
      "after",
      `
Valid setting keys:
${formatSettingKeysHelp()}
${formatExtraConfigKeysHelp()}

Examples:
  $ propr setting update worker_concurrency 10
  $ propr setting update github_user_whitelist "user1,user2,user3"
  $ propr setting update followup-keywords "!propr,propr"
  $ propr setting update analysis_model_fast claude-haiku-5-5
`
    )
    .action(async (key: string, value: string) => {
      try {
        if (!isValidSettingKey(key) && !isExtraConfigKey(key)) {
          console.error(`Error: Invalid setting key: ${key}`);
          console.log("");
          printAllValidKeys(true);
          process.exit(1);
        }

        let parsedValue: number | string | string[] | boolean | null;
        try {
          parsedValue = isExtraConfigKey(key) ? parseExtraConfigValue(key, value) : parseSettingValue(key, value);
        } catch (parseError) {
          console.error(`Error: ${(parseError as Error).message}`);
          process.exit(1);
        }

        console.log(`Updating setting: ${key}...`);

        const result = isExtraConfigKey(key)
          ? await updateConfigValue(
              EXTRA_CONFIG_ENDPOINTS[key].endpoint,
              { [EXTRA_CONFIG_ENDPOINTS[key].field]: parsedValue }
            )
          : await updateSetting(key, parsedValue);

        const updateSucceeded = isExtraConfigKey(key)
          ? isSuccessfulExtraConfigUpdate(result)
          : result.success !== false;

        if (updateSucceeded) {
          console.log("");
          console.log(`Successfully updated setting: ${key}`);
          console.log(`  New value: ${formatValue(parsedValue)}`);
          const warnings = isExtraConfigKey(key)
            ? []
            : (result as UpdateSettingsResponse).warnings ?? [];
          for (const warning of warnings) {
            console.warn(`Warning: ${warning}`);
          }
        } else {
          console.error("Failed to update setting.");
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
            forbiddenMessage: "Error: Access denied. You do not have permission to update settings.",
            fallbackMessage: `Error updating setting: ${errorMessage}`,
          });
        } else if (
          classification.status === 400 ||
          (classification.status === undefined && errorMessage.includes("400"))
        ) {
          console.error(`Error: Invalid value for setting "${key}".`);
          if (isValidSettingKey(key)) {
            console.log("");
            console.log(`Description: ${getSettingDescription(key)}`);
          }
        } else if (
          classification.status === 409 ||
          (classification.status === undefined && errorMessage.includes("409"))
        ) {
          console.error(
            "Error: Configuration is being updated. Please try again."
          );
        } else {
          presentApiError(error, {
            forbiddenMessage: "Error: Access denied. You do not have permission to update settings.",
            fallbackMessage: `Error updating setting: ${errorMessage}`,
          });
        }
        process.exit(1);
      }
    });

  setting
    .command("reindex-summaries")
    .description("Trigger summarization reindexing for all configured repositories")
    .option("--ignore-cooldown", "Queue work even when repositories are in summarization cooldown")
    .option("-j, --json", "Output response as JSON")
    .action(async (options: { ignoreCooldown?: boolean; json?: boolean }) => {
      try {
        const result = await triggerSummarizationReindexAll(options.ignoreCooldown ?? false);
        if (printOutput(result, options.json ?? false)) {
          return;
        }
        console.log(`Queued repositories: ${result.repositoriesQueued}`);
        console.log(`Skipped by cooldown: ${result.repositoriesSkippedCooldown}`);
        console.log(`Already queued: ${result.repositoriesSkippedAlreadyQueued}`);
        console.log(`Failed clone: ${result.repositoriesFailedClone}`);
      } catch (error) {
        presentApiError(error, {
          forbiddenMessage: "Error: Access denied. You do not have permission to trigger summarization reindexing.",
          fallbackMessage: (message) => `Error triggering summarization reindex: ${message}`,
        });
        process.exit(1);
      }
    });

  return setting;
}
