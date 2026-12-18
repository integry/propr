import assert from "node:assert/strict";
import { test } from "node:test";
import { DASHBOARD_AI_ACTIVITY_AVAILABLE } from "@propr/shared";
import {
  createSettingCommand,
  formatValue,
  getAllDisplaySettings,
  getExtraConfigSetting,
  isSuccessfulExtraConfigUpdate,
  parseExtraConfigValue,
} from "./settingCommands.js";
import type { SystemSettings } from "../api/settings.js";

const SETTINGS: SystemSettings = {
  usage_tips_enabled: true,
  default_agent_alias: "codex",
  worker_concurrency: 2,
  github_user_whitelist: ["octocat"],
  analysis_model_fast: "fast-model",
  planner_context_model: "context-model",
  planner_generation_model: "generation-model",
  auto_followup_score_threshold: 7,
  auto_resolve_merge_conflicts: true,
  dashboard_summary_enabled: false,
  followup_requires_assignment: false,
  model_reasoning_level: "",
  pr_review_model: "",
  pr_review_prompt: "",
  pr_review_context_enabled: true,
  pr_review_context_model: "",
  pr_review_max_context_tokens: 0,
  pr_review_context_budget_percent: 100,
  epic_review_sub_pr_coverage: "on",
  pr_review_repository_access: "off",
  ultrafix_rating_goal: 8,
  ultrafix_max_cycles: 3,
  ultrafix_pause_seconds: 5,
  ultrafix_stall_limit: 4,
  ultrafix_ci_wait_timeout_ms: 7_200_000,
  ultrafix_escalation_enabled: false,
  ultrafix_escalation_models: [],
  ultrafix_escalation_patience: 3,
  ultrafix_escalation_max_reasoning_levels: 2,
};

test("Dashboard summary setting help describes only the saved preference while paused", () => {
  for (const name of ["get", "update"]) {
    const command = createSettingCommand().commands.find(subcommand => subcommand.name() === name);
    assert.ok(command);
    let output = "";
    command.configureOutput({ writeOut: text => { output += text; } }).outputHelp();
    const line = output.split("\n").find(row => row.includes("dashboard_summary_enabled"));
    assert.ok(line);
    const description = line.trim().slice("dashboard_summary_enabled".length).trim();
    assert.equal(description, DASHBOARD_AI_ACTIVITY_AVAILABLE
      ? "Experimental: enable AI-generated dashboard activity summaries (off by default)"
      : "Paused in this release. Saves the preference only; no summaries or LLM calls.");
  }
});

test("getExtraConfigSetting reads only the requested extra config endpoint", async () => {
  const endpoints: string[] = [];
  const value = await getExtraConfigSetting("followup-keywords", async (endpoint) => {
    endpoints.push(endpoint);
    return { followup_keywords: ["/fix", "/ultrafix"] };
  });

  assert.deepEqual(value, ["/fix", "/ultrafix"]);
  assert.deepEqual(endpoints, ["/api/config/followup-keywords"]);
});

test("getAllDisplaySettings includes label and keyword config values", async () => {
  const responses: Record<string, Record<string, unknown>> = {
    "/api/config/pr-label": { pr_label: "propr" },
    "/api/config/ai-primary-tag": { ai_primary_tag: "ai" },
    "/api/config/primary-processing-labels": { primary_processing_labels: ["propr", "ai"] },
    "/api/config/followup-keywords": { followup_keywords: ["/fix", "/ultrafix"] },
    "/api/config/followup-ignore-keywords": { followup_ignore_keywords: ["/skip"] },
  };

  const { settings: displaySettings, errors } = await getAllDisplaySettings(SETTINGS, async (endpoint) => responses[endpoint]);

  assert.equal(displaySettings.worker_concurrency, 2);
  assert.equal(displaySettings.epic_review_sub_pr_coverage, "on");
  assert.ok(!('auto_followup_score_threshold' in displaySettings));
  assert.equal(displaySettings["pr-label"], "propr");
  assert.equal(displaySettings["ai-primary-tag"], "ai");
  assert.deepEqual(displaySettings["primary-processing-labels"], ["propr", "ai"]);
  assert.deepEqual(displaySettings["followup-keywords"], ["/fix", "/ultrafix"]);
  assert.deepEqual(displaySettings["followup-ignore-keywords"], ["/skip"]);
  assert.deepEqual(errors, []);
});

test("getAllDisplaySettings keeps system settings when an extra config endpoint fails", async () => {
  const { settings: displaySettings, errors } = await getAllDisplaySettings(SETTINGS, async (endpoint) => {
    if (endpoint === "/api/config/followup-keywords") {
      throw new Error("backend unavailable");
    }
    const responses: Record<string, Record<string, unknown>> = {
      "/api/config/pr-label": { pr_label: "propr" },
      "/api/config/ai-primary-tag": { ai_primary_tag: "ai" },
      "/api/config/primary-processing-labels": { primary_processing_labels: ["propr", "ai"] },
      "/api/config/followup-ignore-keywords": { followup_ignore_keywords: ["/skip"] },
    };
    return responses[endpoint] ?? {};
  });

  assert.equal(displaySettings.worker_concurrency, 2);
  assert.equal(displaySettings.epic_review_sub_pr_coverage, "on");
  assert.ok(!('auto_followup_score_threshold' in displaySettings));
  assert.equal(displaySettings["pr-label"], "propr");
  assert.equal(displaySettings["followup-keywords"], undefined);
  assert.deepEqual(displaySettings["followup-ignore-keywords"], ["/skip"]);
  assert.deepEqual(errors, ["followup-keywords: backend unavailable"]);
});

test("parseExtraConfigValue allows empty arrays so list settings can be cleared", () => {
  assert.deepEqual(parseExtraConfigValue("followup-keywords", ","), []);
  assert.deepEqual(parseExtraConfigValue("followup-keywords", "/fix, /ultrafix"), ["/fix", "/ultrafix"]);
});

test("parseExtraConfigValue rejects empty string settings", () => {
  assert.throws(
    () => parseExtraConfigValue("pr-label", "   "),
    /requires a non-empty value/
  );
  assert.equal(parseExtraConfigValue("pr-label", " propr "), "propr");
});

test("extra config update success only fails on an explicit unsuccessful backend response", () => {
  assert.equal(isSuccessfulExtraConfigUpdate({ success: true, pr_label: "propr" }), true);
  assert.equal(isSuccessfulExtraConfigUpdate({ success: false }), false);
  assert.equal(isSuccessfulExtraConfigUpdate({ pr_label: "propr" }), true);
  assert.equal(isSuccessfulExtraConfigUpdate(null), true);
});

test("formatValue renders object-valued settings as compact key=value pairs", () => {
  assert.equal(
    formatValue({ agent_stall_timeout_ms: 600000, agent_tool_stall_timeout_ms: 1800000, agent_degenerate_output_limit: 0 }),
    "agent_stall_timeout_ms=600000, agent_tool_stall_timeout_ms=1800000, agent_degenerate_output_limit=0",
  );
  assert.equal(formatValue({ mode: "restricted", allow: ["a.example", "b.example"], enforced: null }), 'mode=restricted, allow=["a.example","b.example"], enforced=null');
  assert.equal(formatValue({ auto_followup_score_threshold: "Retired" }), "auto_followup_score_threshold=Retired");
  assert.equal(formatValue({}), "(empty)");
  assert.equal(formatValue([{ id: 1 }]), '{"id":1}');
  assert.equal(formatValue(["a", "b"]), "a, b");
  for (const value of [
    { agent_stall_timeout_ms: 1 },
    { mode: "open", nested: { deeper: true } },
  ]) assert.doesNotMatch(formatValue(value), /\[object Object\]/);
});
