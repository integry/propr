/**
 * Watches the runners from the API process:
 *
 * - While a socket of this process is in the runner room, the admission
 *   ledger's per-runner counts are read every {@link COUNTS_INTERVAL_MS} and a
 *   `runner:update` `counts` frame is sent for each runner whose running or
 *   waiting count changed, so the Runners page and the capacity views update
 *   without a reload. Counts are read here rather than published by every
 *   acquire: the ledger is the source of truth, and a busy instance would
 *   otherwise flood the channel.
 * - Every {@link PRESSURE_INTERVAL_MS}, whether anyone watches or not, the
 *   runner status is read so a runner full for the alert window gets its
 *   `runner.at_limit` journal event (once per episode) for plugins.
 */
import { readAgentRunAdmissionSnapshot, reportSustainedRunnerPressure, type RunnerStatusService } from '@propr/core';
import { RUNNER_UPDATE, type RunnerUpdatePayload } from '@propr/shared';

const COUNTS_INTERVAL_MS = 5_000;
const PRESSURE_INTERVAL_MS = 30_000;

export interface RunnerMonitorOptions {
  operations: () => RunnerStatusService;
  /** Sends a frame to this process's sockets in the runner room. */
  emit: (payload: RunnerUpdatePayload) => void;
  /** Whether a socket of this process is in the runner room. */
  hasSubscribers: () => boolean;
  readCounts?: () => Promise<Array<{ runner: string; running: number; waiting: number }>>;
  countsIntervalMs?: number;
  pressureIntervalMs?: number;
  now?: () => number;
}

async function defaultCounts(): Promise<Array<{ runner: string; running: number; waiting: number }>> {
  const snapshot = await readAgentRunAdmissionSnapshot();
  return snapshot.runners.map(entry => ({ runner: entry.runner, running: entry.inUse, waiting: entry.waiting.total }));
}

export class RunnerMonitor {
  private readonly last = new Map<string, string>();
  private countsTimer: NodeJS.Timeout | undefined;
  private pressureTimer: NodeJS.Timeout | undefined;
  private countsBusy = false;
  private pressureBusy = false;

  constructor(private readonly options: RunnerMonitorOptions) {}

  start(): void {
    if (this.countsTimer) return;
    this.countsTimer = setInterval(() => { void this.pollCounts(); }, this.options.countsIntervalMs ?? COUNTS_INTERVAL_MS);
    this.countsTimer.unref?.();
    this.pressureTimer = setInterval(() => { void this.checkPressure(); }, this.options.pressureIntervalMs ?? PRESSURE_INTERVAL_MS);
    this.pressureTimer.unref?.();
  }

  stop(): void {
    if (this.countsTimer) clearInterval(this.countsTimer);
    if (this.pressureTimer) clearInterval(this.pressureTimer);
    this.countsTimer = this.pressureTimer = undefined;
  }

  /** A socket just joined: its next poll sends every runner's counts, not only changes. */
  resend(): void {
    this.last.clear();
    void this.pollCounts();
  }

  /** One poll of the counts; returns the frames sent. */
  async pollCounts(): Promise<RunnerUpdatePayload[]> {
    if (this.countsBusy || !this.options.hasSubscribers()) return [];
    this.countsBusy = true;
    try {
      const counts = await (this.options.readCounts ?? defaultCounts)();
      const now = new Date((this.options.now ?? Date.now)()).toISOString();
      const sent: RunnerUpdatePayload[] = [];
      const seen = new Set<string>();
      for (const entry of counts) {
        seen.add(entry.runner);
        const key = `${entry.running}/${entry.waiting}`;
        if (this.last.get(entry.runner) === key) continue;
        this.last.set(entry.runner, key);
        sent.push({ eventType: RUNNER_UPDATE, runnerId: entry.runner, change: 'counts', occurredAt: now, running: entry.running, waiting: entry.waiting });
      }
      // A runner gone from the ledger has nothing running or waiting any more.
      for (const runner of [...this.last.keys()]) {
        if (seen.has(runner)) continue;
        if (this.last.get(runner) !== '0/0') sent.push({ eventType: RUNNER_UPDATE, runnerId: runner, change: 'counts', occurredAt: now, running: 0, waiting: 0 });
        this.last.set(runner, '0/0');
      }
      for (const frame of sent) this.options.emit(frame);
      return sent;
    } catch {
      return [];
    } finally {
      this.countsBusy = false;
    }
  }

  /** Reads the runners (which tracks how long each is full) and reports the sustained ones. */
  async checkPressure(): Promise<string[]> {
    if (this.pressureBusy) return [];
    this.pressureBusy = true;
    try {
      const runners = await this.options.operations().list();
      return await reportSustainedRunnerPressure(runners);
    } catch {
      return [];
    } finally {
      this.pressureBusy = false;
    }
  }
}
