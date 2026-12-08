import { randomUUID } from 'node:crypto';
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
 * The check uses at most half of it (a read still outstanding then is
 * abandoned and the work is unknown), so a hold is returned with time left
 * for the switch. A hold released while its check ran (its lease lapsed) is
 * not returned as held: new work may have started since, so the check vouches
 * for nothing. Callers check {@link RestartHold.remainingMs} right before they
 * switch the Machine, and take the hold again when too little is left.
 *
 * One hold at a time: while a hold is in place another is refused (it would
 * resume the first one's queues while its owner switches the Machine), and
 * only the acquisition that took a hold releases it. A queue whose resume
 * fails stays owed: it remains in the stored record and is retried, and a
 * later hold takes it over, so a paused queue is never forgotten.
 */

export interface RunningWorkCheck {
  /** Null when what is running could not be read (no fresh daemon status), so it is unknown. */
  blockers: IdleBlocker[] | null;
  /** Work sources that could not be read: running work there is unknown too. */
  unreadable: IdleBlocker[];
}

export interface RestartHold {
  /** This acquisition's identity: only it releases the hold. Null when nothing is held. */
  id: string | null;
  /** Running work, read after new work was held back. */
  work: RunningWorkCheck;
  /** Whether new work is held back; false when the hold could not be taken (Redis unavailable). */
  held: boolean;
  /** When the hold lapses on its own (epoch ms); null when nothing is held. */
  expiresAt: number | null;
  /** How long this hold stays in place (ms): 0 once it lapsed or was released, and when nothing is held. */
  remainingMs(): number;
  /** Let held work start again (the restart is not happening). Releases this hold only; idempotent. */
  release(): Promise<void>;
}

/** What resuming held queues did: the queues resumed, and those still owed a resume (retried later). */
export interface ResumeOutcome {
  resumed: string[];
  pending: string[];
}

export interface RestartGate {
  /**
   * Hold new work back, then read what runs now. Rejects with
   * {@link RestartHoldActiveError} while another hold is in place: that hold
   * protects a restart until its owner releases it, the restart happens, or
   * its lease lapses.
   */
  hold(): Promise<RestartHold>;
  /** Release the hold with this id, if it is still the one in place; retries resumes still owed. */
  release(holdId: string): Promise<void>;
  /**
   * At boot: resume what a hold taken before this process's restart still
   * holds. Rejects with {@link RestartHoldUnreadableError} when the stored
   * hold cannot be read; the read is then retried until it succeeds.
   */
  releaseLeftoverHold(): Promise<ResumeOutcome>;
}

/** Another restart hold is in place (another update or rollback is about to restart the instance). */
export class RestartHoldActiveError extends Error {
  constructor(readonly expiresAt: number | null) {
    super('Another update or rollback is restarting the instance and holds new work back. Wait for it to finish, or for its hold to lapse.');
    this.name = 'RestartHoldActiveError';
  }
}

/** The stored hold could not be read (Redis unavailable): queues it paused may still be paused, so it is read again later. */
export class RestartHoldUnreadableError extends Error {
  constructor(cause: unknown, readonly retryMs: number) {
    super(`The restart hold could not be read (retrying every ${Math.round(retryMs / 1000)} s): ${cause instanceof Error ? cause.message : String(cause)}`);
    this.name = 'RestartHoldUnreadableError';
  }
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
  /** How long to wait before retrying a resume that failed. */
  retryMs?: number;
}

export const RESTART_HOLD_REDIS_KEY = 'propr:update:restart-hold';
/** Long enough for the CLI to switch the Machine and Fly to stop this process. */
export const RESTART_HOLD_LEASE_MS = 5 * 60_000;
/** How often a queue whose resume failed is tried again. */
export const RESTART_HOLD_RESUME_RETRY_MS = 30_000;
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

interface HoldEntry {
  id: string;
  record: HoldRecord;
  /** When the lease ends (epoch ms): the timer releases the hold then. */
  expiresAt: number;
  timer: NodeJS.Timeout | null;
  /** False while the queues are still being paused: nobody holds the id yet. */
  acquired: boolean;
}

export function createRestartGate(deps: RestartGateDeps): RestartGate {
  const now = deps.now ?? Date.now;
  const leaseMs = deps.leaseMs ?? RESTART_HOLD_LEASE_MS;
  const retryMs = deps.retryMs ?? RESTART_HOLD_RESUME_RETRY_MS;
  const holder = deps.holder ?? hostname();
  /** The hold in place. Set before the first await of an acquisition, so a competing one is refused. */
  let current: HoldEntry | null = null;
  /** Queues paused by a released hold whose resume failed: still owed a resume, and recorded in the store. */
  const owed = new Set<string>();
  let retryTimer: NodeJS.Timeout | null = null;
  /**
   * The stored hold has not been read since this process started (the boot read failed): queues a hold
   * paused before the restart may still be paused, and nothing in memory says which. Cleared by a read
   * that succeeds, here, by a new hold's acquisition, or by a write of what is owed (each takes the
   * stored queues over).
   */
  let leftoverUnread = false;
  let leftoverTimer: NodeJS.Timeout | null = null;

  // Everything that pauses, resumes or rewrites the stored record runs one at a time.
  let tail: Promise<unknown> = Promise.resolve();
  const exclusive = <T>(run: () => Promise<T>): Promise<T> => {
    const result = tail.then(run, run);
    tail = result.catch(() => undefined);
    return result;
  };

  const isLiveForeignHold = (record: HoldRecord | null): boolean =>
    !!record && record.holder !== holder && Date.parse(record.expiresAt) > now();

  /**
   * The stored record: what this gate owes, as a lapsed record any process that boots also resumes.
   * `accounted` are the queues the caller resumed or still owes. A queue the stored record names
   * beyond those was paused by a hold this gate never read (the boot read and this acquisition's
   * read failed, or an earlier write was lost): clearing or replacing the record would forget it,
   * so it is taken over as owed and returned for the caller to resume.
   */
  const persistOwed = async (accounted: ReadonlySet<string>): Promise<string[]> => {
    try {
      const stored = parseHold(await deps.store.read());
      // Another process's live hold is its own; this gate keeps its debt in memory and retries.
      if (isLiveForeignHold(stored)) return [];
      // Read: what a hold before this process's restart left is in hand now.
      leftoverUnread = false;
      const adopted = (stored?.queues ?? []).filter(name => !accounted.has(name) && !owed.has(name));
      for (const name of adopted) owed.add(name);
      if (owed.size === 0) {
        await deps.store.clear();
        return [];
      }
      const at = new Date(now()).toISOString();
      await deps.store.write(JSON.stringify({ holder, heldAt: at, expiresAt: at, queues: [...owed] } satisfies HoldRecord));
      return adopted;
    } catch {
      // The retry below still runs; the next successful write records what is owed.
      return [];
    }
  };

  const scheduleRetry = (): void => {
    if (owed.size === 0 || retryTimer) return;
    retryTimer = setTimeout(() => {
      retryTimer = null;
      void exclusive(async () => {
        // A hold in place took the debt over: its release resumes those queues.
        if (!current) await settle([]);
      }).catch(() => undefined);
    }, retryMs);
    retryTimer.unref?.();
  };

  /**
   * Resumes the given queues and those still owed. A queue whose resume fails
   * stays owed: recorded in the store and retried, never dropped.
   */
  const settle = async (names: readonly string[]): Promise<ResumeOutcome> => {
    const resumed: string[] = [];
    const pending: string[] = [];
    const accounted = new Set<string>();
    let batch: Iterable<string> = new Set([...names, ...owed]);
    for (;;) {
      for (const name of batch) {
        accounted.add(name);
        try {
          await deps.queues.resume(name);
          owed.delete(name);
          resumed.push(name);
        } catch {
          owed.add(name);
          pending.push(name);
        }
      }
      // Queues the stored record names that this gate did not know of are recorded as owed, then resumed.
      const adopted = await persistOwed(accounted);
      if (adopted.length === 0) break;
      batch = adopted;
    }
    scheduleRetry();
    return { resumed, pending };
  };

  const releaseHold = (id: string): Promise<void> => exclusive(async () => {
    const hold = current;
    if (!hold || hold.id !== id || !hold.acquired) {
      // Not this caller's hold (a later one, or none): leave it, but retry what earlier holds still owe.
      if (!hold && owed.size > 0) await settle([]);
      return;
    }
    if (hold.timer) clearTimeout(hold.timer);
    current = null;
    await settle(hold.record.queues);
  });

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

  /** Pauses every queue for a new hold; false when it could not (what it paused is resumed). */
  const acquire = (entry: HoldEntry): Promise<boolean> => exclusive(async () => {
    const { record } = entry;
    try {
      const stored = parseHold(await deps.store.read());
      // Read: whatever a hold before the restart left is taken over below.
      leftoverUnread = false;
      if (stored && isLiveForeignHold(stored)) throw new RestartHoldActiveError(Date.parse(stored.expiresAt));
      // Queues an earlier hold left paused (a failed resume, or a restart that has not resumed them yet) are
      // paused already, so the loop below would skip them: this hold takes them over and resumes them on release.
      for (const name of new Set([...(stored?.queues ?? []), ...owed])) record.queues.push(name);
      owed.clear();
      if (record.queues.length > 0) await deps.store.write(JSON.stringify(record));
      for (const name of await deps.queues.names()) {
        // Paused already: by an earlier hold (owned above) or by someone else (left as it is).
        if (await deps.queues.isPaused(name)) continue;
        if (!record.queues.includes(name)) {
          // Recorded before the pause: a crash in between leaves a queue to resume, never a paused one forgotten.
          record.queues.push(name);
          await deps.store.write(JSON.stringify(record));
        }
        await deps.queues.pause(name);
      }
      await deps.store.write(JSON.stringify(record));
      entry.acquired = true;
      // The lease ends when the hold says it does (`expiresAt`), not a lease after the queues were paused.
      entry.timer = setTimeout(() => { void releaseHold(entry.id).catch(() => undefined); }, Math.max(0, entry.expiresAt - now()));
      entry.timer.unref?.();
      return true;
    } catch (error) {
      if (current === entry) current = null;
      // Without a hold new work can start at any time: the check cannot vouch for the restart.
      await settle(record.queues);
      if (error instanceof RestartHoldActiveError) throw error;
      return false;
    }
  });

  /** Time left on a hold: none unless it is still the hold in place. */
  const remaining = (entry: HoldEntry): number => (current === entry && entry.acquired ? Math.max(0, entry.expiresAt - now()) : 0);

  /**
   * Running work, read by `deadline`: a read still outstanding then is
   * abandoned and the work is unknown, so the check never outlasts the hold
   * it is made under.
   */
  const evaluateBy = async (deadline: number): Promise<RunningWorkCheck> => {
    const unknown: RunningWorkCheck = { blockers: null, unreadable: [] };
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<RunningWorkCheck>(resolve => { timer = setTimeout(() => resolve(unknown), Math.max(0, deadline - now())); });
    try {
      return await Promise.race([evaluate().catch(() => unknown), late]);
    } finally {
      clearTimeout(timer);
    }
  };

  const notHeld = (): RestartHold => ({
    id: null, work: { blockers: null, unreadable: [] }, held: false, expiresAt: null, remainingMs: () => 0, release: async () => undefined,
  });

  const hold = async (): Promise<RestartHold> => {
    // Refused while another hold is in place, before anything is paused or resumed: that hold's
    // check already ran and its owner may be switching the Machine now.
    if (current) throw new RestartHoldActiveError(current.acquired ? current.expiresAt : null);
    const heldAt = now();
    const entry: HoldEntry = {
      id: randomUUID(),
      record: { holder, heldAt: new Date(heldAt).toISOString(), expiresAt: new Date(heldAt + leaseMs).toISOString(), queues: [] },
      expiresAt: heldAt + leaseMs,
      timer: null,
      acquired: false,
    };
    current = entry;
    if (!(await acquire(entry))) return notHeld();
    // Half the lease at most: the rest is left for the switch.
    const work = await evaluateBy(entry.expiresAt - leaseMs / 2);
    if (remaining(entry) === 0) {
      // Released while running work was read (its lease lapsed): its queues may have resumed and new work
      // started since, so this check vouches for nothing. Whatever this hold still holds is let go.
      await releaseHold(entry.id);
      return notHeld();
    }
    return { id: entry.id, work, held: true, expiresAt: entry.expiresAt, remainingMs: () => remaining(entry), release: () => releaseHold(entry.id) };
  };

  const scheduleLeftoverRetry = (): void => {
    if (!leftoverUnread || leftoverTimer) return;
    leftoverTimer = setTimeout(() => {
      leftoverTimer = null;
      if (leftoverUnread) void releaseLeftoverHold().catch(() => undefined);
    }, retryMs);
    leftoverTimer.unref?.();
  };

  const releaseLeftoverHold = (): Promise<ResumeOutcome> => exclusive(async () => {
    // A hold this process took since it started owns the stored record; one still being acquired may
    // fail to read it, so a read still owed is tried again after it.
    if (current) {
      scheduleLeftoverRetry();
      return { resumed: [], pending: [] };
    }
    let raw: string | null;
    try {
      raw = await deps.store.read();
    } catch (error) {
      // Unavailable is not absent: the record may name queues paused for the restart.
      leftoverUnread = true;
      scheduleLeftoverRetry();
      throw new RestartHoldUnreadableError(error, retryMs);
    }
    leftoverUnread = false;
    const record = parseHold(raw);
    // Another API process's live hold (not a Fly all-in-one) is left to it and to its lease.
    if (isLiveForeignHold(record)) return { resumed: [], pending: [] };
    if (!record && owed.size === 0) return { resumed: [], pending: [] };
    return settle(record?.queues ?? []);
  });

  return { hold, release: releaseHold, releaseLeftoverHold };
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
