import {
  flyMachineAppImage,
  flyRollbackCliCommand,
  flyRollbackRestorePlan,
  isFlyMachineStopped,
  type FlyMachineSnapshot,
  type FlyMachineUpdateClient,
} from '@propr/shared';
import { isRecord, type RollbackGuardConfig } from './rollbackGuardConfig.js';

/**
 * The rollback guard's automatic rollback (#4118): after the switch, the
 * guard of an update rolls it back by itself when the new version is
 * unhealthy: it exits {@link AUTO_ROLLBACK_FAILED_EXITS} times without being
 * asked to (Fly's own stop for the switch is a requested one, never counted),
 * or does not report the new version within {@link AUTO_ROLLBACK_HEALTH_MS},
 * whichever comes first. With a page polling the guard, a crash loop waits
 * {@link AUTO_ROLLBACK_CRASH_GRACE_MS} for it to show the countdown, and the
 * page may ask once to move the rollback {@link AUTO_ROLLBACK_EXTENSION_MS}
 * later ([Keep waiting]). With no page, the guard acts at the deadline.
 * Once Fly stops restarting it (its `restart.max_retries` used up, the
 * Machine `stopped` after a crash whose exit reports `restarting: false`),
 * waiting cannot help: the guard rolls back at once, [Keep waiting] or not
 * (G6). A Machine stopped while Fly restarts it keeps the normal trigger.
 */

/** Unrequested exits of the updated image after the switch that make the guard roll the update back by itself. */
export const AUTO_ROLLBACK_FAILED_EXITS = 3;
/** How long after the switch the instance has to report the new version before the guard rolls the update back by itself. */
export const AUTO_ROLLBACK_HEALTH_MS = 10 * 60_000;
/** How much later [Keep waiting] moves the automatic rollback (once). */
export const AUTO_ROLLBACK_EXTENSION_MS = 10 * 60_000;
/** With a page polling the guard, how long it shows the countdown before a rollback for crashes. */
export const AUTO_ROLLBACK_CRASH_GRACE_MS = 60_000;
/** How close the automatic rollback must be for the page to show its countdown. */
export const AUTO_ROLLBACK_COUNTDOWN_MS = 2 * 60_000;
/** How long a failed automatic rollback waits before it is tried again. */
export const AUTO_ROLLBACK_RETRY_MS = 30_000;
/** Exits this long before the switch was seen still count (the guard polls; Fly's own stop for it is a requested one). */
const SWITCH_SEEN_SLACK_MS = 30_000;

/** Whether a Machine event is an exit nobody asked for (a crash, an exit code other than 0, an OOM kill). */
function isFailedExit(event: unknown): event is { timestamp: number } {
  if (!isRecord(event) || event.type !== 'exit' || typeof event.timestamp !== 'number') return false;
  const exit = isRecord(event.request) && isRecord(event.request.exit_event) ? event.request.exit_event : null;
  if (!exit || exit.requested_stop === true) return false;
  const code = typeof exit.exit_code === 'number' ? exit.exit_code : exit.guest_exit_code;
  return exit.oom_killed === true || (typeof code === 'number' && code !== 0);
}

/**
 * Whether Fly says it has stopped restarting the Machine: its newest exit in
 * view is one nobody asked for (a crash, not a stop) and reports
 * `restarting: false`. A `stopped` state alone is not that: between a crash
 * and its restart the Machine is stopped too, with the exit reporting
 * `restarting: true`; an exit that says neither is no evidence either.
 */
function flyGaveUpRestarting(machine: FlyMachineSnapshot): boolean {
  const exits = (Array.isArray(machine.events) ? machine.events : [])
    .filter(event => isRecord(event) && event.type === 'exit' && typeof event.timestamp === 'number')
    .sort((a, b) => (b.timestamp as number) - (a.timestamp as number));
  const last = exits[0];
  if (!isRecord(last)) return false;
  const exit = isRecord(last.request) && isRecord(last.request.exit_event) ? last.request.exit_event : null;
  return isFailedExit(last) && exit?.restarting === false;
}

/**
 * The exits since `sinceMs` that nobody asked for, from the events the
 * Machines API lists with a Machine. A stop Fly made for an update, or an
 * exit 0, is not one. The API lists only the last few events (5 on Fly: a
 * crash loop's exit, restart and start leave at most 2 exits in view), so a
 * count over several reads takes a {@link FlyExitLedger}.
 */
export function flyMachineFailedExitsSince(machine: FlyMachineSnapshot, sinceMs: number): number {
  const events = Array.isArray(machine.events) ? machine.events : [];
  return events.filter(event => isFailedExit(event) && event.timestamp >= sinceMs).length;
}

/**
 * The unrequested exits seen over every read of the Machine, keyed by event
 * timestamp: each read adds the exits in its window, so a crash loop is
 * counted in full as long as the Machine is read more often than its window
 * of events turns over (see {@link FLY_EXIT_SAMPLE_INTERVAL_MS}).
 */
export interface FlyExitLedger {
  /** Records the failed exits the Machine lists. */
  observe(machine: FlyMachineSnapshot): void;
  /** The failed exits seen with a timestamp at or after `sinceMs`. */
  countSince(sinceMs: number): number;
}

/** How often the guard reads the Machine for exits: a crash cycle (exit, restart, start) took about 15 s on Fly, and 5 events are listed. */
export const FLY_EXIT_SAMPLE_INTERVAL_MS = 2_500;
/** At most this many exits are remembered (the oldest are dropped). */
const EXIT_LEDGER_LIMIT = 500;

export function createFlyExitLedger(): FlyExitLedger {
  const seen = new Set<number>();
  return {
    observe(machine) {
      for (const event of Array.isArray(machine.events) ? machine.events : []) {
        if (isFailedExit(event)) seen.add(event.timestamp);
      }
      if (seen.size > EXIT_LEDGER_LIMIT) {
        const sorted = [...seen].sort((a, b) => a - b);
        for (const old of sorted.slice(0, seen.size - EXIT_LEDGER_LIMIT)) seen.delete(old);
      }
    },
    countSince(sinceMs) {
      let count = 0;
      for (const at of seen) if (at >= sinceMs) count += 1;
      return count;
    },
  };
}

/** What the page shows about the update while no rollback runs. */
export interface GuardUpdateStatus {
  switched: boolean;
  instanceUp: boolean;
  exits: number;
  /** `close`: show the countdown. */
  autoRollback: { reason: string; dueInMs: number; close: boolean } | null;
  extended: boolean;
  canKeepWaiting: boolean;
  /** The terminal fallback. */
  cli: string;
}

export interface AutoRollback {
  /** When the guard rolls back by itself, and why; null before the switch, once the update is up, or with a rollback under way. */
  due(): { at: number; reason: string } | null;
  status(): GuardUpdateStatus;
  /** One look at the Machine after the switch; rolls back once due. */
  watch(): Promise<void>;
  keepWaiting(): { status: number; body: unknown };
  /** The instance reported the update's version: nothing more to do. */
  markUp(): void;
}

export function createAutoRollback(deps: {
  config: RollbackGuardConfig;
  client: Pick<FlyMachineUpdateClient, 'getMachine'>;
  /** The exits seen over every read of the Machine (the guard's reads record into it). */
  exits?: FlyExitLedger;
  now: () => number;
  log: (message: string) => void;
  /** A rollback is under way (asked for, or started by this). */
  rollingBack: () => boolean;
  /** Whether a page polled the guard recently. */
  pagePresent: () => boolean;
  /** The rollback, the same as the page's; 202 when started. */
  rollBack: (why: { reason: string }) => Promise<{ status: number; body: unknown }>;
}): AutoRollback {
  const { config, now, log } = deps;
  const ledger = deps.exits ?? createFlyExitLedger();
  /** When the guard first saw the Machine on the update's image. */
  let switchSeenAt: number | null = null;
  let exits = 0;
  /** When the update reached the exit limit, and when its rollback is due. */
  let crashed: { at: number; dueAt: number } | null = null;
  /** When [Keep waiting] moved the automatic rollback (once). */
  let extendedAt: number | null = null;
  let instanceUp = false;
  /** Fly stopped restarting the crashing update: the Machine stays stopped (G6). */
  let gaveUp = false;
  let lastAttemptAt: number | null = null;

  const due = (): { at: number; reason: string; crashed: boolean } | null => {
    if (switchSeenAt === null || config.watch || deps.rollingBack() || instanceUp) return null;
    const health = config.toVersion ? switchSeenAt + AUTO_ROLLBACK_HEALTH_MS + (extendedAt !== null ? AUTO_ROLLBACK_EXTENSION_MS : 0) : Infinity;
    if (crashed && (gaveUp || crashed.dueAt <= health)) {
      const reason = `the new version crashed ${exits} time${exits === 1 ? '' : 's'} on boot${gaveUp ? ' and Fly stopped restarting it' : ''}`;
      return { at: gaveUp ? Math.min(crashed.dueAt, health) : crashed.dueAt, reason, crashed: true };
    }
    if (!Number.isFinite(health)) return null;
    return { at: health, reason: `the new version was not healthy within ${Math.round((health - switchSeenAt) / 60_000)} minutes`, crashed: false };
  };

  const status = (): GuardUpdateStatus => {
    const next = due();
    const dueInMs = next ? Math.max(0, next.at - now()) : null;
    return {
      switched: switchSeenAt !== null,
      instanceUp,
      exits,
      autoRollback: next && dueInMs !== null ? { reason: next.reason, dueInMs, close: next.crashed || dueInMs <= AUTO_ROLLBACK_COUNTDOWN_MS } : null,
      extended: extendedAt !== null,
      canKeepWaiting: next !== null && extendedAt === null && !gaveUp,
      cli: flyRollbackCliCommand(config.app),
    };
  };

  /** Counts the updated image's exits since the switch; a crash loop schedules the rollback (after the page's countdown). */
  const observe = (machine: FlyMachineSnapshot): boolean => {
    const onUpdate = flyMachineAppImage(machine.config) === config.toImage && !flyRollbackRestorePlan(machine.config);
    if (!onUpdate) return false;
    if (switchSeenAt === null) {
      switchSeenAt = now();
      log(`Machine ${config.machineId} switched to ${config.toImage}; rolling back by itself if it exits ${AUTO_ROLLBACK_FAILED_EXITS} times, `
        + `or does not report ${config.toVersion ?? 'the new version'} within ${AUTO_ROLLBACK_HEALTH_MS / 60_000} minutes`);
    }
    ledger.observe(machine);
    exits = ledger.countSince(switchSeenAt - SWITCH_SEEN_SLACK_MS);
    if (exits >= AUTO_ROLLBACK_FAILED_EXITS && !crashed) {
      // With the page open, it shows a countdown first; with none, nobody could answer it.
      const grace = deps.pagePresent() ? AUTO_ROLLBACK_CRASH_GRACE_MS : 0;
      crashed = { at: now(), dueAt: Math.max(now() + grace, extendedAt !== null ? extendedAt + AUTO_ROLLBACK_EXTENSION_MS : 0) };
      log(`the new version exited ${exits} times${grace ? `; rolling back in ${grace / 1000} s unless the page asks to keep waiting` : ''}`);
    }
    // Stopped after a crash Fly says it will not restart: its restarts are used up, and nothing starts it
    // again. Waiting longer cannot help (G6). A stopped Machine awaiting its restart keeps the normal trigger.
    if (!gaveUp && exits > 0 && isFlyMachineStopped(machine) && flyGaveUpRestarting(machine)) {
      gaveUp = true;
      crashed = { at: crashed?.at ?? now(), dueAt: now() };
      log(`Machine ${config.machineId} is ${machine.state}: Fly stopped restarting the new version after it crashed; rolling back now`);
    }
    return true;
  };

  return {
    due,
    status,
    markUp: () => { instanceUp = true; },
    async watch() {
      if (config.watch || deps.rollingBack()) return;
      const machine = await deps.client.getMachine().catch(() => null);
      if (!machine || !observe(machine)) return;
      const next = due();
      if (!next || now() < next.at) return;
      if (lastAttemptAt !== null && now() - lastAttemptAt < AUTO_ROLLBACK_RETRY_MS) return;
      lastAttemptAt = now();
      log(`rolling back automatically: ${next.reason}`);
      const answer = await deps.rollBack({ reason: next.reason });
      if (answer.status !== 202) log(`the automatic rollback was not made: ${(answer.body as { error?: string }).error ?? `HTTP ${answer.status}`}`);
    },
    keepWaiting() {
      if (deps.rollingBack()) return { status: 409, body: { code: 'ROLLBACK_STARTED', error: 'The rollback has already started.' } };
      if (gaveUp) return { status: 409, body: { code: 'MACHINE_STOPPED', error: 'Fly stopped restarting the new version, so waiting longer cannot help: it is being rolled back.' } };
      if (!due()) return { status: 409, body: { code: 'NOTHING_DUE', error: 'No automatic rollback is scheduled.' } };
      if (extendedAt !== null) return { status: 409, body: { code: 'ALREADY_EXTENDED', error: 'The automatic rollback was already moved once.' } };
      extendedAt = now();
      if (crashed) crashed = { ...crashed, dueAt: Math.max(crashed.dueAt, extendedAt + AUTO_ROLLBACK_EXTENSION_MS) };
      log(`the page asked to keep waiting: the automatic rollback moves ${AUTO_ROLLBACK_EXTENSION_MS / 60_000} minutes later`);
      return { status: 200, body: { update: status() } };
    },
  };
}
