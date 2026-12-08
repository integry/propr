import assert from "node:assert/strict";
import { test } from "node:test";
import { RestartInProgressError } from "./flyUpdate.js";
import { holdRestart, readRunningWork } from "./flyUpdateCommand.js";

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

test("the restart hold is taken with a POST, reports current work, and is released with a DELETE", async () => {
  const calls: string[] = [];
  const fetchImpl = (async (input: string | URL, init?: RequestInit) => {
    calls.push(`${init?.method} ${String(input)}`);
    if (init?.method === "DELETE") return new Response(JSON.stringify({ held: false }), { status: 200 });
    return new Response(JSON.stringify({ holdId: "hold-1", held: true, expiresAt: null, blockers: [{ signal: "agent_runs", detail: "1 active agent run" }], unreadable: [] }), { status: 200 });
  }) as typeof fetch;
  const hold = await holdRestart("https://my-propr.fly.dev", "gh-token", { fetchImpl });
  assert.equal(hold?.held, true);
  assert.deepEqual(hold?.blockers, [{ signal: "agent_runs", detail: "1 active agent run" }]);
  await hold?.release();
  assert.deepEqual(calls, ["POST https://my-propr.fly.dev/api/admin/updates/restart-hold", "DELETE https://my-propr.fly.dev/api/admin/updates/restart-hold?holdId=hold-1"]);
});

test("an unread work source, an instance without the hold, or no sign-in leaves the work unknown", async () => {
  const unread = (async () => new Response(JSON.stringify({ held: true, blockers: [], unreadable: [{ signal: "unavailable", detail: "could not read database work" }] }), { status: 200 })) as typeof fetch;
  assert.equal((await holdRestart("https://my-propr.fly.dev", "gh-token", { fetchImpl: unread }))?.blockers, null);
  const older = (async () => new Response("Not found", { status: 404 })) as typeof fetch;
  assert.equal(await holdRestart("https://my-propr.fly.dev", "gh-token", { fetchImpl: older }), null);
  assert.equal(await holdRestart("https://my-propr.fly.dev", undefined), null);
});

test("a hold another update owns is reported, not taken for an instance without the hold", async () => {
  const busy = (async () => new Response(JSON.stringify({ error: "Another update or rollback is restarting the instance.", code: "RESTART_IN_PROGRESS" }), { status: 409 })) as typeof fetch;
  await assert.rejects(holdRestart("https://my-propr.fly.dev", "gh-token", { fetchImpl: busy }), RestartInProgressError);
});

test("the hold's expiry is carried over, on this machine's clock", async () => {
  // The instance's clock runs ten minutes ahead of this one; its hold has five minutes left.
  const server = NOW + 10 * 60_000;
  const answer = (headers: Record<string, string>, body: Record<string, unknown> = {}) => (async () => new Response(JSON.stringify({
    holdId: "hold-1", held: true, expiresAt: new Date(server + 5 * 60_000).toISOString(), blockers: [], unreadable: [], ...body,
  }), { status: 200, headers })) as typeof fetch;
  const skewed = await holdRestart("https://my-propr.fly.dev", "gh-token", { fetchImpl: answer({ Date: new Date(server).toUTCString() }), now: () => NOW });
  assert.equal(skewed?.expiresAt, NOW + 5 * 60_000 - 1_000, "five minutes from now here, a second early for the header's resolution");
  const undated = await holdRestart("https://my-propr.fly.dev", "gh-token", { fetchImpl: answer({}), now: () => NOW });
  assert.equal(undated?.expiresAt, server + 5 * 60_000, "as reported, without the instance's clock");
  const unheld = await holdRestart("https://my-propr.fly.dev", "gh-token", { fetchImpl: answer({}, { holdId: null, held: false, expiresAt: null }), now: () => NOW });
  assert.equal(unheld?.expiresAt, null);
});
