import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Socket } from "node:net";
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

/** The runner end of an in-process pair, made to look like a transport whose reader is slow. */
function slowChannel(runner: RunnerSideChannel) {
  const state = { buffered: 0, drainWaiters: [] as Array<() => void> };
  const channel: RunnerSideChannel = {
    send: message => runner.send(message),
    onMessage: listener => runner.onMessage(listener),
    onClose: listener => runner.onClose(listener),
    close: reason => runner.close(reason),
    get closed() { return runner.closed; },
    get bufferedBytes() { return state.buffered; },
    whenDrained: listener => { state.drainWaiters.push(listener); },
  };
  return { channel, state };
}

async function until(condition: () => boolean, what: string, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

test("the relay stops reading the supervisor while the instance's channel is backed up", { skip: platform() === "win32" }, async (t) => {
  const work = realpathSync(mkdtempSync(join(tmpdir(), "propr-attach-")));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  let supervisorSide: RunnerSideChannel | undefined;
  const endpoint = await openAttachEndpoint(work, (channel) => {
    supervisorSide = channel;
    channel.send({ type: "hello", protocolVersion: RUNNER_PROTOCOL_VERSION } as never);
  });
  t.after(() => endpoint.close());
  const pair = createInProcessRunnerChannelPair();
  t.after(() => pair.instance.close("test over"));
  const slow = slowChannel(pair.runner);
  const received: Array<{ type?: string; runId?: string }> = [];
  pair.instance.onMessage(message => received.push(message as never));
  const outcome = attachToSupervisor(work, slow.channel);
  await until(() => received.length === 1, "hello");

  slow.state.buffered = 64 * 1024 * 1024;
  const reaped = (runId: string) => ({ type: "run-reaped", report: { runId, reason: "lease-expired", leaseExpiredAt: 1, reapedAt: 2, whileDown: false } }) as const;
  supervisorSide!.send(reaped("a"));
  await until(() => received.length === 2, "the message that found the channel backed up");
  assert.equal(slow.state.drainWaiters.length, 1);
  supervisorSide!.send(reaped("b"));
  await new Promise(resolve => setTimeout(resolve, 200));
  assert.equal(received.length, 2, "nothing more is read from the supervisor until the channel drains");
  assert.equal(typeof supervisorSide!.bufferedBytes, "number", "the supervisor's side reports its own backlog, which its forwards pause on");

  slow.state.buffered = 0;
  for (const waiter of slow.state.drainWaiters.splice(0)) waiter();
  await until(() => received.length === 3, "the message held back");
  pair.instance.close("instance done");
  assert.equal(await outcome, "relayed");
});

test("a supervisor that stops reading ends the relay with a reason once its backlog passes the bound", { skip: platform() === "win32" }, async (t) => {
  const work = realpathSync(mkdtempSync(join(tmpdir(), "propr-attach-")));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  // A supervising process that says hello and then never reads what the relay sends it.
  const path = join(work, "attach.sock");
  const sockets: Socket[] = [];
  const server = createServer((socket) => {
    sockets.push(socket);
    socket.pause();
    socket.on("error", () => undefined);
    socket.write(`${JSON.stringify({ type: "hello", protocolVersion: RUNNER_PROTOCOL_VERSION })}\n`);
  });
  await new Promise<void>(resolve => server.listen(path, resolve));
  t.after(() => { for (const socket of sockets) socket.destroy(); server.close(); });
  writeFileSync(join(work, "attach.json"), JSON.stringify({ path }));

  const pair = createInProcessRunnerChannelPair();
  t.after(() => pair.instance.close("test over"));
  let closedWith = "";
  pair.instance.onClose((reason) => { closedWith = reason; });
  let hello = false;
  pair.instance.onMessage(() => { hello = true; });
  const limit = 256 * 1024;
  const outcome = attachToSupervisor(work, pair.runner, limit);
  await until(() => hello, "hello");
  const data = Buffer.alloc(512 * 1024, 3).toString("base64");
  for (let index = 0; index < 256 && !closedWith; index += 1) {
    pair.instance.send({ type: "forward", forwardId: "f", connectionId: 1, action: "data", dataBase64: data });
    await new Promise(resolve => setImmediate(resolve));
  }
  await until(() => closedWith !== "", "the relay to end");
  assert.match(closedWith, /the attach relay was ended: more than 262144 bytes were waiting for the supervising runner process/);
  assert.equal(await outcome, "relayed");
});
