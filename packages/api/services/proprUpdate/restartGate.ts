import { hostname } from 'node:os';
import { Queue } from 'bullmq';
import type { Redis } from 'ioredis';
import type { Knex } from 'knex';
import {
  collectDatabaseSignals,
  collectIdleSignals,
  collectQueueSignals,
  discoverQueueNames,
  evaluateIdle,
  type IdleSignals,
} from '@propr/core';
import {
  IDLE_STATUS_REDIS_KEY,
  classifyUpdateRunningWork,
  parseIdleShutdownStatus,
  type IdleBlocker,
  type IdleShutdownStatus,
} from '@propr/shared';

/**
 * The admission barrier and current work check an update's restart needs
 * (#4118). The idle detector's published status is up to a tick old, so it
 * says what was running when the detector last looked, not what runs now. A
 * restart is authorized only by a check made after new work was stopped from
 * starting:
 *
 *  1. hold: pause every BullMQ queue (a job already running finishes, a new
 *     or queued one waits; nothing is dropped). The paused queues are
 *     recorded in Redis before each pause, so the process that boots after the
 *     restart (or this one, when the restart does not happen) resumes them.
 *  2. evaluate, now that nothing new can start: queues and database work
 *     (agent runs, goals, follow-up handoffs) are read live; what only the
 *     daemon sees in memory (Connect deliveries, Ultrafix loops, processes
 *     outside the control plane) comes from its status, which must be fresh.
 *  3. the caller switches the Machine, or releases the hold.
 *
 * The hold has a lease: when neither a restart nor a release follows (the CLI
 * stopped between its check and the switch), the queues resume by themselves.
 */

export interface RunningWorkCheck {
  /** Null when what is running could not be read (no fresh daemon status), so it is unknown. */
  blockers: IdleBlocker[] | null;
  /** Work sources that could not be read: running work there is unknown too. */
  unreadable: IdleBlocker[];
}

export interface RestartHold {
  /** Running work, read after new work was held back. */
  work: RunningWorkCheck;
  /** Whether new work is held back; false when the hold could not be taken (Redis unavailable). */
  held: boolean;
  /** When the hold lapses on its own (epoch ms); null when nothing is held. */
  expiresAt: number | null;
  /** Let held work start again (the restart is not happening). Idempotent. */
  release(): Promise<void>;
}

export interface RestartGate {
  /** Hold new work back, then read what runs now. A hold already in place is replaced. */
  hold(): Promise<RestartHold>;
  /** Release the current hold, if any. */
  release(): Promise<void>;
  /** At boot: resume what a hold taken before this process's restart still holds. */
  releaseLeftoverHold(): Promise<string[]>;
}

/** Pausing and resuming the work queues (BullMQ in production, stubbed in tests). */
export interface QueueControl {
  names(): Promise<string[]>;
  isPaused(name: string): Promise<boolean>;
  pause(name: string): Promise<void>;
  resume(name: string): Promise<void>;
}

/** Where the hold is recorded, so the next process can resume it. */
export interface HoldStore {
  read(): Promise<string | null>;
  write(value: string): Promise<void>;
  clear(): Promise<void>;
}

export interface RestartGateDeps {
  queues: QueueControl;
  store: HoldStore;
  /** Live queue and database signals. */
  collectLive(): Promise<IdleSignals>;
  /** The daemon's idle status, for the signals only the daemon sees. */
  readDaemonStatus(): Promise<IdleShutdownStatus | null>;
  now?: () => number;
  leaseMs?: number;
  holder?: string;
}

export const RESTART_HOLD_REDIS_KEY = 'propr:update:restart-hold';
/** Long enough for the CLI to switch the Machine and Fly to stop this process. */
export const RESTART_HOLD_LEASE_MS = 5 * 60_000;
/** The idle detector publishes every 30 s; an older status no longer says what the daemon sees. */
const DAEMON_STATUS_MAX_AGE_MS = 2 * 60_000;
/** Signals only the daemon can see (in memory or in its own process); every other running-work signal is read live. */
const DAEMON_ONLY_SIGNALS: readonly string[] = ['connect_deliveries', 'ultrafix_loops', 'separate_processes'];
const LIVE_SOURCES = { queues: 'BullMQ queues', database: 'database work' } as const;
const LIVE_UNAVAILABLE = new Set(Object.values(LIVE_SOURCES).map(name => `could not read ${name}`));

interface HoldRecord {
  holder: string;
  heldAt: string;
  expiresAt: string;
  queues: string[];
}

function parseHold(raw: string | null): HoldRecord | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as HoldRecord;
    return parsed && Array.isArray(parsed.queues) ? parsed : null;
  } catch {
    return null;
  }
}

export function createRestartGate(deps: RestartGateDeps): RestartGate {
  const now = deps.now ?? Date.now;
  const leaseMs = deps.leaseMs ?? RESTART_HOLD_LEASE_MS;
  const holder = deps.holder ?? hostname();
  let current: { record: HoldRecord; timer: NodeJS.Timeout | null; released: Promise<void> | null } | null = null;

  const resumeAll = async (names: readonly string[]): Promise<void> => {
    for (const name of names) await deps.queues.resume(name).catch(() => undefined);
  };

  const releaseCurrent = (): Promise<void> => {
    const hold = current;
    if (!hold) return Promise.resolve();
    hold.released ??= (async () => {
      if (hold.timer) clearTimeout(hold.timer);
      await resumeAll(hold.record.queues);
      await deps.store.clear().catch(() => undefined);
      if (current === hold) current = null;
    })();
    return hold.released;
  };

  const evaluate = async (): Promise<RunningWorkCheck> => {
    const at = now();
    const live = classifyUpdateRunningWork(evaluateIdle(await deps.collectLive(), { now: at, windowMs: 0 }).blockers);
    const status = await deps.readDaemonStatus().catch(() => null);
    if (!status || at - Date.parse(status.checkedAt) > DAEMON_STATUS_MAX_AGE_MS) return { blockers: null, unreadable: live.unreadable };
    const daemon = classifyUpdateRunningWork(status.blockers);
    return {
      blockers: [...live.running, ...daemon.running.filter(blocker => DAEMON_ONLY_SIGNALS.includes(blocker.signal))],
      // The live read replaces the daemon's for queues and database work.
      unreadable: [...live.unreadable, ...daemon.unreadable.filter(blocker => !LIVE_UNAVAILABLE.has(blocker.detail))],
    };
  };

  const hold = async (): Promise<RestartHold> => {
    await releaseCurrent();
    const heldAt = now();
    const record: HoldRecord = { holder, heldAt: new Date(heldAt).toISOString(), expiresAt: new Date(heldAt + leaseMs).toISOString(), queues: [] };
    let held = true;
    try {
      for (const name of await deps.queues.names()) {
        if (await deps.queues.isPaused(name)) continue;
        // Recorded before the pause: a crash in between leaves a queue to resume, never a paused one forgotten.
        record.queues.push(name);
        await deps.store.write(JSON.stringify(record));
        await deps.queues.pause(name);
      }
      await deps.store.write(JSON.stringify(record));
    } catch {
      // Without a hold new work can start at any time: the check below cannot vouch for the restart.
      held = false;
      await resumeAll(record.queues);
      await deps.store.clear().catch(() => undefined);
    }
    if (held) {
      const entry: NonNullable<typeof current> = { record, timer: null, released: null };
      entry.timer = setTimeout(() => { if (current === entry) void releaseCurrent(); }, leaseMs);
      entry.timer.unref?.();
      current = entry;
    }
    const work: RunningWorkCheck = held
      ? await evaluate().catch(() => ({ blockers: null, unreadable: [] }))
      : { blockers: null, unreadable: [] };
    return { work, held, expiresAt: held ? heldAt + leaseMs : null, release: held ? releaseCurrent : async () => undefined };
  };

  const releaseLeftoverHold = async (): Promise<string[]> => {
    const record = parseHold(await deps.store.read().catch(() => null));
    if (!record) return [];
    // Another API process's live hold (not a Fly all-in-one) is left to it and to its lease.
    if (record.holder !== holder && Date.parse(record.expiresAt) > now()) return [];
    await resumeAll(record.queues);
    await deps.store.clear().catch(() => undefined);
    return record.queues;
  };

  return { hold, release: releaseCurrent, releaseLeftoverHold };
}

/** BullMQ queues on the API's Redis connection (shared, so closing a queue handle leaves it open). */
export function bullQueueControl(redis: Redis): QueueControl {
  const withQueue = async <T>(name: string, use: (queue: Queue) => Promise<T>): Promise<T> => {
    const queue = new Queue(name, { connection: redis });
    try {
      return await use(queue);
    } finally {
      await queue.close().catch(() => undefined);
    }
  };
  return {
    names: () => discoverQueueNames(redis),
    isPaused: name => withQueue(name, queue => queue.isPaused()),
    pause: name => withQueue(name, queue => queue.pause()),
    resume: name => withQueue(name, queue => queue.resume()),
  };
}

/** The gate the API uses: BullMQ queues and the database read live, the daemon's status for the rest. */
export function createDefaultRestartGate(options: { redis: () => Redis; database: Knex }): RestartGate {
  return createRestartGate({
    queues: {
      names: () => bullQueueControl(options.redis()).names(),
      isPaused: name => bullQueueControl(options.redis()).isPaused(name),
      pause: name => bullQueueControl(options.redis()).pause(name),
      resume: name => bullQueueControl(options.redis()).resume(name),
    },
    store: {
      read: () => options.redis().get(RESTART_HOLD_REDIS_KEY),
      write: async value => { await options.redis().set(RESTART_HOLD_REDIS_KEY, value); },
      clear: async () => { await options.redis().del(RESTART_HOLD_REDIS_KEY); },
    },
    collectLive: () => collectIdleSignals({
      [LIVE_SOURCES.queues]: () => collectQueueSignals(options.redis()),
      [LIVE_SOURCES.database]: () => collectDatabaseSignals(options.database),
    }),
    readDaemonStatus: async () => {
      const raw = await options.redis().get(IDLE_STATUS_REDIS_KEY);
      return raw ? parseIdleShutdownStatus(JSON.parse(raw)) : null;
    },
  });
}
