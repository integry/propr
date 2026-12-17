/**
 * The per-run event spool of `propr runner`: every event is appended to disk
 * as it is produced and read back for sending, so a slow or dropped instance
 * connection never grows runner memory. The spool is the buffer.
 *
 * Offsets are logical byte offsets of the spool (each record is one JSON line
 * on disk). The instance acknowledges an offset; records before it are
 * deleted. When unacknowledged records exceed the cap, the oldest are dropped
 * and a read across the dropped range yields one synthetic `truncated` marker
 * covering it, so the stream says explicitly what it lost.
 */
import { closeSync, existsSync, ftruncateSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, rmSync, unlinkSync, writeFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import { DEFAULT_RUNNER_SPOOL_CAP_BYTES, type RunnerRunEvent, type RunnerStream } from "@propr/shared";

export const DEFAULT_SPOOL_SEGMENT_BYTES = 4 * 1024 * 1024;
const META_FILE = "meta.json";
const SEGMENT_SUFFIX = ".seg";

export interface SpoolRecord {
  offset: number;
  end: number;
  event: RunnerRunEvent;
}

/** Common ordered/acknowledged buffer used by durable runs and private interactive sessions. */
export interface RunEventBuffer {
  readonly ackedOffset: number;
  readonly endOffset: number;
  append(event: RunnerRunEvent): void;
  ack(offset: number): void;
  readFrom(offset: number, maxBytes: number): SpoolRecord[];
  close(): void;
  destroy(): void;
}

export interface RunSpoolOptions {
  capBytes?: number;
  segmentBytes?: number;
}

interface SpoolIndexEntry {
  offset: number;
  size: number;
  /** Logical start offset of the segment holding the record. */
  segment: number;
}

interface SpoolMeta {
  ackedOffset: number;
  startOffset: number;
  /** Per stream, the byte offset after the latest output the spool accepted (including output since acknowledged or dropped). */
  streamEnds?: Partial<Record<RunnerStream, number>>;
}

/** The stream offset after an output event's bytes, or undefined for any other event. */
function outputStreamEnd(event: RunnerRunEvent): { stream: RunnerStream; end: number } | undefined {
  if (event.kind !== "output" || typeof event.dataBase64 !== "string" || typeof event.streamOffset !== "number") return undefined;
  return { stream: event.stream, end: event.streamOffset + Buffer.byteLength(event.dataBase64, "base64") };
}

function writeFileAtomic(path: string, content: string): void {
  const temporary = `${path}.tmp`;
  writeFileSync(temporary, content, { mode: 0o600 });
  renameSync(temporary, path);
}

export class RunSpool implements RunEventBuffer {
  readonly capBytes: number;
  private readonly segmentBytes: number;
  private readonly segmentsDir: string;
  private readonly index: SpoolIndexEntry[] = [];
  /** Segment start offsets in order; the last one is being written. */
  private segments: number[] = [];
  private segmentFd: number | null = null;
  private segmentSize = 0;
  private end = 0;
  private acked = 0;
  /** First retained offset: everything before it was acknowledged or dropped at the cap. */
  private start = 0;
  /**
   * Per stream, the offset after the latest output ever appended. It is saved in the meta file
   * before any record leaves the disk, so a reopened spool never hands out an offset twice, even
   * for output that was acknowledged or dropped at the cap since.
   */
  private readonly streams: Record<RunnerStream, number> = { stdout: 0, stderr: 0 };
  private destroyed = false;

  private constructor(readonly dir: string, options: RunSpoolOptions) {
    this.capBytes = options.capBytes ?? DEFAULT_RUNNER_SPOOL_CAP_BYTES;
    this.segmentBytes = options.segmentBytes ?? DEFAULT_SPOOL_SEGMENT_BYTES;
    this.segmentsDir = join(dir, "segments");
  }

  /** A new, empty spool in `dir` (created owner-only). */
  static create(dir: string, options: RunSpoolOptions = {}): RunSpool {
    const spool = new RunSpool(dir, options);
    mkdirSync(spool.segmentsDir, { recursive: true, mode: 0o700 });
    spool.saveMeta();
    return spool;
  }

  /** Reopens a spool written by an earlier runner process. A partly written last record is discarded. */
  static open(dir: string, options: RunSpoolOptions = {}): RunSpool {
    const spool = new RunSpool(dir, options);
    mkdirSync(spool.segmentsDir, { recursive: true, mode: 0o700 });
    const meta = existsSync(join(dir, META_FILE))
      ? JSON.parse(readFileSync(join(dir, META_FILE), "utf8")) as SpoolMeta
      : { ackedOffset: 0, startOffset: 0 };
    spool.acked = meta.ackedOffset;
    spool.start = Math.max(meta.startOffset, meta.ackedOffset);
    for (const stream of ["stdout", "stderr"] as const) spool.streams[stream] = meta.streamEnds?.[stream] ?? 0;
    const segments = readdirSync(spool.segmentsDir)
      .filter(name => name.endsWith(SEGMENT_SUFFIX))
      .map(name => Number(name.slice(0, -SEGMENT_SUFFIX.length)))
      .filter(Number.isSafeInteger)
      .sort((a, b) => a - b);
    let end = spool.start;
    for (const segment of segments) {
      const path = spool.segmentPath(segment);
      const content = readFileSync(path);
      let position = 0;
      while (position < content.length) {
        const newline = content.indexOf(0x0a, position);
        if (newline < 0) break;
        const size = newline + 1 - position;
        const offset = segment + position;
        if (offset >= spool.start) spool.index.push({ offset, size, segment });
        spool.noteStreamEnd(content.subarray(position, newline));
        position = newline + 1;
      }
      if (position < content.length) {
        const fd = openSync(path, "r+");
        try { ftruncateSync(fd, position); } finally { closeSync(fd); }
      }
      end = Math.max(end, segment + position);
    }
    spool.segments = segments;
    spool.end = end;
    spool.start = Math.min(spool.start, end);
    spool.acked = Math.min(spool.acked, end);
    return spool;
  }

  get endOffset(): number { return this.end; }
  get ackedOffset(): number { return this.acked; }
  get startOffset(): number { return this.start; }
  /** Bytes the spool holds on disk for unacknowledged events. */
  get retainedBytes(): number { return this.end - this.start; }
  /** Per stream, the offset after the latest output the spool ever accepted: where the stream's next output begins. */
  get streamEnds(): Record<RunnerStream, number> { return { ...this.streams }; }

  /** Appends an event and returns its offsets. Drops the oldest unacknowledged events past the cap. */
  append(event: RunnerRunEvent): SpoolRecord {
    if (this.destroyed) throw new Error("Spool was removed");
    const line = Buffer.from(`${JSON.stringify(event)}\n`, "utf8");
    if (this.segmentFd === null || this.segmentSize >= this.segmentBytes) this.rollSegment();
    writeSync(this.segmentFd!, line);
    this.segmentSize += line.length;
    const record = { offset: this.end, end: this.end + line.length, event };
    this.index.push({ offset: record.offset, size: line.length, segment: this.segments[this.segments.length - 1] });
    this.end = record.end;
    const output = outputStreamEnd(event);
    if (output) this.streams[output.stream] = Math.max(this.streams[output.stream], output.end);
    this.enforceCap();
    return record;
  }

  /** Records the instance's acknowledgement; everything before `offset` is deleted. */
  ack(offset: number): void {
    const bounded = Math.min(Math.max(offset, 0), this.end);
    if (bounded <= this.acked) return;
    this.acked = bounded;
    this.advanceStart(Math.max(this.start, bounded));
  }

  /**
   * Records from `offset` on, up to about `maxBytes`. A read that begins
   * inside a dropped range first yields a `truncated` marker ending where the
   * retained records begin. `offset` must not precede the acknowledged offset.
   */
  readFrom(offset: number, maxBytes: number): SpoolRecord[] {
    const records: SpoolRecord[] = [];
    let cursor = Math.max(offset, this.acked);
    if (cursor < this.start) {
      records.push({ offset: cursor, end: this.start, event: { kind: "truncated", droppedBytes: this.start - cursor } });
      cursor = this.start;
    }
    let budget = maxBytes;
    for (let position = this.findIndex(cursor); position < this.index.length && budget > 0; position++) {
      const entry = this.index[position];
      if (entry.offset < cursor) continue;
      records.push({ offset: entry.offset, end: entry.offset + entry.size, event: this.readRecord(entry) });
      budget -= entry.size;
    }
    return records;
  }

  /** Closes the spool's file without removing it (a runner shutting down keeps it for its successor). */
  close(): void {
    if (this.segmentFd !== null) closeSync(this.segmentFd);
    this.segmentFd = null;
  }

  /** Removes everything the spool wrote. */
  destroy(): void {
    this.close();
    this.destroyed = true;
    rmSync(this.dir, { recursive: true, force: true });
  }

  private findIndex(offset: number): number {
    let low = 0;
    let high = this.index.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (this.index[middle].offset < offset) low = middle + 1;
      else high = middle;
    }
    return low;
  }

  private readRecord(entry: SpoolIndexEntry): RunnerRunEvent {
    const buffer = Buffer.alloc(entry.size);
    const fd = openSync(this.segmentPath(entry.segment), "r");
    try {
      readSync(fd, buffer, 0, entry.size, entry.offset - entry.segment);
    } finally {
      closeSync(fd);
    }
    return JSON.parse(buffer.toString("utf8")) as RunnerRunEvent;
  }

  private enforceCap(): void {
    const unacked = this.end - Math.max(this.acked, this.start);
    if (unacked <= this.capBytes) return;
    let start = this.start;
    let position = this.findIndex(start);
    // Drop whole records from the front until the rest fits; the newest record always stays.
    while (position < this.index.length - 1 && this.end - start > this.capBytes) {
      start = this.index[position].offset + this.index[position].size;
      position++;
    }
    this.advanceStart(start);
  }

  /** Moves the start forward and saves the meta file, and only then deletes what lies wholly before the start. */
  private advanceStart(start: number): void {
    if (start > this.start) {
      this.start = start;
      const keep = this.findIndex(start);
      if (keep > 0) this.index.splice(0, keep);
    }
    // The stream ends of records about to leave the disk are durable first.
    this.saveMeta();
    // A segment wholly before the start (and not the one being written) is deleted.
    while (this.segments.length > 1 && this.segments[1] <= start) {
      const segment = this.segments.shift()!;
      try { unlinkSync(this.segmentPath(segment)); } catch { /* already gone */ }
    }
  }

  private rollSegment(): void {
    if (this.segmentFd !== null) {
      closeSync(this.segmentFd);
      this.segmentFd = null;
    } else {
      // A reopened spool keeps appending to its last segment while it has room.
      const last = this.segments[this.segments.length - 1];
      if (last !== undefined && this.end - last < this.segmentBytes) {
        this.segmentFd = openSync(this.segmentPath(last), "a", 0o600);
        this.segmentSize = this.end - last;
        return;
      }
    }
    this.segments.push(this.end);
    this.segmentFd = openSync(this.segmentPath(this.end), "a", 0o600);
    this.segmentSize = 0;
  }

  /** Counts a record read back from disk towards its stream's end (a record that does not parse counts for nothing). */
  private noteStreamEnd(line: Buffer): void {
    let event: RunnerRunEvent;
    try {
      event = JSON.parse(line.toString("utf8")) as RunnerRunEvent;
    } catch {
      return;
    }
    const output = event && typeof event === "object" ? outputStreamEnd(event) : undefined;
    if (output && (output.stream === "stdout" || output.stream === "stderr") && Number.isFinite(output.end)) {
      this.streams[output.stream] = Math.max(this.streams[output.stream], output.end);
    }
  }

  private segmentPath(segment: number): string {
    return join(this.segmentsDir, `${segment}${SEGMENT_SUFFIX}`);
  }

  private saveMeta(): void {
    if (this.destroyed) return;
    writeFileAtomic(join(this.dir, META_FILE), JSON.stringify({ ackedOffset: this.acked, startOffset: this.start, streamEnds: { ...this.streams } } satisfies SpoolMeta));
  }
}
