import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { platform, tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { test } from "node:test";
import { RUNNER_PROTOCOL_VERSION, createInProcessRunnerChannelPair, type RunnerSideChannel } from "@propr/shared";
import { attachToSupervisor, openAttachEndpoint } from "./attach.js";

test("a replacement started from another working directory reaches a supervisor whose state directory was given relatively", { skip: platform() === "win32" }, async (t) => {
  const work = realpathSync(mkdtempSync(join(tmpdir(), "propr-attach-")));
  const elsewhere = join(work, "elsewhere");
  mkdirSync(join(work, "state"), { mode: 0o700 });
  mkdirSync(elsewhere);
  const originalCwd = process.cwd();
  t.after(() => { process.chdir(originalCwd); rmSync(work, { recursive: true, force: true }); });

  // The supervisor runs from `work` with `--state-dir state`.
  process.chdir(work);
  const accepted: RunnerSideChannel[] = [];
  const endpoint = await openAttachEndpoint("state", (channel) => {
    accepted.push(channel);
    channel.send({ type: "hello", protocolVersion: RUNNER_PROTOCOL_VERSION } as never);
  });
  t.after(() => endpoint.close());
  const recorded = (JSON.parse(readFileSync(join(work, "state", "attach.json"), "utf8")) as { path: string }).path;
  assert.ok(isAbsolute(recorded), `the endpoint is recorded absolutely, got ${recorded}`);

  // The replacement runs from elsewhere with the absolute state directory.
  process.chdir(elsewhere);
  const pair = createInProcessRunnerChannelPair();
  const received: unknown[] = [];
  pair.instance.onMessage(message => received.push(message));
  const outcome = attachToSupervisor(join(work, "state"), pair.runner);
  const deadline = Date.now() + 5_000;
  while (received.length === 0 && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(accepted.length, 1, "the supervisor accepted the replacement's connection");
  assert.equal((received[0] as { type?: string } | undefined)?.type, "hello", "the supervisor's hello reached the instance");
  pair.instance.close("instance done");
  assert.equal(await outcome, "relayed");
});
