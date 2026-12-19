import assert from "node:assert/strict";
import { mock, test } from "node:test";
import type { SystemStatus } from "../api/index.js";
import { displaySystemStatus, formatRunnerStatusLines } from "./systemCommands.js";

const base: SystemStatus = {
  api: "healthy", redis: "connected", daemon: "running", worker: "running", githubAuth: "connected", claudeAuth: "connected",
  timestamp: "2026-12-13T12:00:00.000Z",
};

const runners: NonNullable<SystemStatus["runners"]> = [
  { id: "docker", kind: "docker", connection: "not_applicable", health: "ok", running: 1, waiting: 0, effectiveLimit: 4, usedBy: ["claude", "codex"], atLimitSince: null },
  { id: "mac-mini", kind: "remote", connection: "disconnected", health: "disconnected", running: 0, waiting: 2, effectiveLimit: 2, usedBy: ["claude"], atLimitSince: null },
  { id: "hetzner", kind: "plugin", connection: "connected", health: "at_limit", running: 3, waiting: 1, effectiveLimit: 3, usedBy: [], atLimitSince: "2026-12-13T11:50:00.000Z" },
  { id: "spare", kind: "remote", connection: "pending", health: "disabled", running: 0, waiting: 0, effectiveLimit: null, usedBy: [], atLimitSince: null },
];

function render(status: SystemStatus): string[] {
  const log = mock.method(console, "log", () => {});
  try {
    displaySystemStatus(status);
    return log.mock.calls.map(call => String(call.arguments[0]));
  } finally {
    log.mock.restore();
  }
}

test("each runner gets a row with kind, connection, health, running/limit, waiting and the agents using it", () => {
  const lines = formatRunnerStatusLines(runners);
  assert.equal(lines[0], "Runners");
  assert.match(lines[1], /^ {2}docker +docker +not_applicable +\[OK\] ok +1\/4 running +0 waiting +used by claude, codex$/);
  assert.match(lines[2], /^ {2}mac-mini +remote +disconnected +\[!!\] disconnected +0\/2 running +2 waiting +used by claude$/);
  assert.match(lines[3], /^ {2}hetzner +plugin +connected +\[!!\] at_limit since .+ +3\/3 running +1 waiting +used by no agent$/);
  assert.match(lines[4], /^ {2}spare +remote +pending +\[--\] disabled +0\/— running/);
  assert.deepEqual(formatRunnerStatusLines([]), []);
});

test("the status view prints the runner rows and the server's runner warnings", () => {
  const text = render({
    ...base, runners,
    warnings: [{ type: "runner_disconnected", message: "Runner mac-mini is disconnected; 2 launch(es) wait for it." }],
  }).join("\n");
  assert.match(text, /^Runners$/m);
  assert.match(text, /^ {2}mac-mini .*\[!!\] disconnected/m);
  assert.match(text, /Some components require attention\./);
  assert.match(text, /^ {2}- Runner mac-mini is disconnected; 2 launch\(es\) wait for it\.$/m);
});

test("a server without runners prints no runner section", () => {
  const text = render(base).join("\n");
  assert.doesNotMatch(text, /^Runners$/m);
  assert.match(text, /All systems operational\./);
});

test("propr status reads the stack's runner rows, and leaves them out when the API does not answer", async () => {
  const { readStackRunners } = await import("./stackCommands.js");
  assert.deepEqual(await readStackRunners(async () => ({ runners })), runners);
  assert.equal(await readStackRunners(async () => { throw new Error("ECONNREFUSED"); }), undefined);
  assert.equal(await readStackRunners(() => new Promise(() => undefined), 10), undefined, "a hung API does not hold up local status");
  assert.equal(await readStackRunners(async () => ({})), undefined);
});
