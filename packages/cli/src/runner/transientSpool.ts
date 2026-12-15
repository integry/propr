import type { RunnerRunEvent } from "@propr/shared";
import type { RunEventBuffer, SpoolRecord } from "./spool.js";

/** A login can replay recent output across a channel reconnect, but never through disk. */
export class TransientRunSpool implements RunEventBuffer {
  private records: SpoolRecord[] = [];
  private start = 0;
  private end = 0;
  private acked = 0;
  private closed = false;

  constructor(private readonly capBytes = 256 * 1024, private readonly capRecords = 512) {}

  get endOffset(): number { return this.end; }
  get ackedOffset(): number { return this.acked; }

  append(event: RunnerRunEvent): void {
    if (this.closed) return;
    // Keep the existing logical stream coordinates, including in truncation notices.
    const offset = this.end;
    this.end += Buffer.byteLength(JSON.stringify(event)) + 1;
    this.records.push({ offset, end: this.end, event });
    while (this.records.length > this.capRecords || this.end - this.start > this.capBytes) {
      this.start = this.records.shift()!.end;
    }
  }

  ack(offset: number): void {
    this.acked = Math.max(this.acked, Math.min(offset, this.end));
    while (this.records.length && this.records[0].end <= this.acked) this.records.shift();
    this.start = Math.max(this.start, this.acked);
  }

  readFrom(offset: number, maxBytes: number): SpoolRecord[] {
    const records: SpoolRecord[] = [];
    let cursor = Math.max(offset, this.acked);
    if (cursor < this.start) {
      records.push({ offset: cursor, end: this.start, event: { kind: "truncated", droppedBytes: this.start - cursor } });
      cursor = this.start;
    }
    let budget = maxBytes;
    for (const record of this.records) {
      if (budget <= 0) break;
      if (record.offset < cursor) continue;
      records.push(record);
      budget -= record.end - record.offset;
    }
    return records;
  }

  close(): void {
    this.closed = true;
    this.records = [];
    this.start = this.acked = this.end;
  }

  destroy(): void { this.close(); }
}
