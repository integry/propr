import assert from "node:assert/strict";
import { test } from "node:test";
import type { ApiClient } from "./client.js";
import { abortPlan, deletePlan, finalizePlan, generatePlan, getPlan, listPlanIssues } from "./plans.js";
import { getAutomation, getAutomationRun, triggerAutomationRun } from "./automations.js";
import { getGoalDetail } from "./goals.js";
import { getTaskStatus } from "./implement.js";
import { deleteTask, followupTask, stopTask } from "./tasks.js";
import { getPlugin, pluginPath } from "./plugins.js";
import { runnerPath, setRunnerLimit } from "./runners.js";
import { deleteCategory, deleteTodo, getTodo, updateCategory, updateTodo } from "./todos.js";
import { addAgent, checkAgentHealth, deleteAgent, setAgentEnabled, setAgentRuntime } from "./agents.js";
import { enrollRelayToken, listRelayTokens, revokeRelayToken } from "./relay.js";
import { listRepositoryEvents, waitRepositoryEvents } from "./repositoryEvents.js";
import { deleteSyntheticAgent } from "./syntheticPools.js";
import { encodeId, requireNonBlankId } from "../utils/identifiers.js";

/** A fake client records every call; it never creates a network transport. */
function noRequests() {
  const calls: string[] = [];
  const request = (path: string) => { calls.push(path); throw new Error("Unexpected request"); };
  const client = { get: request, post: request, put: request, patch: request, delete: request, request } as unknown as ApiClient;
  return { calls, client };
}

test("individual API wrappers reject empty and blank IDs without touching the fake client", async () => {
  const { calls, client } = noRequests();
  const options = { client };
  const callsWithId: Array<(id: string) => Promise<unknown>> = [
    id => getPlan(id, client), id => deletePlan(id, client), id => listPlanIssues(id, client),
    id => abortPlan(id, client), id => generatePlan(id, {}, client), id => finalizePlan(id, client),
    id => getAutomation(id, options), id => getAutomationRun(id, options),
    id => triggerAutomationRun(id, { idempotencyKey: "fixture-key" }, options),
    id => getGoalDetail(id, options), id => getTaskStatus(id, client), id => stopTask(id, client),
    id => deleteTask(id, true, client), id => followupTask(id, "message", client),
    id => getPlugin(id, options), id => setRunnerLimit(id, 1, options),
    id => getTodo(id, client), id => updateTodo(id, { isCompleted: true }, client), id => deleteTodo(id, client),
    id => updateCategory(id, { name: "renamed" }, client), id => deleteCategory(id, client),
    id => addAgent({ alias: id, type: "codex", models: ["fixture-model"] }, client),
    id => listRepositoryEvents({ repository: "acme/app", planId: id }, options),
    id => waitRepositoryEvents({ repository: "acme/app", planId: id, timeoutSeconds: 0 }, options),
    id => deleteAgent(id, client), id => setAgentEnabled(id, true, client), id => setAgentRuntime(id, "local", client),
    id => checkAgentHealth(id, client), id => deleteSyntheticAgent(id, client),
  ];
  for (const call of callsWithId) for (const id of ["", " \t "]) {
    await assert.rejects(() => call(id), /must not be empty or whitespace-only/);
    assert.deepEqual(calls, []);
  }
  for (const blank of ["", " \t ", "\u00a0\u2003"]) {
    assert.throws(() => pluginPath(blank), /must not be empty or whitespace-only/);
    assert.throws(() => runnerPath(blank, "limit"), /must not be empty or whitespace-only/);
  }
});

test("nonblank opaque IDs are not trimmed or case-normalized", async () => {
  const id = "  Opaque%/ID  ";
  assert.equal(requireNonBlankId(id, "Example ID"), id);
  assert.equal(encodeId(id, "Example ID"), encodeURIComponent(id));
  const calls: string[] = [];
  const client = { get: async (path: string) => { calls.push(path); return { data: { draft_id: id } }; } } as unknown as ApiClient;
  const plan = await getPlan(id, client);
  assert.equal(plan.draft_id, id);
  assert.deepEqual(calls, [`/api/planner/drafts/${encodeURIComponent(id)}`]);
});


test("explicit relay token and installation IDs reject blank values before fetch", async () => {
  const originalFetch = globalThis.fetch;
  let requests = 0;
  globalThis.fetch = (() => { requests++; throw new Error("Unexpected request"); }) as typeof fetch;
  try {
    const options = { baseUrl: "https://relay.example/v1", githubToken: "fixture-token" };
    for (const id of ["", " \t "]) {
      await assert.rejects(() => listRelayTokens(options, id), /Installation ID must not be empty/);
      await assert.rejects(() => enrollRelayToken(options, { installationId: id }), /Installation ID must not be empty/);
      await assert.rejects(() => revokeRelayToken(options, { installationId: id, tokenId: "token-1" }), /Installation ID must not be empty/);
      await assert.rejects(() => revokeRelayToken(options, { installationId: 42, tokenId: id }), /Token ID must not be empty/);
    }
    assert.equal(requests, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
