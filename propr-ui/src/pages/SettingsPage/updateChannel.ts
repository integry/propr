import { prepareFlyUpdate, type FlyUpdatePrepared, type ProprUpdateStatus, type UpdateChannel } from '../../api/proprUpdateApi';
import type { UpdateTarget } from './AboutUpdatesProgress';

/** The update channel chosen in Settings → About & updates (#4119), remembered in this browser. */

const CHANNEL_KEY = 'propr.updateChannel';

/** The channel shown: the one chosen in this browser, else the channel the instance runs. */
export function initialUpdateChannel(running: UpdateChannel | undefined): UpdateChannel {
  try {
    const stored = window.localStorage.getItem(CHANNEL_KEY);
    if (stored === 'stable' || stored === 'dev') return stored;
  } catch {
    // Storage unavailable: fall back to the running channel.
  }
  return running ?? 'stable';
}

export function rememberUpdateChannel(channel: UpdateChannel): void {
  try {
    window.localStorage.setItem(CHANNEL_KEY, channel);
  } catch {
    // Not remembered: the choice still applies on this page.
  }
}

/** What an update installs: the target chosen, else the latest stable release. */
export function updateGoal(status: ProprUpdateStatus | null, target: UpdateTarget | undefined): UpdateTarget | undefined {
  return target ?? (status?.latest ? { version: status.latest.version, channel: 'stable' } : undefined);
}

/** Prepares the update to `goal` (a development build carries the administrator's confirmation). */
export function prepareGoal(goal: UpdateTarget): Promise<FlyUpdatePrepared> {
  return prepareFlyUpdate(goal.channel === 'dev'
    ? { version: goal.version, channel: 'dev', confirmDevelopment: goal.confirmDevelopment === true }
    : { version: goal.version });
}
