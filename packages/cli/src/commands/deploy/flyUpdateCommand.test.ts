import assert from "node:assert/strict";
import { test } from "node:test";
import { readRunningWork } from "./flyUpdateCommand.js";

const NOW = Date.parse("2026-12-07T12:00:00.000Z");

function statusFetch(blockers: Array<{ signal: string; detail: string }>): typeof fetch {
  return (async () => new Response(JSON.stringify({
    status: { enabled: true, idle: false, afterMs: 900_000, checkedAt: new Date(NOW - 10_000).toISOString(), idleSince: null, blockers, nextScheduled: null, wake: [] },
  }), { status: 200, headers: { "Content-Type": "application/json" } })) as typeof fetch;
}

test("a fresh status whose work source could not be read is unknown, not idle", async () => {
  const work = await readRunningWork("https://my-propr.fly.dev", "gh-token", {
    fetchImpl: statusFetch([{ signal: "unavailable", detail: "could not read database" }]),
    now: NOW,
  });
  assert.equal(work, null);
});

test("unread request counters alone do not hide running work", async () => {
  const work = await readRunningWork("https://my-propr.fly.dev", "gh-token", {
    fetchImpl: statusFetch([
      { signal: "unavailable", detail: "could not read API activity from api:1 (no current record)" },
      { signal: "agent_runs", detail: "1 agent run in progress" },
      { signal: "ui_sessions", detail: "1 browser session" },
    ]),
    now: NOW,
  });
  assert.deepEqual(work, [{ signal: "agent_runs", detail: "1 agent run in progress" }]);
});

test("a stale status, a failed read, or no sign-in leaves the work unknown", async () => {
  const stale = (async () => new Response(JSON.stringify({
    status: { enabled: true, idle: false, afterMs: 900_000, checkedAt: new Date(NOW - 5 * 60_000).toISOString(), idleSince: null, blockers: [], nextScheduled: null, wake: [] },
  }), { status: 200 })) as typeof fetch;
  assert.equal(await readRunningWork("https://my-propr.fly.dev", "gh-token", { fetchImpl: stale, now: NOW }), null);
  const denied = (async () => new Response("Forbidden", { status: 403 })) as typeof fetch;
  assert.equal(await readRunningWork("https://my-propr.fly.dev", "gh-token", { fetchImpl: denied, now: NOW }), null);
  assert.equal(await readRunningWork("https://my-propr.fly.dev", undefined), null);
});
