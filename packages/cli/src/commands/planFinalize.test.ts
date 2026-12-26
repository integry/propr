import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createPlanCommand } from "./planCommands.js";
import { LOGIN_REQUIRED_ERROR } from "../utils/apiErrorPresentation.js";

const draftId = "1b71eef3-b776-4972-993c-ffd2c0fb3142";
const accepted = { success: true, status: "executing", message: "Plan execution started" };
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/** Real CLI action and API client; no request can leave the process, and no
 * credentials/config are read from the user's home. */
async function run(args: string[], response: Response) {
  const requests: Array<{ path: string; method: string; body: unknown }> = [];
  const stdout: string[] = [];
  const stderr: string[] = [];
  const home = mkdtempSync(join(tmpdir(), "propr-finalize-cli-"));
  const old = { home: process.env.HOME, fetch: globalThis.fetch, log: console.log, error: console.error, exit: process.exit, code: process.exitCode };
  class ActionExit extends Error { constructor(readonly code: number) { super(`exit ${code}`); } }
  let exitCode = 0;
  try {
    process.env.HOME = home;
    process.exitCode = undefined;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      requests.push({ path: new URL(String(input)).pathname, method: init?.method ?? "GET", body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined });
      assert.equal(requests.length, 1, "command must not make any additional requests");
      return response;
    }) as typeof fetch;
    console.log = (...values: unknown[]) => { stdout.push(values.map(String).join(" ")); };
    console.error = (...values: unknown[]) => { stderr.push(values.map(String).join(" ")); };
    process.exit = ((code?: number) => { throw new ActionExit(Number(code ?? 0)); }) as typeof process.exit;
    try { await createPlanCommand().parseAsync(args, { from: "user" }); }
    catch (error) {
      if (!(error instanceof ActionExit)) throw error;
      exitCode = error.code;
    }
    exitCode ||= Number(process.exitCode ?? 0);
  } finally {
    if (old.home === undefined) delete process.env.HOME; else process.env.HOME = old.home;
    globalThis.fetch = old.fetch;
    console.log = old.log;
    console.error = old.error;
    process.exit = old.exit;
    process.exitCode = old.code;
    rmSync(home, { recursive: true, force: true });
  }
  return { requests, exitCode, stdout: stdout.join("\n"), stderr: stderr.join("\n") };
}

const finalizeRequest = { path: "/api/planner/finalize", method: "POST", body: { draftId } };
const finalize = (response: Response, asJson = false) => run(["finalize", draftId, ...(asJson ? ["--json"] : [])], response);

function assertFollowup(stdout: string) {
  assert.ok(stdout.includes(`propr plan get ${draftId}`));
  assert.ok(stdout.includes(`propr plan issues ${draftId}`));
}

test("202 finalize truthfully reports a background start, never completion, and points to real follow-up commands", async () => {
  const result = await finalize(json(accepted, 202));
  assert.equal(result.exitCode, 0);
  assert.equal(result.stderr, "");
  assert.deepEqual(result.requests, [finalizeRequest]);
  assert.match(result.stdout, /publishing started in the background/i);
  assert.match(result.stdout, /not.*confirmed/i);
  assertFollowup(result.stdout);
  assert.doesNotMatch(result.stdout, /Created .*GitHub issue\(s\)|already finalized|undefined/i);
});

test("--json is the unmodified accepted response without human progress text", async () => {
  const result = await finalize(json(accepted, 202), true);
  assert.equal(result.exitCode, 0);
  assert.equal(result.stderr, "");
  assert.deepEqual(result.requests, [finalizeRequest]);
  assert.deepEqual(JSON.parse(result.stdout), accepted);
});

test("explicit legacy completion count and already-finalized responses still work", async () => {
  for (const [body, message] of [
    [{ success: true, issuesCreated: 4 }, "Created 4 GitHub issue(s)."],
    [{ success: true, issuesCreated: 0 }, "Created 0 GitHub issue(s)."],
    [{ success: true, alreadyExecuted: true }, "Plan was already finalized."],
    [{ success: true, alreadyExecuted: true, status: "merged", issuesCreated: 0, message: "Plan already finalized" }, "Plan was already finalized."],
  ] as const) {
    const result = await finalize(json(body));
    assert.equal(result.exitCode, 0);
    assert.ok(result.stdout.includes(message));
    assert.deepEqual(result.requests, [finalizeRequest]);
    const machine = await finalize(json(body), true);
    assert.deepEqual(JSON.parse(machine.stdout), body);
  }
});

test("no invented issue count or completed status for accepted or incomplete legacy responses", async () => {
  for (const body of [
    { success: true },
    { success: true, results: [{ issueNumber: 1, title: "A" }] },
    { success: true, issuesCreated: "4" },
    { success: true, issuesCreated: -1 },
    { ...accepted, issuesCreated: 4, alreadyExecuted: true },
  ]) {
    const result = await finalize(json(body));
    assert.equal(result.exitCode, 0);
    assertFollowup(result.stdout);
    assert.doesNotMatch(result.stdout, /Created .*GitHub issue\(s\)|already finalized|undefined/i);
  }
});

test("refused, invalid, and HTTP error responses never claim success and have nonzero exit", async () => {
  for (const [response, expected] of [
    [json({ success: false, message: "Publishing refused" }), /Publishing refused/],
    [json({}), /not accepted|invalid.*response/i],
    [json(null), /not accepted|invalid.*response/i],
    [json({ error: "Draft is already being executed" }, 409), /Draft is already being executed/],
    [json({ error: "Draft not found" }, 404), /Draft not found/],
    [json({ error: "Unauthorized" }, 401), new RegExp(LOGIN_REQUIRED_ERROR.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))],
    [json({ error: "Forbidden" }, 403), /Access denied/],
  ] as const) {
    const result = await finalize(response, true);
    assert.equal(result.exitCode, 1);
    assert.match(result.stderr, expected);
    assert.equal(result.stdout, "");
    assert.deepEqual(result.requests, [finalizeRequest]);
  }
});

test("the suggested get and issues commands really read the current status and published issues", async () => {
  const status = await run(["get", draftId], json({ draft_id: draftId, name: "Fixture plan", repository: "acme/repo", status: "executing", created_at: "2026-01-01", updated_at: "2026-01-01" }));
  assert.equal(status.exitCode, 0);
  assert.match(status.stdout, /Status:\s+Executing/);
  assert.deepEqual(status.requests, [{ path: `/api/planner/drafts/${draftId}`, method: "GET", body: undefined }]);
  const issues = [{ issue_number: 42, status: "pending", model_name: null, task_id: null }];
  const published = await run(["issues", draftId, "--json"], json(issues));
  assert.equal(published.exitCode, 0);
  assert.deepEqual(JSON.parse(published.stdout), issues);
  assert.deepEqual(published.requests, [{ path: `/api/planner/drafts/${draftId}/issues`, method: "GET", body: undefined }]);
});
