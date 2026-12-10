import { IDLE_STATUS_REDIS_KEY, classifyUpdateRunningWork, parseIdleShutdownStatus, type IdleBlocker } from '@propr/shared';

/**
 * What an update's restart would interrupt, from the idle detector's current
 * status (#4118). Shown as a warning before the update: nothing waits for the
 * work or holds it back, so the restart interrupts it like any Fly deploy.
 */
export interface UpdateRunningWork {
  /** Work running when the idle detector last looked. */
  running: IdleBlocker[];
  /** Sources the detector could not read, so work there is unknown. */
  unreadable: IdleBlocker[];
  /** When the detector looked. */
  checkedAt: string;
}

/** The detector publishes every 30 s; an older status no longer says what runs. */
const IDLE_STATUS_MAX_AGE_MS = 2 * 60_000;

/** The running work in the published idle status; null when there is none, or it is stale or unreadable. */
export async function readUpdateRunningWork(
  redis: { get(key: string): Promise<string | null> },
  now: () => number = Date.now,
): Promise<UpdateRunningWork | null> {
  try {
    const raw = await redis.get(IDLE_STATUS_REDIS_KEY);
    const status = raw ? parseIdleShutdownStatus(JSON.parse(raw)) : null;
    if (!status || now() - Date.parse(status.checkedAt) > IDLE_STATUS_MAX_AGE_MS) return null;
    return { ...classifyUpdateRunningWork(status.blockers), checkedAt: status.checkedAt };
  } catch {
    return null;
  }
}
