import {
  PROPR_DEV_BUILD_WARNING,
  channelMoveProblem,
  compareProprCommits,
  fetchLatestProprDevBuild,
  isProprDevVersion,
  proprRunningVersion,
  proprVersionGitRef,
  type ChannelMoveProblemCode,
  type ProprCommitComparison,
  type ProprDevBuild,
  type ProprRelease,
} from '@propr/shared';
import { releaseCheckDisabledReason } from './releaseChecker.js';

/**
 * The development channel of Settings → About & updates (#4119): the latest
 * nightly build of main (what `docker.io/propr/app:dev` names), how it
 * relates to the running build in git history, and, on a dev build, whether
 * the latest release may be installed (only when it contains the running
 * commit). Read in the background and cached, like the release check; off
 * when the release check is off.
 */

export const DEV_CHANNEL_TTL_MS = 60 * 60 * 1000;
export const DEV_CHANNEL_ERROR_TTL_MS = 15 * 60 * 1000;

/** Whether a move is allowed, from git ancestry; the comparison it was decided on. */
export interface ChannelMove {
  target: string;
  allowed: boolean;
  /** Why not; null when allowed. */
  problem: { code: ChannelMoveProblemCode; message: string } | null;
  /** Commits the target is ahead of the running build (0 when not ahead). */
  aheadBy: number;
  /** The GitHub page listing the commits between the running build and the target. */
  compareUrl: string;
}

export interface DevChannelStatus {
  enabled: boolean;
  /** The latest nightly build; null before the first read, or when none was published. */
  latest: ProprDevBuild | null;
  /** The move to `latest` from the running build; null without one, or when ancestry could not be read. */
  move: ChannelMove | null;
  /** On a dev build: the move to the latest stable release (only allowed when it contains the running commit). */
  stableMove: ChannelMove | null;
  /** What an administrator confirms before a move to a dev build. */
  warning: string;
  checkedAt: string | null;
  error: string | null;
}

export interface DevChannelCheckerOptions {
  env?: NodeJS.ProcessEnv;
  currentVersion?: string;
  fetchLatestDev?: () => Promise<ProprDevBuild | null>;
  /** `base...head` in integry/propr's history (stubbed in tests). */
  compare?: (base: string, head: string) => Promise<ProprCommitComparison>;
  /** The latest stable release, for the stable move from a dev build. */
  latestRelease?: () => ProprRelease | null;
  now?: () => number;
}

export interface DevChannelChecker {
  /** The cached status; starts a background refresh when stale. Never waits. */
  status(): DevChannelStatus;
  refresh(): Promise<DevChannelStatus>;
  /** Whether `target` may be installed over the running build (read now, never cached). Throws when GitHub cannot be asked. */
  checkMove(target: string): Promise<ChannelMove>;
}

export function createDevChannelChecker(options: DevChannelCheckerOptions = {}): DevChannelChecker {
  const env = () => options.env ?? process.env;
  const currentVersion = options.currentVersion ?? proprRunningVersion(options.env);
  const fetchLatestDev = options.fetchLatestDev ?? (() => fetchLatestProprDevBuild());
  const compare = options.compare ?? ((base: string, head: string) => compareProprCommits(base, head));
  const now = options.now ?? Date.now;

  let latest: ProprDevBuild | null = null;
  let move: ChannelMove | null = null;
  let stableMove: ChannelMove | null = null;
  let stableTarget: string | null = null;
  let checkedAt: number | null = null;
  let error: string | null = null;
  let inFlight: Promise<DevChannelStatus> | null = null;

  const checkMove = async (target: string): Promise<ChannelMove> => {
    const comparison = await compare(proprVersionGitRef(currentVersion), proprVersionGitRef(target));
    const problem = channelMoveProblem(currentVersion, target, comparison);
    return { target, allowed: problem === null, problem, aheadBy: comparison.status === 'ahead' ? comparison.aheadBy : 0, compareUrl: comparison.url };
  };

  const snapshot = (): DevChannelStatus => {
    const enabled = releaseCheckDisabledReason(env()) === null;
    return {
      enabled,
      latest: enabled ? latest : null,
      move: enabled ? move : null,
      stableMove: enabled ? stableMove : null,
      warning: PROPR_DEV_BUILD_WARNING,
      checkedAt: enabled && checkedAt !== null ? new Date(checkedAt).toISOString() : null,
      error: enabled ? error : null,
    };
  };

  const release = () => (isProprDevVersion(currentVersion) ? options.latestRelease?.() ?? null : null);
  const stale = (): boolean => checkedAt === null || now() - checkedAt >= (error ? DEV_CHANNEL_ERROR_TTL_MS : DEV_CHANNEL_TTL_MS)
    // The release check found a newer release since: its move from this dev build is read again.
    || (release()?.version ?? null) !== stableTarget;

  const refresh = (): Promise<DevChannelStatus> => {
    if (releaseCheckDisabledReason(env())) return Promise.resolve(snapshot());
    inFlight ??= (async () => {
      const problems: string[] = [];
      // A build and its comparison are committed together: a move is never shown against another build.
      let build: ProprDevBuild | null = null;
      let read = false;
      try {
        build = await fetchLatestDev();
        read = true;
      } catch (reason) {
        problems.push(reason instanceof Error ? reason.message : String(reason));
      }
      if (read) {
        let nextMove: ChannelMove | null = null;
        try {
          nextMove = build ? await checkMove(build.version) : null;
        } catch (reason) {
          // Only the last comparison of this same build may stand in for the one that failed.
          nextMove = build && move?.target === build.version ? move : null;
          problems.push(reason instanceof Error ? reason.message : String(reason));
        }
        latest = build;
        move = nextMove;
      }
      const stable = release();
      try {
        stableMove = stable ? await checkMove(stable.version) : null;
        stableTarget = stable?.version ?? null;
      } catch (reason) {
        // The move read for another release no longer describes the latest one.
        if (stableMove && stableMove.target !== stable?.version) stableMove = null;
        problems.push(reason instanceof Error ? reason.message : String(reason));
      }
      error = problems.length ? problems.join('; ') : null;
      checkedAt = now();
      inFlight = null;
      return snapshot();
    })();
    return inFlight;
  };

  return {
    status() {
      if (!releaseCheckDisabledReason(env()) && stale() && !inFlight) void refresh();
      return snapshot();
    },
    refresh,
    checkMove,
  };
}
