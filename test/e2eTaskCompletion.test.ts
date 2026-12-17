import type { RequestOptions } from "../packages/cli/src/api/types.js";
import { ApiClient } from "../packages/cli/src/api/client.js";
import type { ConfigManager } from "../packages/cli/src/config/index.js";
import assert from "node:assert";
import { describe, test } from "node:test";
import { isProviderAuthenticationFailure } from "./e2e/providerAuthentication.js";
import { requireModelMatrixPairs, selectLiveModelMatrix } from "./e2e/modelMatrix.js";
import { MODEL_TASK_POLL_INTERVAL_MS } from "./e2e/modelTaskTimeout.js";
import { TimeoutError } from "../packages/cli/src/api/errors.js";
import {
  assertModelTasksSucceeded, dispatchSingleModelAttempts, withE2EWork, triggerSequentialImplementation,
  waitForPlanIssueCondition, waitForTasks, pollTasksToCompletion,
  isPlannerAuthenticationFailure,
  newModelResult,
  type ModelTestResult,
} from "./e2e/helpers.js";

function result(alias: string, model: string, finalState: string, failureReason: string | null = null): ModelTestResult {
  const value = newModelResult({ agent_alias: alias, model_name: model }, 42, "parallel");
  value.finalState = finalState;
  value.failureReason = failureReason;
  return value;
}

describe("E2E model task completion", () => {
  const invalidatedToken = "Task failed: Encountered invalidated oauth token for user, failing request";
  const expiredSession = "Task failed: Failed to authenticate: OAuth session expired and could not be refreshed";

  test("a missing selected stock model still fails discovery even when newer types were outside the matrix", async () => {
    const matrix = selectLiveModelMatrix([
      { alias: "claude", type: "claude", enabled: true, supportedModels: ["claude-fixture"] },
      { alias: "dot", type: "dot", enabled: true, supportedModels: ["dot-fixture"] },
      { alias: "grok", type: "grok", enabled: true, supportedModels: ["grok-fixture"] },
    ], 2, "stock-checkout");
    const results = requireModelMatrixPairs(matrix).map(pair => newModelResult(pair, 42, "parallel"));
    results[0].taskId = "fixture-known-existing-task";
    const noRequests = Object.create(null) as ApiClient; // zero polls exercises the failure without any request
    await assert.rejects(waitForTasks(results, "owner/repo", noRequests, 0), /1\/2 model task\(s\): grok\/grok-fixture/);
  });

  test("real CLI dispatch handling preserves sibling discovery after false, HTTP refusal and uncertainty", async (t) => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 0 });
    t.mock.method(console, "log", () => {});
    const api = new ApiClient({} as ConfigManager, { baseUrl: "http://synthetic.invalid", token: "synthetic" });
    const suffix = "opaque-fixture-error";
    const fetched: string[] = [];
    t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
      const path = new URL(url).pathname;
      fetched.push(`${init?.method} ${path}`);
      if (path === "/api/tasks") return Response.json({ tasks: [
        { id: "fixture-41-claude-stock-model-a", issueNumber: 41 },
        { id: "fixture-44-claude-stock-model-d", issueNumber: 44 },
      ] });
      if (path.endsWith("/41/implement")) return Response.json({ success: true });
      if (path.endsWith("/42/implement")) return Response.json({ success: false, message: suffix });
      if (path.endsWith("/43/implement")) return Response.json({ error: suffix }, { status: 403 });
      if (path.endsWith("/44/implement")) throw new Error(suffix);
      if (path.endsWith("/45/implement")) return Response.json({ error: suffix }, { status: 408 });
      assert.fail(`unexpected fixture route ${path}`);
    });
    const attempts = [41, 42, 43, 44, 45].map(issue => ({
      draftId: "draft", result: newModelResult({ agent_alias: "claude", model_name: "stock-model" }, issue, "single"),
    }));
    const started = Promise.withResolvers<void>();
    const finished = withE2EWork(api, new AbortController().signal, async (scoped) => {
      const outcome = await dispatchSingleModelAttempts(attempts, scoped);
      assert.deepEqual(outcome.possiblyDispatched.map(result => result.issueNumber), [41, 44, 45]);
      assert.deepEqual(outcome.dispatchFailures, [
        "issue #42: Planner refused to dispatch",
        "issue #43: Planner refused to dispatch (HTTP 403)",
        "issue #44: Planner dispatch outcome was not confirmed",
        "issue #45: Planner dispatch outcome was not confirmed",
      ]);
      const located = waitForTasks(outcome.possiblyDispatched, "owner/repo", scoped, 1);
      started.resolve();
      await assert.rejects(located, /1\/3 model task\(s\): claude\/stock-model/);
      assert.equal(attempts[0].result.taskId, "fixture-41-claude-stock-model-a");
      assert.equal(attempts[3].result.taskId, "fixture-44-claude-stock-model-d", "transport loss may still create a task for cleanup");
      assert.equal(attempts[1].result.taskId, null);
      assert.equal(attempts[2].result.taskId, null);
      assert.ok(!JSON.stringify(attempts).includes(suffix), "no raw error body is recorded");
    }, 60_000);
    await started.promise;
    t.mock.timers.tick(MODEL_TASK_POLL_INTERVAL_MS);
    await finished;
    assert.equal(fetched.filter(route => route.startsWith("POST ")).length, 5);
    assert.deepEqual(fetched.filter(route => route.startsWith("GET ")), ["GET /api/tasks"]);
  });

  test("a local request timeout remains eligible for discovery, but phase cancellation never starts another request", async (t) => {
    const api = new ApiClient({} as ConfigManager, { baseUrl: "http://synthetic.invalid", token: "synthetic" });
    const controller = new AbortController();
    const reason = new Error("fixture phase was cancelled");
    const attempts = [41, 42, 43].map(issue => ({
      draftId: "draft", result: newModelResult({ agent_alias: "claude", model_name: "stock-model" }, issue, "single"),
    }));
    const request = t.mock.method(api, "request", async () => { throw new TimeoutError("opaque-fixture-details"); });
    const outcome = await dispatchSingleModelAttempts([attempts[0]], api);
    assert.deepEqual(outcome.possiblyDispatched, [attempts[0].result]);
    assert.deepEqual(outcome.dispatchFailures, ["issue #41: Planner dispatch outcome was not confirmed"]);
    assert.equal(request.mock.callCount(), 1);
    request.mock.mockImplementation(async () => { controller.abort(reason); throw new TimeoutError(); });
    const recorded: number[] = [];
    await assert.rejects(withE2EWork(api, controller.signal,
      scoped => dispatchSingleModelAttempts(attempts.slice(1), scoped, (result) => recorded.push(result.issueNumber))),
      error => error === reason);
    assert.equal(request.mock.callCount(), 2, "cancellation preempts the next dispatch");
    assert.deepEqual(recorded, [42], "a cancellation does not claim unattempted work in the report");
  });

  test("reports invalidated provider credentials when another model completed", (t) => {
    const warnings: string[] = [];
    t.mock.method(console, "log", (message: string) => warnings.push(message));
    assert.doesNotThrow(() => assertModelTasksSucceeded([
      result("codex", "gpt-6.1-sol", "completed"),
      result("opencode", "opencode-openai/gpt-5.6-luna", "failed", invalidatedToken),
    ]));
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /reauthenticate the affected provider account/);
    assert.match(warnings[0], /opencode\/opencode-openai\/gpt-5\.6-luna: failed/);
  });

  test("tolerates a mix of provider quota and credential failures with live success", () => {
    assert.doesNotThrow(() => assertModelTasksSucceeded([
      result("claude", "claude-opus-5-5", "completed"),
      result("codex", "gpt-6.1-sol", "failed", "usage limit"),
      result("opencode", "opencode-openai/gpt-5.6-luna", "failed", invalidatedToken),
    ]));
  });

  test("fails when no model completed despite recognized provider failures", () => {
    for (const results of [
      [result("opencode", "opencode-openai/gpt-5.6-luna", "failed", invalidatedToken)],
      [
        result("opencode", "opencode-openai/gpt-5.6-luna", "failed", invalidatedToken),
        result("codex", "gpt-6.1-sol", "failed", "usage limit"),
      ],
    ]) {
      assert.throws(() => assertModelTasksSucceeded(results), /did not complete successfully/);
    }
  });

  test("credential rejection does not hide unexpected failures", () => {
    for (const reason of ["GitHub API authentication failed (401)", "HTTP 401 Unauthorized", "Agent authentication failed", "agy not found"]) {
      assert.throws(() => assertModelTasksSucceeded([
        result("claude", "claude-opus-5-5", "completed"),
        result("opencode", "opencode-openai/gpt-5.6-luna", "failed", invalidatedToken),
        result("codex", "gpt-6.1-sol", "failed", reason),
      ]), /2\/3 model task\(s\) did not complete successfully/);
    }
  });

  test("tolerates an expired Claude OAuth session when another model completed", () => {
    assert.doesNotThrow(() => assertModelTasksSucceeded([
      result("codex", "gpt-6.1-sol", "completed"),
      result("claude", "claude-opus-5-5", "failed", expiredSession),
    ]));
    assert.throws(() => assertModelTasksSucceeded([
      result("claude", "claude-opus-5-5", "failed", expiredSession),
    ]), /did not complete successfully/);
  });

  test("classifies only explicit credential rejections on failed tasks", () => {
    assert.equal(isProviderAuthenticationFailure("failed", invalidatedToken), true);
    assert.equal(isProviderAuthenticationFailure("failed", expiredSession), true);
    assert.equal(isProviderAuthenticationFailure("failed", invalidatedToken.toUpperCase()), true);
    for (const state of [null, "completed", "cancelled", "claude_execution"]) {
      assert.equal(isProviderAuthenticationFailure(state, invalidatedToken), false);
    }
    for (const reason of [null, "", "oauth token", "OAuth session expired", "HTTP 401 Unauthorized", "GitHub API authentication failed (401)"]) {
      assert.equal(isProviderAuthenticationFailure("failed", reason), false);
    }
    assert.throws(() => assertModelTasksSucceeded([
      result("claude", "claude-opus-5-5", "completed"),
      result("opencode", "opencode-openai/gpt-5.6-luna", "cancelled", invalidatedToken),
    ]), /cancelled/);
  });

  test("accepts only completed model tasks", () => {
    assert.doesNotThrow(() => assertModelTasksSucceeded([
      result("codex", "gpt-5.6-sol", "completed"),
      result("opencode", "opencode-nemotron-3-ultra-free", "completed"),
    ]));
  });

  test("fails with every unsuccessful alias, model, state, and reason", () => {
    assert.throws(
      () => assertModelTasksSucceeded([
        result("codex", "gpt-5.6-sol", "completed"),
        result("antigravity", "antigravity-gemini-3.8-flash", "failed", "agy not found\ninside image"),
        result("claude", "claude-sonnet-4-6", "cancelled"),
      ]),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.match(error.message, /2\/3 model task\(s\) did not complete successfully/);
        assert.match(error.message, /antigravity\/antigravity-gemini-3\.8-flash: failed — agy not found inside image/);
        assert.match(error.message, /claude\/claude-sonnet-4-6: cancelled/);
        return true;
      },
    );
  });

  test("tolerates provider usage limits when another model completed", () => {
    assert.doesNotThrow(() => assertModelTasksSucceeded([
      result("claude", "claude-opus-5", "completed"),
      result("codex", "gpt-6-astra", "failed", "Task failed: You've hit your usage limit. Visit https://chatgpt.com/codex/settings/usage to purchase more credits or try again at Sep 19th, 2026 8:12 AM."),
      result("opencode", "opencode-openai/gpt-5.6-luna", "failed", "Task failed: The usage limit has been reached"),
    ]));
  });

  test("still fails when a usage-limited run also has another failure", () => {
    assert.throws(
      () => assertModelTasksSucceeded([
        result("claude", "claude-opus-5", "completed"),
        result("codex", "gpt-6-astra", "failed", "Task failed: The usage limit has been reached"),
        result("antigravity", "antigravity-gemini-3.8-flash", "failed", "agy not found"),
      ]),
      /2\/3 model task\(s\) did not complete successfully/,
    );
  });

  test("fails when every model hit a provider usage limit", () => {
    assert.throws(
      () => assertModelTasksSucceeded([
        result("codex", "gpt-6-astra", "failed", "Task failed: The usage limit has been reached"),
      ]),
      /1\/1 model task\(s\) did not complete successfully/,
    );
  });

  test("does not treat cancelled tasks as usage limited", () => {
    assert.throws(
      () => assertModelTasksSucceeded([
        result("claude", "claude-opus-5", "completed"),
        result("codex", "gpt-6-astra", "cancelled", "usage limit"),
      ]),
      /codex\/gpt-6-astra: cancelled/,
    );
  });

  test("stops plan retries only on the planner's authentication failure summary", () => {
    assert.equal(isPlannerAuthenticationFailure("Plan generation could not authenticate with a required service."), true);
    for (const reason of [
      undefined,
      "",
      "Plan generation failed. Detailed diagnostics are available in server logs.",
      "Plan generation timed out.",
      "The plan generation service is rate limited. Please try again later.",
    ]) {
      assert.equal(isPlannerAuthenticationFailure(reason), false);
    }
  });
});


describe("E2E implementation job deadline", () => {
  const client = () => new ApiClient({} as ConfigManager, { baseUrl: "http://synthetic.invalid", token: "synthetic" });

  test("an expired job starts no implementation work", async () => {
    let started = false;
    await assert.rejects(withE2EWork(client(), new AbortController().signal, async () => {
      started = true;
    }, Date.now() - 1), /job deadline/);
    assert.equal(started, false);
  });

  test("cancellation during issue lookup prevents the sequential trigger", async (t) => {
    const api = client();
    const parent = new AbortController();
    const request = t.mock.method(api, "request", async () => {
      parent.abort(new Error("test cancelled"));
      return { data: [{ issue_number: 1, status: "pending" }] };
    });
    await assert.rejects(withE2EWork(api, parent.signal, scoped =>
      triggerSequentialImplementation("draft", scoped)), /test cancelled/);
    assert.equal(request.mock.callCount(), 1, "no implementation POST after the awaited lookup");
  });

  test("deadline expiry aborts an in-flight request and revokes the scoped client", async (t) => {
    const api = client();
    let scopedClient: ApiClient | undefined;
    const request = t.mock.method(api, "request", async (_endpoint: string, options: RequestOptions = {}) => {
      assert.ok(options.signal);
      assert.ok(options.timeout! <= 50);
      await new Promise((_resolve, reject) => options.signal!.addEventListener("abort", () => reject(options.signal!.reason), { once: true }));
    });
    // Keep the process alive while the intentionally unref'd deadline timer fires.
    const keepAlive = setTimeout(() => {}, 1_000);
    try {
      await assert.rejects(withE2EWork(api, new AbortController().signal, async scoped => {
        scopedClient = scoped;
        await scoped.get("/slow");
      }, Date.now() + 50), /job deadline/);
      await assert.rejects(scopedClient!.post("/implement"), /job deadline/);
      assert.equal(request.mock.callCount(), 1);
    } finally { clearTimeout(keepAlive); }
  });

  for (const path of ["sequential", "task discovery", "task completion"] as const) {
    test(`${path} polling stops on cancellation during its wait`, async (t) => {
      const api = client();
      const parent = new AbortController();
      const request = t.mock.method(api, "request", async () => ({ data: [] }));
      const task = newModelResult({ agent_alias: "synthetic", model_name: "synthetic" }, 1, "single");
      task.taskId = path === "task completion" ? "task" : null;
      const pending = withE2EWork<unknown>(api, parent.signal, scoped => {
        if (path === "sequential") return waitForPlanIssueCondition("draft", scoped, () => false);
        if (path === "task discovery") return waitForTasks([task], "repo", scoped);
        return pollTasksToCompletion([task], scoped);
      });
      await new Promise(resolve => setImmediate(resolve));
      parent.abort(new Error("poll cancelled"));
      await assert.rejects(pending, /poll cancelled/);
      assert.equal(request.mock.callCount(), path === "sequential" ? 1 : 0);
    });
  }
});
