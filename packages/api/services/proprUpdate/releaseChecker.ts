import {
  PROPR_AIR_GAPPED_ENV,
  PROPR_UPDATE_CHECK_ENV,
  proprRunningVersion,
  compareStableVersions,
  fetchLatestProprRelease,
  isStableVersion,
  type ProprRelease,
} from '@propr/shared';

/**
 * The latest stable ProPR release, checked in the background and cached for
 * a few hours (#4118). Reads never wait on the network: {@link
 * ReleaseChecker.status} answers from the cache and starts a refresh when it
 * is stale. Turned off with `PROPR_UPDATE_CHECK=off` or on an air-gapped
 * deployment (`PROPR_AIR_GAPPED=1`).
 */

export const RELEASE_CHECK_TTL_MS = 6 * 60 * 60 * 1000;
export const RELEASE_CHECK_ERROR_TTL_MS = 30 * 60 * 1000;

export interface ReleaseCheckStatus {
  enabled: boolean;
  /** Why the check is off; null while enabled. */
  disabledReason: string | null;
  currentVersion: string;
  latest: ProprRelease | null;
  updateAvailable: boolean;
  /** When the last check finished (success or failure); null before the first. */
  checkedAt: string | null;
  /** The last check's failure; null when it succeeded. */
  error: string | null;
}

export interface ReleaseCheckerOptions {
  env?: NodeJS.ProcessEnv;
  currentVersion?: string;
  fetchLatest?: () => Promise<ProprRelease | null>;
  now?: () => number;
  ttlMs?: number;
  errorTtlMs?: number;
}

export interface ReleaseChecker {
  /** The cached status; starts a background refresh when stale. Never waits. */
  status(): ReleaseCheckStatus;
  /** Check now (one request at a time) and return the result. */
  refresh(): Promise<ReleaseCheckStatus>;
}

function isTruthy(value: string | undefined): boolean {
  return /^(1|true|yes|on)$/i.test(value?.trim() ?? '');
}

/** Why the release check is off, or null when it runs. */
export function releaseCheckDisabledReason(env: NodeJS.ProcessEnv): string | null {
  if (isTruthy(env[PROPR_AIR_GAPPED_ENV])) return `${PROPR_AIR_GAPPED_ENV} is set: this deployment has no internet access`;
  const setting = env[PROPR_UPDATE_CHECK_ENV]?.trim();
  if (setting && /^(0|false|no|off|disabled?)$/i.test(setting)) return `${PROPR_UPDATE_CHECK_ENV}=${setting}`;
  return null;
}

export function isUpdateAvailable(currentVersion: string, latest: ProprRelease | null): boolean {
  if (!latest || !isStableVersion(currentVersion)) return false;
  return compareStableVersions(latest.version, currentVersion) > 0;
}

export function createReleaseChecker(options: ReleaseCheckerOptions = {}): ReleaseChecker {
  const env = () => options.env ?? process.env;
  const currentVersion = options.currentVersion ?? proprRunningVersion(options.env);
  const fetchLatest = options.fetchLatest ?? (() => fetchLatestProprRelease());
  const now = options.now ?? Date.now;
  const ttlMs = options.ttlMs ?? RELEASE_CHECK_TTL_MS;
  const errorTtlMs = options.errorTtlMs ?? RELEASE_CHECK_ERROR_TTL_MS;

  let latest: ProprRelease | null = null;
  let checkedAt: number | null = null;
  let error: string | null = null;
  let inFlight: Promise<ReleaseCheckStatus> | null = null;

  const snapshot = (): ReleaseCheckStatus => {
    const disabledReason = releaseCheckDisabledReason(env());
    if (disabledReason) {
      return { enabled: false, disabledReason, currentVersion, latest: null, updateAvailable: false, checkedAt: null, error: null };
    }
    return {
      enabled: true,
      disabledReason: null,
      currentVersion,
      latest,
      updateAvailable: isUpdateAvailable(currentVersion, latest),
      checkedAt: checkedAt === null ? null : new Date(checkedAt).toISOString(),
      error,
    };
  };

  const stale = (): boolean => checkedAt === null || now() - checkedAt >= (error ? errorTtlMs : ttlMs);

  const refresh = (): Promise<ReleaseCheckStatus> => {
    if (releaseCheckDisabledReason(env())) return Promise.resolve(snapshot());
    inFlight ??= (async () => {
      try {
        const release = await fetchLatest();
        // Keep the last known release when GitHub lists none (it never removes one).
        if (release) latest = release;
        error = null;
      } catch (reason) {
        error = reason instanceof Error ? reason.message : String(reason);
      } finally {
        checkedAt = now();
        inFlight = null;
      }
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
  };
}
