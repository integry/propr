import assert from "node:assert/strict";
import { appendFileSync, existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { DEFAULT_RUNNER_SPOOL_CAP_BYTES, type RunnerRunEvent } from "@propr/shared";
import { RunSpool } from "./spool.js";

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), "propr-spool-"));
}

function output(text: string, streamOffset = 0): RunnerRunEvent {
  return { kind: "output", stream: "stdout", streamOffset, dataBase64: Buffer.from(text).toString("base64") };
}

function text(event: RunnerRunEvent): string {
  assert.equal(event.kind, "output");
  return Buffer.from(event.dataBase64, "base64").toString("utf8");
}

test("the default spool cap is 64 MiB per run", (t) => {
  const dir = tempDir();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  assert.equal(DEFAULT_RUNNER_SPOOL_CAP_BYTES, 64 * 1024 * 1024);
  assert.equal(RunSpool.create(join(dir, "spool")).capBytes, DEFAULT_RUNNER_SPOOL_CAP_BYTES);
});

test("records are read back from any offset and acknowledged records are deleted", (t) => {
  const dir = tempDir();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const spool = RunSpool.create(join(dir, "spool"), { segmentBytes: 64 });
  const records = ["alpha", "beta", "gamma", "delta", "epsilon"].map((value, index) => spool.append(output(value, index)));
  for (let index = 1; index < records.length; index++) assert.equal(records[index].offset, records[index - 1].end);
  assert.deepEqual(spool.readFrom(records[2].offset, Infinity).map(record => text(record.event)), ["gamma", "delta", "epsilon"]);

  const segmentsBefore = readdirSync(join(dir, "spool", "segments")).length;
  assert.ok(segmentsBefore > 1, "small segments roll over");
  spool.ack(records[3].end);
  assert.equal(spool.ackedOffset, records[3].end);
  assert.deepEqual(spool.readFrom(0, Infinity).map(record => text(record.event)), ["epsilon"]);
  assert.ok(readdirSync(join(dir, "spool", "segments")).length < segmentsBefore, "acknowledged segments are deleted");
});

test("a reopened spool resumes after the acknowledged offset and drops a partly written record", (t) => {
  const dir = tempDir();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const first = RunSpool.create(join(dir, "spool"), { segmentBytes: 80 });
  const records = ["one", "two", "three", "four"].map(value => first.append(output(value)));
  first.ack(records[1].end);
  first.close();
  // A runner killed mid-write leaves half a record at the end of the last segment.
  const segments = readdirSync(join(dir, "spool", "segments")).sort((a, b) => Number.parseInt(a) - Number.parseInt(b));
  appendFileSync(join(dir, "spool", "segments", segments[segments.length - 1]), '{"kind":"output","str');

  const reopened = RunSpool.open(join(dir, "spool"), { segmentBytes: 80 });
  assert.equal(reopened.ackedOffset, records[1].end);
  assert.equal(reopened.endOffset, records[3].end);
  assert.deepEqual(reopened.readFrom(reopened.ackedOffset, Infinity).map(record => text(record.event)), ["three", "four"]);
  const next = reopened.append(output("five"));
  assert.equal(next.offset, records[3].end);
  assert.deepEqual(reopened.readFrom(records[3].end, Infinity).map(record => text(record.event)), ["five"]);
});

test("past the cap the oldest unacknowledged records are dropped behind one truncation marker", (t) => {
  const dir = tempDir();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const spool = RunSpool.create(join(dir, "spool"), { capBytes: 1000, segmentBytes: 256 });
  const chunk = "x".repeat(100);
  const records = Array.from({ length: 40 }, (_, index) => spool.append(output(`${index}:${chunk}`)));
  assert.ok(spool.retainedBytes <= 1000, `retained ${spool.retainedBytes} bytes`);

  const read = spool.readFrom(0, Infinity);
  assert.equal(read[0].event.kind, "truncated");
  assert.equal(read[0].offset, 0);
  assert.equal(read[0].end, spool.startOffset);
  assert.equal(read[0].event.kind === "truncated" && read[0].event.droppedBytes, spool.startOffset);
  // The marker is followed by the newest records, contiguously and up to the last one.
  for (let index = 1; index < read.length; index++) assert.equal(read[index].offset, read[index - 1].end);
  assert.equal(read[read.length - 1].end, records[records.length - 1].end);
  assert.ok(text(read[read.length - 1].event).startsWith("39:"));
  // Old segments are gone from disk.
  const segmentFiles = readdirSync(join(dir, "spool", "segments"));
  assert.ok(segmentFiles.every(name => Number(name.split(".")[0]) + 256 + 200 > spool.startOffset), segmentFiles.join(","));
});

test("destroy removes everything the spool wrote", (t) => {
  const dir = tempDir();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const spool = RunSpool.create(join(dir, "spool"));
  spool.append(output("secret output"));
  spool.destroy();
  assert.equal(existsSync(join(dir, "spool")), false);
});

test("a reopened spool knows where each stream continues, even past acknowledged and dropped output", (t) => {
  const dir = tempDir();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const spool = RunSpool.create(join(dir, "spool"), { segmentBytes: 64, capBytes: 200 });
  const stderr = (value: string, streamOffset: number): RunnerRunEvent => ({ kind: "output", stream: "stderr", streamOffset, dataBase64: Buffer.from(value).toString("base64") });
  spool.append(stderr("err", 0));
  const acked = spool.append(output("12345", 0));
  spool.ack(acked.end);
  // Past the cap the earliest unacknowledged records (including stdout 5..) are dropped.
  for (let index = 0; index < 10; index++) spool.append(output("x".repeat(20), 5 + index * 20));
  assert.ok(spool.startOffset > acked.end, "records were dropped at the cap");
  spool.close();

  const reopened = RunSpool.open(join(dir, "spool"), { segmentBytes: 64, capBytes: 200 });
  assert.deepEqual(reopened.streamEnds, { stdout: 205, stderr: 3 });
  // Everything retained acknowledged and gone, the stream ends survive.
  reopened.ack(reopened.endOffset);
  reopened.close();
  assert.deepEqual(RunSpool.open(join(dir, "spool")).streamEnds, { stdout: 205, stderr: 3 });
});
