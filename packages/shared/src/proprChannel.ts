/**
 * The development channel of the Fly self-update (#4119): a Fly instance can
 * move to the latest nightly `main` build (`docker.io/propr/app:dev-<sha>`)
 * without waiting for a release.
 *
 * Dev builds carry no version number of their own (they ship the package
 * version of the release before them), so the moves between builds follow
 * git ancestry, not semver:
 *
 * - dev → newer dev: the target commit descends from the running one;
 * - stable → dev: the dev commit descends from the running release;
 * - dev → stable: the release commit contains the running dev commit. A
 *   release that does not may lack migrations the dev build already applied.
 *
 * Ancestry comes from the GitHub compare API. Network calls take an
 * injectable `fetch` so tests stub them.
 */

import {
  PROPR_DEV_TAG,
  PROPR_GITHUB_REPOSITORY,
  isProprDevVersion,
  isStableVersion,
  normalizeProprImageVersion,
  normalizeStableVersion,
  proprAppImageLabels,
  proprDevVersion,
  proprDevVersionSha,
} from './proprRelease.js';
import { PROPR_VERSION } from './proprCompatibility.js';

export type ProprChannel = 'stable' | 'dev';
/** Env vars as a process sees them (a plain record: this module is bundled for the browser too). */
export type ProprBuildEnv = Record<string, string | undefined>;

/** Build metadata baked into the app image (docker/Dockerfile.app.prod) as env vars. */
export const PROPR_BUILD_CHANNEL_ENV = 'PROPR_BUILD_CHANNEL';
export const PROPR_BUILD_SHA_ENV = 'PROPR_BUILD_SHA';
export const PROPR_BUILD_DATE_ENV = 'PROPR_BUILD_DATE';
/** Image label naming the channel an app image was built for (`stable` or `dev`). */
export const PROPR_CHANNEL_LABEL = 'dev.propr.channel';
/** OCI labels every app image carries (scripts/build-images.sh). */
export const OCI_REVISION_LABEL = 'org.opencontainers.image.revision';
export const OCI_CREATED_LABEL = 'org.opencontainers.image.created';

/** The warning shown (and confirmed by an administrator) before a move to a development build. */
export const PROPR_DEV_BUILD_WARNING = "Development builds are unreleased nightly builds of main: the PR's CI passed, but they have not had release testing, and may contain unfinished features or bugs. "
  + 'Once a development build has migrated the database, you cannot go back to an older release: you can only move to a newer development build, '
  + 'or to the next release that includes it.';

export interface ProprBuildInfo {
  channel: ProprChannel;
  /** The package version the build ships (`0.9.4`); a dev build ships the one of the release before it. */
  packageVersion: string;
  /** The full commit sha the image was built from; null when unknown. */
  sha: string | null;
  /** When the image was built (ISO 8601); null when unknown. */
  builtAt: string | null;
  /**
   * The version this build identifies as wherever versions are compared (the
   * update record, /health, the rollback guard, the database snapshots): the
   * package version for a stable build, `dev-<full sha>` for a dev build.
   */
  version: string;
  /** For people: `0.9.4`, or `dev @ abc1234 (2026-12-09)`. */
  label: string;
}

function readEnv(env: ProprBuildEnv | undefined): ProprBuildEnv {
  if (env) return env;
  // Bundled for the browser too: there is no process there.
  const host = globalThis as { process?: { env?: ProprBuildEnv } };
  return host.process?.env ?? {};
}

/** `dev @ abc1234 (2026-12-09)` for a dev build; the version itself otherwise. */
export function describeProprVersion(version: string | null | undefined, builtAt?: string | null): string {
  const sha = proprDevVersionSha(version);
  if (!sha) return version ?? 'unknown';
  const date = builtAt && !Number.isNaN(Date.parse(builtAt)) ? new Date(builtAt).toISOString().slice(0, 10) : null;
  return `dev @ ${sha.slice(0, 7)}${date ? ` (${date})` : ''}`;
}

/** What this process was built from (env vars set by the app image). */
export function proprBuildInfo(env?: ProprBuildEnv): ProprBuildInfo {
  const values = readEnv(env);
  const rawSha = values[PROPR_BUILD_SHA_ENV]?.trim().toLowerCase() ?? '';
  const sha = /^[0-9a-f]{40}$/.test(rawSha) ? rawSha : null;
  const rawDate = values[PROPR_BUILD_DATE_ENV]?.trim() ?? '';
  const builtAt = rawDate && !Number.isNaN(Date.parse(rawDate)) ? rawDate : null;
  // A dev build without its commit cannot be placed in history: it reads as the package version.
  const channel: ProprChannel = values[PROPR_BUILD_CHANNEL_ENV]?.trim().toLowerCase() === 'dev' && sha ? 'dev' : 'stable';
  const version = channel === 'dev' ? proprDevVersion(sha as string) : PROPR_VERSION;
  return { channel, packageVersion: PROPR_VERSION, sha, builtAt, version, label: describeProprVersion(version, builtAt) };
}

/** The version this process identifies as (see {@link ProprBuildInfo.version}). */
export function proprRunningVersion(env?: ProprBuildEnv): string {
  return proprBuildInfo(env).version;
}

/** The channel a version belongs to; null for anything else. */
export function proprVersionChannel(version: string | null | undefined): ProprChannel | null {
  if (isProprDevVersion(version)) return 'dev';
  return isStableVersion(version) ? 'stable' : null;
}

/** The git ref a version was built from: `v0.9.4` for a release, the commit for a dev build. */
export function proprVersionGitRef(version: string): string {
  const sha = proprDevVersionSha(version);
  if (sha) return sha;
  const stable = normalizeStableVersion(version);
  if (!stable) throw new Error(`${version} is not a stable ProPR release or a development build`);
  return `v${stable}`;
}

/** The GitHub page listing the commits from `from` to `to`. */
export function proprCompareUrl(from: string, to: string): string {
  return `https://github.com/${PROPR_GITHUB_REPOSITORY}/compare/${proprVersionGitRef(from)}...${proprVersionGitRef(to)}`;
}

// ---------------------------------------------------------------------------
// The latest nightly build
// ---------------------------------------------------------------------------

export interface ProprDevBuild {
  /** `dev-<full sha>`. */
  version: string;
  sha: string;
  /** When the image was built (ISO 8601); null when the image does not say. */
  builtAt: string | null;
}

/** The dev build an app image's labels describe, or null when they name no commit. */
export function devBuildFromLabels(labels: Record<string, string>): ProprDevBuild | null {
  const sha = labels[OCI_REVISION_LABEL]?.trim().toLowerCase() ?? '';
  if (!/^[0-9a-f]{40}$/.test(sha)) return null;
  if (labels[PROPR_CHANNEL_LABEL] !== undefined && labels[PROPR_CHANNEL_LABEL] !== 'dev') return null;
  const created = labels[OCI_CREATED_LABEL]?.trim() ?? '';
  return { version: proprDevVersion(sha), sha, builtAt: created && !Number.isNaN(Date.parse(created)) ? created : null };
}

/**
 * The latest nightly build: the one `docker.io/propr/app:dev` names (its
 * labels). Null when there is none yet; throws when the registry cannot be read.
 */
export async function fetchLatestProprDevBuild(options: { fetchImpl?: typeof fetch; timeoutMs?: number } = {}): Promise<ProprDevBuild | null> {
  let labels: Record<string, string>;
  try {
    labels = await proprAppImageLabels(PROPR_DEV_TAG, options);
  } catch (error) {
    // No `dev` tag yet: no nightly build was published.
    if (error instanceof Error && / HTTP 404 /.test(` ${error.message} `)) return null;
    throw error;
  }
  return devBuildFromLabels(labels);
}

// ---------------------------------------------------------------------------
// Ancestry
// ---------------------------------------------------------------------------

/** How `head` relates to `base` in git history (the GitHub compare API's answer). */
export interface ProprCommitComparison {
  /** `ahead`: head descends from base; `identical`; `behind`: base descends from head; `diverged`: neither. */
  status: 'ahead' | 'behind' | 'identical' | 'diverged';
  aheadBy: number;
  behindBy: number;
  /** The GitHub page listing the commits. */
  url: string;
}

/** Compares two git refs of integry/propr (`base...head`). Throws on network or HTTP errors. */
export async function compareProprCommits(
  base: string,
  head: string,
  options: { fetchImpl?: typeof fetch; timeoutMs?: number; token?: string | null } = {},
): Promise<ProprCommitComparison> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const path = `${encodeURIComponent(base)}...${encodeURIComponent(head)}`;
  const headers: Record<string, string> = { Accept: 'application/vnd.github+json', 'User-Agent': 'propr-update-check' };
  if (options.token) headers.Authorization = `Bearer ${options.token}`;
  const response = await fetchImpl(`https://api.github.com/repos/${PROPR_GITHUB_REPOSITORY}/compare/${path}?per_page=1`, {
    headers,
    signal: AbortSignal.timeout(options.timeoutMs ?? 10_000),
  });
  if (!response.ok) throw new Error(`GitHub compare ${base}...${head} returned HTTP ${response.status}`);
  const body = await response.json() as Record<string, unknown>;
  const status = body.status;
  if (status !== 'ahead' && status !== 'behind' && status !== 'identical' && status !== 'diverged') {
    throw new Error(`GitHub compare ${base}...${head} named no status`);
  }
  return {
    status,
    aheadBy: typeof body.ahead_by === 'number' ? body.ahead_by : 0,
    behindBy: typeof body.behind_by === 'number' ? body.behind_by : 0,
    url: typeof body.html_url === 'string' && body.html_url ? body.html_url : `https://github.com/${PROPR_GITHUB_REPOSITORY}/compare/${base}...${head}`,
  };
}

export type ChannelMoveProblemCode =
  | 'same_version'
  | 'not_a_version'
  /** dev → dev or stable → dev: the target commit does not descend from the running one. */
  | 'not_descendant'
  /** dev → stable: the release does not contain the running dev commit. */
  | 'dev_not_in_release';

/**
 * Why a move from `current` to `target` must not be made, or null when it
 * may, given how `target` compares to `current` in git history
 * (`base = current`, `head = target`). Only moves that involve a dev build are
 * decided here; stable → stable stays semver ({@link updateTargetProblem}).
 */
export function channelMoveProblem(
  current: string,
  target: string,
  comparison: Pick<ProprCommitComparison, 'status'>,
): { code: ChannelMoveProblemCode; message: string } | null {
  const from = normalizeProprImageVersion(current);
  const to = normalizeProprImageVersion(target);
  if (!from || !to) {
    return { code: 'not_a_version', message: `A move from ${current} to ${target} cannot be checked: both must be a stable release or a development build` };
  }
  const fromLabel = describeProprVersion(from);
  const toLabel = describeProprVersion(to);
  if (from === to) return { code: 'same_version', message: `${toLabel} is already running` };
  // A release cut from the running dev commit contains it (and its migrations): moving to it is a channel change.
  if (comparison.status === 'identical' && isProprDevVersion(from) && isStableVersion(to)) return null;
  if (comparison.status === 'identical') return { code: 'same_version', message: `${toLabel} is already running` };
  if (comparison.status === 'ahead') return null;
  if (isProprDevVersion(from) && isStableVersion(to)) {
    return {
      code: 'dev_not_in_release',
      message: `Release ${to} does not include the running development build (${fromLabel}): the database may hold migrations ${to} lacks, so it may not start. `
        + 'Stay on the development channel, or wait for the next release, which will include this build.',
    };
  }
  return {
    code: 'not_descendant',
    message: `${toLabel} is not newer than the running ${fromLabel} in git history (${comparison.status === 'behind' ? 'it is older' : 'their histories diverged'}); `
      + 'only builds that include the running one are installed (the database may already be migrated past it).',
  };
}

/** Whether a move is one {@link channelMoveProblem} decides (it involves a dev build), rather than stable → stable. */
export function isChannelMove(current: string | null | undefined, target: string | null | undefined): boolean {
  return isProprDevVersion(current) || isProprDevVersion(target);
}
