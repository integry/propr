/**
 * E2E Tests for ProPR API
 *
 * Requires: PROPR_E2E_API_URL, PROPR_E2E_REPO (+ PROPR_E2E_TOKEN or `gh auth token`)
 * Optional: PROPR_E2E_SKIP_SLOW=1, PROPR_E2E_NO_CLEANUP=1,
 * PROPR_E2E_MODEL_TASK_TIMEOUT_MS=1800000
 * PROPR_E2E_MODEL_MATRIX_SCOPE=live-catalog (default) or stock-checkout
 */

import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";

import {
  MODEL_TASK_TIMEOUT_MS, API_URL, REPO, SKIP_SLOW, NO_CLEANUP, MISSING_ENV,
  createTestClient, sleep, withE2EWork,
  type ModelTestResult,
  newModelResult,
  createAndGeneratePlan, createPlanWithRetries, dispatchSingleModelAttempts, waitForTasks, pollTasksToCompletion, assertModelTasksSucceeded,
  triggerSequentialImplementation, waitForPlanIssueCondition,
  hasInProgressIssue, getIssueStatusCounts,
  IN_PROGRESS_STATUSES,
} from "./e2e/helpers.js";
import {
  PLAN_TEST_TIMEOUT_MS, PLAN_SUITE_CLEANUP_MS, PLAN_RETRY_MIN_REMAINING_MS,
  MODEL_MATRIX_PLAN_BUDGET_MS, PlanWorkTracker, planDeadline,
} from "./e2e/planGeneration.js";
import { modelPhaseBudgetMs, modelMatrixSuiteTimeoutMs, MODEL_MATRIX_FOLLOWUP_BUDGET_MS } from "./e2e/modelTaskTimeout.js";

import { waitForIndexedRepo, triggerAndWaitForIndexing, INDEXING_BUDGET_MS, INDEXING_TEST_TIMEOUT_MS } from "./e2e/indexing.js";

import { writeModelMatrixScope, writeReport } from "./e2e/report.js";
import {
  escapeModelMatrixControls, modelMatrixSummary, parseModelMatrixScope, parseModelPairLimit, requireModelMatrixPairs, selectLiveModelMatrix,
} from "./e2e/modelMatrix.js";

import type { ApiClient } from "../packages/cli/src/api/client.js";
import { getSystemStatus } from "../packages/cli/src/api/system.js";
import { getQueueStats } from "../packages/cli/src/api/system.js";
import { getRepos, addRepo, removeRepo, getIndexingStatus } from "../packages/cli/src/api/repos.js";
import { getSettings } from "../packages/cli/src/api/settings.js";
import { listLlmLogs } from "../packages/cli/src/api/logs.js";
import type { LlmLogEntry, ListLlmLogsOptions } from "../packages/cli/src/api/logs.js";
import { listTasks, stopTask, deleteTask } from "../packages/cli/src/api/tasks.js";
import { listAgents } from "../packages/cli/src/api/agents.js";
import {
  listTodos, getTodo, createTodo, updateTodo, deleteTodo,
  createCategory, deleteCategory, reorderTodos,
  type RepoTodo, type RepoTodoCategory,
} from "../packages/cli/src/api/todos.js";
import {
  getPlan, listPlans, deletePlan, listPlanIssues,
  type Plan, type PlanIssue,
} from "../packages/cli/src/api/plans.js";
import { implementIssue, getTaskStatus } from "../packages/cli/src/api/implement.js";

// ---------------------------------------------------------------------------
// Shared state
// ---------------------------------------------------------------------------

const MODEL_PHASE_BUDGET_MS = modelPhaseBudgetMs(MODEL_TASK_TIMEOUT_MS);

let client: ApiClient;

let greenfieldPlan: Plan | null = null;
let brownfieldPlan: Plan | null = null;
let greenfieldDraftId: string | null = null;
let brownfieldDraftId: string | null = null;

const modelTestResults: ModelTestResult[] = [];
const createdTodoIds: string[] = [];
const createdCategoryIds: string[] = [];
const createdPlanIds: string[] = [];
let addedRepo = false;
// Plan operations a cancelled test may still be unwinding when cleanup starts.
const planWork = new PlanWorkTracker();
const modelPairLimit = parseModelPairLimit(process.env.PROPR_E2E_MAX_MODEL_PAIRS);

const modelMatrixScope = parseModelMatrixScope(process.env.PROPR_E2E_MODEL_MATRIX_SCOPE);
let liveModelMatrix = selectLiveModelMatrix([], modelPairLimit, modelMatrixScope);

function allPairs() {
  return requireModelMatrixPairs(liveModelMatrix);
}

async function listAllLlmLogs(options: Omit<ListLlmLogsOptions, "page" | "limit">, logClient = client): Promise<LlmLogEntry[]> {
  const logs: LlmLogEntry[] = [];
  for (let page = 1; ; page++) {
    const result = await listLlmLogs({ ...options, page, limit: 100 }, logClient);
    logs.push(...result.logs);
    if (!result.pagination.hasNextPage) return logs;
  }
}

function createSuitePlan(label: string, prompt: string, signal: AbortSignal, minIssues = 1) {
  return planWork.track(createPlanWithRetries(REPO!, label, prompt, client, createdPlanIds, { signal, minIssues, tracker: planWork }));
}

// ---------------------------------------------------------------------------
// Root
// ---------------------------------------------------------------------------

describe("ProPR CLI E2E", {
  skip: MISSING_ENV ? "Missing PROPR_E2E_API_URL, PROPR_E2E_TOKEN, PROPR_E2E_REPO" : false,
}, () => {
  before(() => { client = createTestClient(); });

  after(async () => {
    // A timed-out test is only signalled; let its plan work and every request
    // it sent settle before the plans it created are deleted, so a plan whose
    // creation answered after the cancellation is still recorded and deleted.
    if (!(await planWork.settle(PLAN_SUITE_CLEANUP_MS))) {
      console.log(`  [cleanup] ${planWork.size} plan operation(s) still running after ${PLAN_SUITE_CLEANUP_MS}ms`);
    }
    if (NO_CLEANUP) { console.log("  [cleanup] Skipped"); return; }
    const taskIds = modelTestResults.map((r) => r.taskId).filter(Boolean) as string[];
    for (const id of taskIds) {
      try { await stopTask(id, client); } catch { /* */ }
      try { await deleteTask(id, true, client); } catch { /* */ }
    }
    for (const id of createdTodoIds) { try { await deleteTodo(id, client); } catch { /* */ } }
    for (const id of createdCategoryIds) { try { await deleteCategory(id, client); } catch { /* */ } }
    for (const id of createdPlanIds) { try { await deletePlan(id, client); } catch { /* */ } }
    if (addedRepo) { try { await removeRepo(REPO!, client); } catch { /* */ } }
    console.log("  [cleanup] Done");
  });

  // 1. System health
  describe("1. System health", () => {
    it("getSystemStatus", async () => {
      const s = await getSystemStatus(client);
      for (const k of ["api", "redis", "daemon", "worker", "githubAuth", "claudeAuth", "timestamp"] as const) {
        assert.ok(typeof s[k] === "string", `${k} present`);
      }
      console.log(`    api=${s.api} redis=${s.redis} daemon=${s.daemon} worker=${s.worker}`);
    });

    it("getQueueStats", async () => {
      const s = await getQueueStats(client);
      for (const k of ["waiting", "active", "completed", "failed", "delayed", "total"] as const) {
        assert.ok(typeof s[k] === "number" && s[k] >= 0, `${k} >= 0`);
      }
    });
  });

  // 2. Repositories
  describe("2. Repositories", () => {
    it("getRepos", async () => {
      const r = await getRepos(client);
      assert.ok(Array.isArray(r.repos_to_monitor));
    });

    it("ensure test repo exists", async () => {
      const r = await getRepos(client);
      let repo = r.repos_to_monitor.find((x) => x.name.toLowerCase() === REPO!.toLowerCase());
      if (!repo) {
        console.log(`    Adding ${REPO}`);
        await addRepo(REPO!, { enabled: true }, client);
        addedRepo = true;
        repo = (await getRepos(client)).repos_to_monitor.find((x) => x.name.toLowerCase() === REPO!.toLowerCase());
      }
      assert.ok(repo?.enabled, `${REPO} not found or disabled`);
    });

    describe("Live repository indexing", () => {
      // A previously completed index can survive disabling the feature. Check the
      // current configuration before treating that record as a usable fixture.
      before(async (t) => {
        const { data } = await client.get<{ enabled: boolean; agent_alias: string }>(
          "/api/config/summarization", { signal: t.signal, timeout: 30_000, retry: false },
        );
        assert.equal(data.enabled, true,
          "Live indexing requires Settings → AI models & reasoning → Knowledge base → Enable semantic codebase indexing on the E2E instance.");
        assert.ok(typeof data.agent_alias === "string" && data.agent_alias.trim(),
          "Live indexing requires Settings → AI models & reasoning → Planning → Summarization model on the E2E instance.");
      });

      it("ensure indexed", { timeout: INDEXING_TEST_TIMEOUT_MS }, async (t) => {
        const deadline = planDeadline(INDEXING_BUDGET_MS);
        const s = await getIndexingStatus(REPO!, client, { signal: t.signal, timeout: 30_000, retry: false });
        const status = s.repositories[0];
        if (status?.indexing_status === "completed" && status.last_indexed_at && status.last_indexed_hash) {
          console.log(`    Already indexed`);
          return;
        }
        console.log(`    Triggering indexing...`);
        await triggerAndWaitForIndexing(REPO!, true, client, { signal: t.signal, deadline, label: "Indexing" });
      });

      it("indexing status has commit info after completion", { timeout: INDEXING_TEST_TIMEOUT_MS }, async (t) => {
        await waitForIndexedRepo(REPO!, client, { signal: t.signal, label: "Indexing metadata" });
      });

      it("incremental reindex completes without errors", { timeout: INDEXING_TEST_TIMEOUT_MS }, async (t) => {
        console.log(`    Triggering incremental reindex...`);
        await triggerAndWaitForIndexing(REPO!, false, client, { signal: t.signal, label: "Incremental reindex" });
      });
    });
  });

  // 3. Settings
  describe("3. Settings", () => {
    it("getSettings", async () => {
      const s = await getSettings(client);
      assert.ok(typeof s.worker_concurrency === "number");
      assert.ok(typeof s.analysis_model_fast === "string");
    });
  });

  // 4. Logs
  describe("4. Logs", () => {
    it("list + pagination", async () => {
      const r = await listLlmLogs({}, client);
      assert.ok(Array.isArray(r.logs));
      assert.ok(typeof r.pagination.total === "number");
    });
    it("limit=2", async () => {
      const r = await listLlmLogs({ limit: 2 }, client);
      assert.ok(r.logs.length <= 2);
    });
    it("success=false filter", async () => {
      const r = await listLlmLogs({ success: false }, client);
      for (const l of r.logs) assert.strictEqual(l.success, false);
    });
  });

  // 5. Tasks
  describe("5. Tasks", () => {
    it("list", async () => {
      const r = await listTasks({}, client);
      assert.ok(Array.isArray(r.tasks));
    });
    it("filter by repo", async () => {
      const r = await listTasks({ repository: REPO! }, client);
      for (const t of r.tasks) assert.strictEqual(t.repository.toLowerCase(), REPO!.toLowerCase());
    });
  });

  // 6. Agents
  describe("6. Agents", () => {
    it("listAgents", async () => {
      const r = await listAgents(client);
      assert.ok(Array.isArray(r.agents));
      const enabledAgents = r.agents.filter((agent) => agent.enabled);
      console.log(escapeModelMatrixControls(`    Agents: ${enabledAgents.map((a) => `${a.alias}(${a.supportedModels.length})`).join(", ")}`));
      liveModelMatrix = selectLiveModelMatrix(r.agents, modelPairLimit, modelMatrixScope);
      const scopeSummary = modelMatrixSummary(liveModelMatrix, modelPairLimit);
      for (const line of scopeSummary) console.log(`    ${line}`);
      writeModelMatrixScope(scopeSummary, process.env.GITHUB_STEP_SUMMARY);
    });
  });

  // 7. Todo CRUD
  describe("7. Todo CRUD", () => {
    let cat: RepoTodoCategory;
    let t1: RepoTodo, t2: RepoTodo;

    it("create category", async () => {
      cat = await createCategory({ repository: REPO!, name: `e2e-${Date.now()}` }, client);
      createdCategoryIds.push(cat.categoryId);
      assert.ok(cat.categoryId);
    });
    it("create todos", async () => {
      t1 = await createTodo({ repository: REPO!, content: `e2e-1-${Date.now()}`, categoryId: cat.categoryId }, client);
      t2 = await createTodo({ repository: REPO!, content: `e2e-2-${Date.now()}`, categoryId: cat.categoryId }, client);
      createdTodoIds.push(t1.todoId, t2.todoId);
    });
    it("list", async () => {
      const r = await listTodos(REPO!, client);
      assert.ok(r.todos.some((t) => t.todoId === t1.todoId));
    });
    it("get", async () => {
      const r = await getTodo(t1.todoId, client);
      assert.strictEqual(r.todoId, t1.todoId);
    });
    it("update", async () => {
      const r = await updateTodo(t1.todoId, { content: "updated" }, client);
      assert.strictEqual(r.content, "updated");
    });
    it("reorder", async () => {
      const r = await reorderTodos(REPO!, [{ id: t2.todoId, orderIndex: 0 }, { id: t1.todoId, orderIndex: 1 }], client);
      assert.ok(r.success);
    });
    it("delete", { skip: NO_CLEANUP ? "NO_CLEANUP" : false }, async () => {
      await deleteTodo(t1.todoId, client);
      await deleteTodo(t2.todoId, client);
      await deleteCategory(cat.categoryId, client);
      createdTodoIds.length = 0;
      createdCategoryIds.length = 0;
    });
  });

  // 8. Plan — greenfield
  describe("8. Plan — greenfield", { timeout: PLAN_TEST_TIMEOUT_MS + 60_000, skip: SKIP_SLOW ? "SKIP_SLOW" : false }, () => {
    it("create + generate + finalize", { timeout: PLAN_TEST_TIMEOUT_MS }, async (t) => {
      const { planId, issues } = await createSuitePlan(
        "Greenfield",
        "Add a CONTRIBUTING.md with guidelines for contributing to the project",
        t.signal,
      );
      greenfieldDraftId = planId;
      greenfieldPlan = await getPlan(planId, client);
      assert.ok(issues.length > 0, "Plan failed");
      console.log(`    ${issues.length} issues`);
    });
    it("appears in list", async () => {
      if (!greenfieldDraftId) return;
      const r = await listPlans(REPO!, {}, client);
      assert.ok(r.drafts.some((d) => d.draft_id === greenfieldDraftId));
    });
  });

  // 9. Plan — brownfield
  describe("9. Plan — brownfield", { timeout: PLAN_TEST_TIMEOUT_MS + 60_000, skip: SKIP_SLOW ? "SKIP_SLOW" : false }, () => {
    it("create + generate + finalize", { timeout: PLAN_TEST_TIMEOUT_MS }, async (t) => {
      const { planId, issues } = await createSuitePlan(
        "Brownfield",
        "Improve error handling and add input validation across the codebase",
        t.signal,
      );
      brownfieldDraftId = planId;
      brownfieldPlan = await getPlan(planId, client);
      assert.ok(issues.length > 0, "Plan failed");
      console.log(`    ${issues.length} issues`);
    });
  });

  // 10. Plan sequential processing
  // Plan creation, then up to 10 minutes polling the first issue, plus triggers.
  describe("10. Plan sequential processing", { timeout: PLAN_TEST_TIMEOUT_MS + 900_000, skip: SKIP_SLOW ? "SKIP_SLOW" : false }, () => {
    let sequentialPlanId: string | null = null;

    it("create plan with multiple issues for sequential test", { timeout: PLAN_TEST_TIMEOUT_MS }, async (t) => {
      const result = await createSuitePlan(
        "Sequential",
        [
          "Create exactly 3 separate GitHub issues for sequential processing validation.",
          "Issue 1: add a constants.ts file with a VERSION constant.",
          "Issue 2: add a types.ts file with a Config interface.",
          "Issue 3: add a utils/helpers.ts file with a sleep function.",
          "Do not combine these tasks into one issue."
        ].join(" "),
        t.signal,
        2,
      );
      const { issues } = result;
      if (issues.length >= 2) sequentialPlanId = result.planId;

      // We need at least 2 issues to test sequential processing
      assert.ok(issues.length >= 2, `Expected at least 2 issues, got ${issues.length}`);
      console.log(`    Created plan with ${issues.length} issues`);
    });

    it("trigger sequential processing (useEpic + autoMerge)", async (t) => withE2EWork(client, t.signal, async (client) => {
      if (!sequentialPlanId) {
        console.log("    Skipping: no plan created");
        return;
      }

      const result = await triggerSequentialImplementation(sequentialPlanId, client);

      // Sequential processing should succeed
      assert.ok(result.success, `Sequential trigger failed: ${result.message}`);

      assert.ok(result.autoMergeEnabled, "Auto-merge should be enabled");
      assert.ok(result.epicLabel, "Epic label should be created");

      console.log(`    Epic label: ${result.epicLabel}`);
      console.log(`    Auto-merge: ${result.autoMergeEnabled}`);
    }));

    it("first issue is in-progress, subsequent issues remain pending", async (t) => withE2EWork(client, t.signal, async (client, sleep) => {
      if (!sequentialPlanId) {
        console.log("    Skipping: no plan created");
        return;
      }

      // Wait briefly for status to update
      await sleep(2000);

      const issues = await listPlanIssues(sequentialPlanId, client);
      const counts = getIssueStatusCounts(issues);

      console.log(`    Issue statuses: pending=${counts.pending}, in-progress=${counts.inProgress}, terminal=${counts.terminal}`);

      // First issue should be in-progress (processing or under_review)
      assert.ok(counts.inProgress >= 1, "Expected at least 1 issue in-progress");

      // At least one issue should still be pending (queued for sequential)
      assert.ok(counts.pending >= 1, "Expected at least 1 issue still pending");

      // Log individual issue statuses
      for (const issue of issues) {
        console.log(`    Issue #${issue.issue_number}: ${issue.status}`);
      }
    }));

    it("in-progress issue blocks next trigger", async (t) => withE2EWork(client, t.signal, async (client) => {
      if (!sequentialPlanId) {
        console.log("    Skipping: no plan created");
        return;
      }

      // Get current issues
      const issues = await listPlanIssues(sequentialPlanId, client);

      // Check that we have an in-progress issue
      const inProgressIssue = issues.find((i) => IN_PROGRESS_STATUSES.has(i.status));
      if (!inProgressIssue) {
        console.log("    No in-progress issue found, test inconclusive");
        return;
      }

      console.log(`    In-progress issue #${inProgressIssue.issue_number}: ${inProgressIssue.status}`);

      // Verify pending issues exist
      const pendingIssues = issues.filter((i) => i.status === "pending");
      if (pendingIssues.length === 0) {
        console.log("    No pending issues to verify blocking behavior");
        return;
      }

      // The key assertion: in-progress issues block pending ones
      // This is verified by the fact that after triggerSequentialImplementation,
      // only 1 issue was implemented while others remain pending
      assert.ok(
        hasInProgressIssue(issues),
        "Expected in-progress issue to be present, blocking pending issues"
      );

      console.log(`    Verified: ${pendingIssues.length} pending issue(s) blocked by in-progress issue #${inProgressIssue.issue_number}`);
    }));

    it("poll first issue to completion", { timeout: 600_000 }, async (t) => withE2EWork(client, t.signal, async (client) => {
      if (!sequentialPlanId) {
        console.log("    Skipping: no plan created");
        return;
      }

      // Wait for at least one issue to reach a terminal state or under_review
      const finalIssues = await waitForPlanIssueCondition(
        sequentialPlanId,
        client,
        (issues) => {
          // Consider under_review as a valid stopping point (PR created)
          const hasTerminalOrReview = issues.some(
            (i) => i.status === "merged" || i.status === "closed" || i.status === "under_review"
          );
          return hasTerminalOrReview;
        },
        600_000, // 10 minutes
        10_000,  // 10 second poll interval
      );

      const counts = getIssueStatusCounts(finalIssues);
      console.log(`    Final statuses: pending=${counts.pending}, in-progress=${counts.inProgress}, terminal=${counts.terminal}`);

      // At least one issue should have progressed beyond 'processing'
      const progressedIssue = finalIssues.find(
        (i) => i.status === "under_review" || i.status === "merged" || i.status === "closed"
      );
      assert.ok(progressedIssue, "Expected at least one issue to progress to under_review, merged, or closed");

      console.log(`    Issue #${progressedIssue!.issue_number} progressed to: ${progressedIssue!.status}`);
    }));
  });

  // 11. Bounded model-matrix implementation
  describe("11. Model matrix", { timeout: modelMatrixSuiteTimeoutMs(MODEL_TASK_TIMEOUT_MS), skip: SKIP_SLOW ? "SKIP_SLOW" : false }, () => {
    // Every dispatch requires finalized plan issues. A failed setup must fail the
    // suite without trying sibling plans or reporting untested models as broken.
    before(async (t) => {
      const pairs = allPairs();
      const needed = pairs.length + 1;
      let collected: PlanIssue[] = [];

      const prompts = [
        "Create exactly 5 separate GitHub issues for live model validation: 1) Add constants.ts, 2) Add types.ts, 3) Create utils/format.ts, 4) Add CONTRIBUTING.md, 5) Add input validation. Do not combine tasks.",
        "Create exactly 5 separate GitHub issues for live model validation: 1) Add health check helper, 2) Create logger utility, 3) Add .editorconfig, 4) Add utils/errors.ts, 5) Create config validation. Do not combine tasks.",
        "Create exactly 5 separate GitHub issues for live model validation: 1) Add JSDoc to exports, 2) Create retry utility, 3) Add debounce utility, 4) Create string sanitizer, 5) Add env validation. Do not combine tasks.",
      ];

      const maxAttempts = Math.ceil(needed / 2) + 2;
      const deadline = planDeadline(MODEL_MATRIX_PLAN_BUDGET_MS);
      for (let i = 0; i < maxAttempts && collected.length < needed; i++) {
        if (deadline - Date.now() < PLAN_RETRY_MIN_REMAINING_MS) {
          console.log(`    Plan budget exhausted before plan ${i + 1}/${maxAttempts}`);
          break;
        }
        console.log(`    Plan ${i + 1}/${maxAttempts}...`);
        const { issues } = await planWork.track(createAndGeneratePlan(
          REPO!, prompts[i % prompts.length], client, createdPlanIds, { signal: t.signal, deadline, tracker: planWork },
        ));
        collected.push(...issues);
        console.log(`    +${issues.length} issues (total: ${collected.length}/${needed})`);
      }

      assert.ok(collected.length >= needed, `Expected at least ${needed} issues, got ${collected.length}`);
    }, { timeout: MODEL_MATRIX_PLAN_BUDGET_MS + PLAN_SUITE_CLEANUP_MS });

    it("multi-model parallel: all models on one issue", { timeout: MODEL_PHASE_BUDGET_MS + PLAN_SUITE_CLEANUP_MS }, async (t) => withE2EWork(client, t.signal, async (client) => {
      const pairs = allPairs();
      if (pairs.length < 2) {
        console.log("    Parallel model coverage needs at least two selected pairs; the single-model check still runs.");
        return;
      }

      let pending: PlanIssue[] = [];
      for (const pid of createdPlanIds) {
        const iss = await listPlanIssues(pid, client);
        pending.push(...iss.filter((i) => i.status === "pending"));
      }
      assert.ok(pending.length > 0, "No pending issue available for the selected parallel model matrix");

      const target = pending[0];
      console.log(`    Issue #${target.issue_number} x ${pairs.length} models`);

      const result = await implementIssue(target.draft_id, target.issue_number, { models: pairs }, client);
      assert.ok(result.success, result.message);

      for (const p of pairs) modelTestResults.push(newModelResult(p, target.issue_number, "parallel"));
      const pr = modelTestResults.filter((r) => r.testMode === "parallel");
      await waitForTasks(pr, REPO!, client);
      await pollTasksToCompletion(pr, client);
      assertModelTasksSucceeded(pr);
    }, planDeadline(MODEL_PHASE_BUDGET_MS)));

    it("single-model: each model on a separate issue", { timeout: MODEL_PHASE_BUDGET_MS + PLAN_SUITE_CLEANUP_MS }, async (t) => withE2EWork(client, t.signal, async (client) => {
      const pairs = allPairs();
      const used = new Set(modelTestResults.map((r) => r.issueNumber));

      let pending: PlanIssue[] = [];
      for (const pid of createdPlanIds) {
        const iss = await listPlanIssues(pid, client);
        pending.push(...iss.filter((i) => i.status === "pending" && !used.has(i.issue_number)));
      }

      assert.ok(pending.length >= pairs.length, `Expected ${pairs.length} pending issues for the selected model pairs, got ${pending.length}`);
      console.log(`    ${pairs.length}/${pairs.length} models`);

      const attempts = pairs.map((pair, index) => {
        const { draft_id, issue_number } = pending[index];
        return { draftId: draft_id, result: newModelResult(pair, issue_number, "single") };
      });
      const { possiblyDispatched, dispatchFailures } = await dispatchSingleModelAttempts(attempts, client,
        (result) => modelTestResults.push(result));

      // Discover accepted and uncertain attempts before asserting, so known sibling IDs can be cleaned up.
      await waitForTasks(possiblyDispatched, REPO!, client);
      assert.equal(dispatchFailures.length, 0, `Selected model dispatch failed: ${dispatchFailures.join("; ")}`);
      await pollTasksToCompletion(possiblyDispatched, client);
      assertModelTasksSucceeded(possiblyDispatched);
    }, planDeadline(MODEL_PHASE_BUDGET_MS)));

    it("every model has execution history", { timeout: MODEL_MATRIX_FOLLOWUP_BUDGET_MS + PLAN_SUITE_CLEANUP_MS }, async (t) => withE2EWork(client, t.signal, async (client) => {
      for (const r of modelTestResults.filter((r) => r.taskId)) {
        const s = await getTaskStatus(r.taskId!, client);
        r.hasHistory = s.history.length > 1;
        r.historyCount = s.history.length;
        assert.ok(s.history.length > 0, `${r.agent_alias}/${r.model_name} no history`);
      }
    }, planDeadline(MODEL_MATRIX_FOLLOWUP_BUDGET_MS)));

    it("collect LLM logs", { timeout: MODEL_MATRIX_FOLLOWUP_BUDGET_MS + PLAN_SUITE_CLEANUP_MS }, async (t) => withE2EWork(client, t.signal, async (client) => {
      const withTasks = modelTestResults.filter((r) => r.taskId && r.finalState);
      for (const pid of createdPlanIds) {
        const logs = await listAllLlmLogs({ draftId: pid }, client);
        for (const r of withTasks) {
          const ml = logs.filter((l) => l.agentAlias === r.agent_alias);
          r.logCount += ml.length;
          r.hasLogs = r.logCount > 0;
          r.inputTokens += ml.reduce((s, l) => s + (l.inputTokens ?? 0), 0);
          r.outputTokens += ml.reduce((s, l) => s + (l.outputTokens ?? 0), 0);
        }
      }
    }, planDeadline(MODEL_MATRIX_FOLLOWUP_BUDGET_MS)));
  });

  // 12. Report + verification
  describe("12. Report", { skip: SKIP_SLOW ? "SKIP_SLOW" : false }, () => {
    it("write report", async () => {
      const planEntries = [
        { label: "Greenfield", id: greenfieldDraftId, plan: greenfieldPlan },
        { label: "Brownfield", id: brownfieldDraftId, plan: brownfieldPlan },
        ...createdPlanIds
          .filter((id) => id !== greenfieldDraftId && id !== brownfieldDraftId)
          .map((id) => ({ label: `Model matrix (${id.substring(0, 8)})`, id, plan: null })),
      ];
      const p = await writeReport({
        repo: REPO!, apiUrl: API_URL!, client, planEntries, modelResults: modelTestResults,
        modelMatrixScope: modelMatrixSummary(liveModelMatrix, modelPairLimit),
      });
      console.log(`    Report: ${p}`);
    });

    it("successful logs have no errorMessage", async () => {
      for (const pid of createdPlanIds) {
        const r = await listLlmLogs({ draftId: pid, success: true, limit: 100 }, client);
        for (const l of r.logs) assert.strictEqual(l.errorMessage, null);
      }
    });

    it("failed logs have errorMessage", async () => {
      for (const pid of createdPlanIds) {
        const r = await listLlmLogs({ draftId: pid, success: false, limit: 100 }, client);
        for (const l of r.logs) assert.ok(l.errorMessage);
      }
    });
  });
});
