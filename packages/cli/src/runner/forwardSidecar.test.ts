import assert from "node:assert/strict";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { connect, type Socket } from "node:net";
import { PassThrough, Writable } from "node:stream";
import { test, type TestContext } from "node:test";
import type { BackendProcess } from "./backend.js";
import { FORWARD_FRAME, FORWARD_WAITING_CONNECTIONS, ForwardRelay, encodeForwardFrame, forwardSidecarCommand } from "./forwardSidecar.js";

interface Frame { type: number; connection: number; payload: Buffer }

/** The real sidecar script as a local process, with its frames parsed as they arrive. */
function startSidecar(t: TestContext, connectionBufferBytes?: number) {
  const argv = forwardSidecarCommand(0, connectionBufferBytes);
  const child: ChildProcessWithoutNullStreams = spawn(process.execPath, argv.slice(1), { stdio: ["pipe", "pipe", "pipe"] });
  t.after(() => { child.kill("SIGKILL"); });
  const frames: Frame[] = [];
  let dataBytes = 0;
  let pending = Buffer.alloc(0);
  child.stdout.on("data", (chunk: Buffer) => {
    pending = Buffer.concat([pending, chunk]);
    while (pending.length >= 9) {
      const length = pending.readUInt32BE(5);
      if (pending.length < 9 + length) break;
      const frame = { type: pending[0]!, connection: pending.readUInt32BE(1), payload: Buffer.from(pending.subarray(9, 9 + length)) };
      pending = pending.subarray(9 + length);
      if (frame.type === FORWARD_FRAME.data) dataBytes += frame.payload.length;
      else frames.push(frame);
    }
  });
  return { child, frames, get dataBytes() { return dataBytes; } };
}

async function until(condition: () => boolean, timeoutMs: number, what: string): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

async function connectTo(t: TestContext, port: number): Promise<Socket> {
  const socket = connect(port, "127.0.0.1");
  t.after(() => socket.destroy());
  await new Promise<void>((resolve, reject) => { socket.once("connect", resolve); socket.once("error", reject); });
  return socket;
}

test("a sidecar whose output the runner stops reading stops reading the agent's connection, and catches up once read again", async (t) => {
  const sidecar = startSidecar(t);
  await until(() => sidecar.frames.some(frame => frame.type === FORWARD_FRAME.listening), 5000, "listening");
  const port = Number(sidecar.frames.find(frame => frame.type === FORWARD_FRAME.listening)!.payload.toString("utf8"));
  const agent = await connectTo(t, port);
  await until(() => sidecar.frames.some(frame => frame.type === FORWARD_FRAME.open), 5000, "open");

  sidecar.child.stdout.pause();
  const total = 96 * 1024 * 1024;
  const chunk = Buffer.alloc(256 * 1024, 7);
  for (let written = 0; written < total; written += chunk.length) agent.write(chunk);
  // Everything the sidecar would have buffered has had time to arrive; most of it must still wait in the agent's own socket.
  await new Promise(resolve => setTimeout(resolve, 500));
  assert.ok(agent.writableLength > total / 2, `the agent's writes met backpressure (${agent.writableLength} bytes still waiting)`);

  sidecar.child.stdout.resume();
  await until(() => sidecar.dataBytes === total, 30_000, "every byte relayed");
  assert.equal(agent.writableLength, 0);
});

test("a connection whose agent stops reading is ended with a reason once its buffer is full, and the others keep working", async (t) => {
  const limit = 256 * 1024;
  const sidecar = startSidecar(t, limit);
  await until(() => sidecar.frames.some(frame => frame.type === FORWARD_FRAME.listening), 5000, "listening");
  const port = Number(sidecar.frames.find(frame => frame.type === FORWARD_FRAME.listening)!.payload.toString("utf8"));
  const stalled = await connectTo(t, port);
  stalled.pause();
  stalled.on("error", () => undefined);
  await until(() => sidecar.frames.filter(frame => frame.type === FORWARD_FRAME.open).length === 1, 5000, "first open");
  const healthy = await connectTo(t, port);
  await until(() => sidecar.frames.filter(frame => frame.type === FORWARD_FRAME.open).length === 2, 5000, "second open");
  const [stalledId, healthyId] = sidecar.frames.filter(frame => frame.type === FORWARD_FRAME.open).map(frame => frame.connection);

  const chunk = Buffer.alloc(64 * 1024, 1);
  for (let sent = 0; sent < 64 * 1024 * 1024 && !sidecar.frames.some(frame => frame.type === FORWARD_FRAME.close); sent += chunk.length) {
    sidecar.child.stdin.write(encodeForwardFrame(FORWARD_FRAME.data, stalledId!, chunk));
    if (sent % (4 * 1024 * 1024) === 0) await new Promise(resolve => setImmediate(resolve));
  }
  await until(() => sidecar.frames.some(frame => frame.type === FORWARD_FRAME.close), 10_000, "the stalled connection to end");
  const close = sidecar.frames.find(frame => frame.type === FORWARD_FRAME.close)!;
  assert.equal(close.connection, stalledId);
  assert.match(close.payload.toString("utf8"), /more than 262144 bytes from the instance were waiting for the agent/);
  assert.ok(!sidecar.frames.some(frame => frame.type === FORWARD_FRAME.end && frame.connection === stalledId), "one close frame carries the reason");

  const received = new Promise<string>(resolve => healthy.once("data", data => resolve(data.toString("utf8"))));
  sidecar.child.stdin.write(encodeForwardFrame(FORWARD_FRAME.data, healthyId!, Buffer.from("still here")));
  assert.equal(await received, "still here");
});

function fakeSidecar(stdin: Writable): BackendProcess & { stdout: PassThrough } {
  return { stdin, stdout: new PassThrough(), stderr: new PassThrough(), exited: new Promise(() => undefined), kill: () => undefined };
}

test("a forward whose sidecar stops taking the instance's bytes is ended with a reason once past its bound", () => {
  // A sidecar that never reads its stdin.
  const stdin = new Writable({ highWaterMark: 1024, write: () => undefined });
  const sidecar = fakeSidecar(stdin);
  const ended: Array<[number, string | undefined]> = [];
  const relay = new ForwardRelay(sidecar, { onOpen: () => undefined, onData: () => undefined, onEnd: (connection, reason) => ended.push([connection, reason]) }, 100_000);
  sidecar.stdout.write(encodeForwardFrame(FORWARD_FRAME.open, 1));
  sidecar.stdout.write(encodeForwardFrame(FORWARD_FRAME.open, 2));
  for (let index = 0; index < 20 && ended.length === 0; index += 1) relay.write(1, Buffer.alloc(10_000));
  assert.deepEqual(ended.map(([connection]) => connection), [1, 2]);
  assert.match(ended[0]![1]!, /the forward was ended: more than 100000 bytes from the instance were waiting/);
  const length = stdin.writableLength;
  relay.write(1, Buffer.alloc(10_000));
  assert.equal(stdin.writableLength, length, "nothing more is buffered for an ended forward");
});

test("pausing a relay stops reading its sidecar's output until it is resumed", () => {
  const sidecar = fakeSidecar(new PassThrough());
  const relay = new ForwardRelay(sidecar, { onOpen: () => undefined, onData: () => undefined, onEnd: () => undefined });
  relay.pause();
  assert.equal(sidecar.stdout.isPaused(), true);
  relay.resume();
  assert.equal(sidecar.stdout.isPaused(), false);
});

test("while its output is backed up a sidecar announces no new connections, refuses those past its bound, and announces the waiting ones once read again", async (t) => {
  const sidecar = startSidecar(t);
  await until(() => sidecar.frames.some(frame => frame.type === FORWARD_FRAME.listening), 5000, "listening");
  const port = Number(sidecar.frames.find(frame => frame.type === FORWARD_FRAME.listening)!.payload.toString("utf8"));
  const filler = await connectTo(t, port);
  await until(() => sidecar.frames.some(frame => frame.type === FORWARD_FRAME.open), 5000, "open");

  // The runner stops reading: one connection's bytes back the sidecar's stdout up.
  sidecar.child.stdout.pause();
  filler.write(Buffer.alloc(4 * 1024 * 1024, 3));
  await new Promise(resolve => setTimeout(resolve, 300));

  // Connection churn without a byte of data meanwhile.
  const churn = 3 * FORWARD_WAITING_CONNECTIONS;
  let refused = 0;
  for (let index = 0; index < churn; index += 1) {
    const socket = connect(port, "127.0.0.1");
    t.after(() => socket.destroy());
    socket.on("error", () => undefined);
    await new Promise<void>(resolve => socket.once("connect", resolve));
    // A refused connection is closed by the sidecar at once.
    if (index >= FORWARD_WAITING_CONNECTIONS) {
      let closed = false;
      socket.once("close", () => { closed = true; refused += 1; });
      socket.resume();
      await until(() => closed, 5000, `connection ${index} past the bound to be refused`);
    }
  }
  assert.equal(refused, churn - FORWARD_WAITING_CONNECTIONS, "connections past the bound are refused while stdout is backed up");

  sidecar.child.stdout.resume();
  await until(() => sidecar.frames.filter(frame => frame.type === FORWARD_FRAME.open).length === 1 + FORWARD_WAITING_CONNECTIONS, 10_000, "the waiting connections announced");
  await new Promise(resolve => setTimeout(resolve, 200));
  assert.equal(sidecar.frames.filter(frame => frame.type === FORWARD_FRAME.open).length, 1 + FORWARD_WAITING_CONNECTIONS, "refused connections are never announced");
  assert.equal(sidecar.dataBytes, 4 * 1024 * 1024);
});

test("a half-closed connection the sidecar then ends for overflow is reported again, with the reason", async (t) => {
  const limit = 64 * 1024;
  const argv = forwardSidecarCommand(0, limit);
  const child = spawn(process.execPath, argv.slice(1), { stdio: ["pipe", "pipe", "pipe"] });
  t.after(() => { child.kill("SIGKILL"); });
  const process_: BackendProcess = {
    stdin: child.stdin, stdout: child.stdout, stderr: child.stderr,
    exited: new Promise(resolve => child.once("exit", code => resolve(code))), kill: () => { child.kill(); },
  };
  const ended: Array<[number, string | undefined]> = [];
  const relay = new ForwardRelay(process_, { onOpen: () => undefined, onData: () => undefined, onEnd: (connection, reason) => ended.push([connection, reason]) });
  t.after(() => relay.close());
  const port = await relay.ready;

  const agent = await connectTo(t, port);
  agent.on("error", () => undefined);
  agent.pause();
  agent.end("request");
  await until(() => ended.length === 1, 5000, "the agent's half-close");
  assert.deepEqual(ended, [[1, undefined]]);

  // The agent does not read its response; the sidecar ends the connection once past its bound.
  for (let index = 0; index < 256 && ended.length === 1; index += 1) {
    relay.write(1, Buffer.alloc(limit));
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  await until(() => ended.length === 2, 5000, "the abnormal end");
  assert.equal(ended[1]![0], 1);
  assert.match(ended[1]![1]!, /the forwarded connection was ended: more than 65536 bytes from the instance were waiting/);
});

test("a connection the agent resets after half-closing it is reported again, with the reason", async (t) => {
  const child = spawn(process.execPath, forwardSidecarCommand(0).slice(1), { stdio: ["pipe", "pipe", "pipe"] });
  t.after(() => { child.kill("SIGKILL"); });
  const process_: BackendProcess = {
    stdin: child.stdin, stdout: child.stdout, stderr: child.stderr,
    exited: new Promise(resolve => child.once("exit", code => resolve(code))), kill: () => { child.kill(); },
  };
  const ended: Array<[number, string | undefined]> = [];
  const relay = new ForwardRelay(process_, { onOpen: () => undefined, onData: () => undefined, onEnd: (connection, reason) => ended.push([connection, reason]) });
  t.after(() => relay.close());
  const port = await relay.ready;

  // The agent sends its FIN and keeps its receiving direction open.
  const agent = connect({ port, host: "127.0.0.1", allowHalfOpen: true });
  t.after(() => agent.destroy());
  agent.on("error", () => undefined);
  await new Promise<void>((resolve) => { agent.once("connect", resolve); });
  agent.end("request");
  await until(() => ended.length === 1, 5000, "the agent's half-close");
  assert.deepEqual(ended, [[1, undefined]]);

  // Before the instance finished its response, the agent resets the connection.
  agent.resetAndDestroy();
  for (let index = 0; index < 256 && ended.length === 1; index += 1) {
    relay.write(1, Buffer.from("response"));
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  await until(() => ended.length === 2, 5000, "the abnormal end");
  assert.equal(ended[1]![0], 1);
  assert.match(ended[1]![1]!, /the forwarded connection was ended: its socket failed \((ECONNRESET|EPIPE)\)/);
  // The sidecar itself, and its other connections, go on.
  const other = await connectTo(t, port);
  other.end("more");
  await until(() => ended.some(([connection, reason]) => connection === 2 && reason === undefined), 5000, "a later connection's normal end");
});

test("a forward ended past its bound reports the reason for a connection the run had already half-closed", () => {
  const stdin = new Writable({ highWaterMark: 1024, write: () => undefined });
  const sidecar = fakeSidecar(stdin);
  const ended: Array<[number, string | undefined]> = [];
  const relay = new ForwardRelay(sidecar, { onOpen: () => undefined, onData: () => undefined, onEnd: (connection, reason) => ended.push([connection, reason]) }, 100_000);
  sidecar.stdout.write(encodeForwardFrame(FORWARD_FRAME.open, 1));
  sidecar.stdout.write(encodeForwardFrame(FORWARD_FRAME.end, 1));
  assert.deepEqual(ended, [[1, undefined]]);
  for (let index = 0; index < 20 && ended.length === 1; index += 1) relay.write(1, Buffer.alloc(10_000));
  assert.equal(ended.length, 2);
  assert.equal(ended[1]![0], 1);
  assert.match(ended[1]![1]!, /the forward was ended: more than 100000 bytes from the instance were waiting/);
});

test("a forward closed normally does not report a half-closed connection again", () => {
  const sidecar = fakeSidecar(new PassThrough());
  const ended: Array<[number, string | undefined]> = [];
  const relay = new ForwardRelay(sidecar, { onOpen: () => undefined, onData: () => undefined, onEnd: (connection, reason) => ended.push([connection, reason]) });
  sidecar.stdout.write(encodeForwardFrame(FORWARD_FRAME.open, 1));
  sidecar.stdout.write(encodeForwardFrame(FORWARD_FRAME.end, 1));
  sidecar.stdout.write(encodeForwardFrame(FORWARD_FRAME.open, 2));
  relay.close();
  assert.deepEqual(ended, [[1, undefined], [2, undefined]]);
});

/** A fake sidecar whose exit the test decides. */
function exitingSidecar(): BackendProcess & { stdin: PassThrough; stdout: PassThrough; stderr: PassThrough; exit(code: number | null): Promise<void> } {
  let resolveExit!: (code: number | null) => void;
  const exited = new Promise<number | null>(resolve => { resolveExit = resolve; });
  return {
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), exited, kill: () => undefined,
    async exit(code) { resolveExit(code); await exited; await new Promise(resolve => setImmediate(resolve)); },
  };
}

test("a sidecar that exits on its own ends every connection with a reason, including one the run had already half-closed", async () => {
  const sidecar = exitingSidecar();
  const ended: Array<[number, string | undefined]> = [];
  const relay = new ForwardRelay(sidecar, { onOpen: () => undefined, onData: () => undefined, onEnd: (connection, reason) => ended.push([connection, reason]) });
  sidecar.stdout.write(encodeForwardFrame(FORWARD_FRAME.listening, 0, Buffer.from("4000")));
  assert.equal(await relay.ready, 4000);
  sidecar.stdout.write(encodeForwardFrame(FORWARD_FRAME.open, 1));
  sidecar.stdout.write(encodeForwardFrame(FORWARD_FRAME.end, 1));
  sidecar.stdout.write(encodeForwardFrame(FORWARD_FRAME.open, 2));
  assert.deepEqual(ended, [[1, undefined]], "the agent's half-close is a normal end");
  sidecar.stderr.write("boom");
  await new Promise(resolve => setImmediate(resolve));
  await sidecar.exit(1);
  assert.deepEqual(ended.map(([connection]) => connection), [1, 1, 2]);
  for (const [, reason] of ended.slice(1)) assert.match(reason!, /the forward was ended: its sidecar exited \(1\): boom/);
  const written = sidecar.stdin.readableLength;
  relay.write(1, Buffer.from("response"));
  assert.equal(sidecar.stdin.readableLength, written, "nothing is sent to a sidecar that is gone");
});

test("a sidecar exiting after the runner closed its forward reports nothing more", async () => {
  const sidecar = exitingSidecar();
  const ended: Array<[number, string | undefined]> = [];
  const relay = new ForwardRelay(sidecar, { onOpen: () => undefined, onData: () => undefined, onEnd: (connection, reason) => ended.push([connection, reason]) });
  const ready = relay.ready.catch(() => undefined);
  sidecar.stdout.write(encodeForwardFrame(FORWARD_FRAME.open, 1));
  sidecar.stdout.write(encodeForwardFrame(FORWARD_FRAME.end, 1));
  relay.close();
  await sidecar.exit(null);
  await ready;
  assert.deepEqual(ended, [[1, undefined]]);
});
