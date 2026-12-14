import assert from "node:assert/strict";
import test from "node:test";
import { ACCEPTANCE_LEASE_MS, checkGraceExpiryRemovesRun, type RunnerAcceptanceTarget } from "./testing/runnerAcceptance.js";
import type { TestInstance } from "./testing/testInstance.js";

// Model a runner on a different clock with a slow startup. The report's
// expiry (not when Docker finally removed the container) proves the extension.
function target(extensionMs: number): RunnerAcceptanceTarget {
  let dropped = false;
  let id = "";
  let deadline = 0;
  const now = 123_456;
  const graceMs = 5_000;
  return {
    graceMs,
    async containers() { return dropped ? [] : ["held"]; },
    async drop() {
      assert.ok(deadline > now && deadline < now + graceMs);
      dropped = true;
    },
    async connect() {
      if (!dropped) return {
        async request(request: { op: string; runId: string; leaseMs: number }) {
          if (request.op === "start") {
            id = request.runId;
            assert.equal(request.leaseMs, ACCEPTANCE_LEASE_MS);
            return {};
          }
          assert.equal(request.op, "renew-lease");
          assert.equal(request.runId, id);
          deadline = now + request.leaseMs;
          return { leaseExpiresAt: deadline };
        },
      } as unknown as TestInstance;
      return {
        hello: Promise.resolve({ runs: [] }),
        reaped: [{ runId: id, reason: "lease-expired", leaseExpiredAt: Math.max(deadline, now + extensionMs), reapedAt: now + 30_000 }],
        async waitFor(condition: () => boolean) { assert.ok(condition()); },
        runEvents: () => [{ kind: "lifecycle", state: "exited", exitCode: 0 }],
        async request() { return {}; },
      } as unknown as TestInstance;
    },
  };
}

test("grace acceptance requires the full extension even when removal is slow", async () => {
  for (const extension of [0, 4_999]) {
    await assert.rejects(checkGraceExpiryRemovesRun(target(extension), "fixture"), /disconnect extended/);
  }
  await checkGraceExpiryRemovesRun(target(5_000), "fixture");
});
