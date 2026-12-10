/**
 * ProPR release versions and the Fly self-update (#4118), shared by the API
 * (Settings → About & updates, one-click update on Fly) and the CLI
 * (`propr deploy fly --update`) so both apply the same rules:
 *
 * - only stable releases (`X.Y.Z`, no pre-release suffix) are offered;
 * - never a downgrade, never the version already running;
 * - the target image must exist in the registry before the Machine is switched;
 * - the image the Machine ran before is kept in its metadata for rollback.
 *
 * Network calls take an injectable `fetch` so tests stub them. Nothing here
 * logs or returns a token.
 */

import type { IdleBlocker } from './idleShutdown.js';

/** The published control-plane image (the one fly.toml pins). */
export const PROPR_APP_IMAGE_REPOSITORY = 'docker.io/propr/app';
export const PROPR_GITHUB_REPOSITORY = 'integry/propr';
export const PROPR_RELEASES_API_URL = `https://api.github.com/repos/${PROPR_GITHUB_REPOSITORY}/releases?per_page=30`;

/**
 * The moving tag of the nightly development build (#4119). It is never
 * deployed as it is: it is only read to find the build it names, which is
 * deployed as `dev-<full sha>` pinned to its digest.
 */
export const PROPR_DEV_TAG = 'dev';
const DEV_VERSION = /^dev-([0-9a-f]{40})$/;

/** `dev-<full sha>`: the version (and image tag) of the development build of commit `sha`. */
export function proprDevVersion(sha: string): string {
  const normalized = sha.trim().toLowerCase();
  if (!/^[0-9a-f]{40}$/.test(normalized)) throw new Error(`${sha} is not a full git commit sha`);
  return `dev-${normalized}`;
}

/** The commit of a development build version (`dev-<full sha>`), or null for anything else. */
export function proprDevVersionSha(value: string | null | undefined): string | null {
  return DEV_VERSION.exec(value?.trim().toLowerCase() ?? '')?.[1] ?? null;
}

/** Whether `value` is a development build version (`dev-<full sha>`). */
export function isProprDevVersion(value: string | null | undefined): boolean {
  return proprDevVersionSha(value) !== null;
}

/** A stable release (`X.Y.Z`) or a development build (`dev-<full sha>`), normalised; null for anything else. */
export function normalizeProprImageVersion(value: string | null | undefined): string | null {
  const sha = proprDevVersionSha(value);
  return sha ? `dev-${sha}` : normalizeStableVersion(value);
}

/** The registry tag a version reads: a stable release, a development build, or the moving `dev` tag. */
function registryTag(version: string): string | null {
  return normalizeProprImageVersion(version) ?? (version.trim() === PROPR_DEV_TAG ? PROPR_DEV_TAG : null);
}

/** Set to `off`/`false`/`0` to turn the release check off. */
export const PROPR_UPDATE_CHECK_ENV = 'PROPR_UPDATE_CHECK';
/** Set to `1`/`true` on hosts without internet access: no release check and no self-update. */
export const PROPR_AIR_GAPPED_ENV = 'PROPR_AIR_GAPPED';
/** Fly secret holding the app-scoped deploy token the Machine updates itself with. */
export const FLY_UPDATE_TOKEN_ENV = 'PROPR_FLY_UPDATE_TOKEN';
/** Machine metadata key that records the image the Machine ran before a self-update. */
export const FLY_PREVIOUS_IMAGE_METADATA_KEY = 'propr-previous-image';
/** Machine metadata key naming a Machine's role in a ProPR app (shared with `propr deploy fly`'s control-plane tag). */
export const FLY_ROLE_METADATA_KEY = 'propr-role';
/** The role of the short-lived rollback guard an update starts from the previous ProPR app image. */
export const FLY_UPDATE_GUARD_ROLE = 'update-guard';
/**
 * What the update page says before a pasted Fly token is saved. Its scope is
 * never verified: `fly tokens create deploy -a <app>` prints a macaroon
 * (`FlyV1 fm2_…`), but an organization token (`fly tokens create org`) has the
 * same format, and the check against this Machine passes for both.
 */
export const FLY_TOKEN_SCOPE_WARNING = 'ProPR cannot verify which apps this token reaches: it only checks that the token can update this Machine. '
  + 'An organization or other broader token passes that check too, and would give this instance and its rollback guard access beyond this app. '
  + 'Paste only a deploy token created for this app.';
/** The sentence the update page and the CLI show about the repository's fly.toml pin. */
export const FLY_UPDATE_PIN_NOTE = 'To keep this version on future dashboard deploys, redeploy from an up-to-date integry/propr `main`.';
/**
 * A rollback runs in two restarts, so that going back to an earlier image
 * never needs code that image does not have. First the Machine restarts on
 * the image it runs now (the newer one) in a restore-only boot: its command is
 * replaced by {@link FLY_ROLLBACK_RESTORE_ENTRY}, which puts the database back
 * as the earlier image left it, then switches the Machine to that image itself
 * through the Machines API, with the original command (see
 * packages/api/services/proprUpdate/rollbackRestore.ts). This env var carries
 * the plan ({@link FlyRollbackRestorePlan}) to that boot.
 */
export const FLY_ROLLBACK_RESTORE_ENV = 'PROPR_UPDATE_ROLLBACK';
/** The compiled restore-only boot in the app image (dist/ under /usr/src/app). */
export const FLY_ROLLBACK_RESTORE_ENTRY = '/usr/src/app/dist/packages/api/services/proprUpdate/rollbackRestoreMain.js';
/**
 * Image label (docker/Dockerfile.app.prod) of an app image that ships the
 * restore-only boot. An image without it (published before it existed)
 * cannot restore the database for a rollback away from it.
 */
export const PROPR_ROLLBACK_RESTORE_LABEL = 'dev.propr.rollback-restore';

/**
 * Idle-detector signals that mean work an update's restart would interrupt
 * (the same signals idle shutdown drains on, less browser sessions and HTTP
 * requests: the administrator updating is one). Shown as a warning before an
 * update; nothing holds the work back or waits for it.
 */
export const UPDATE_RUNNING_WORK_SIGNALS: readonly string[] = [
  'queue_jobs', 'agent_runs', 'followup_handoffs', 'connect_deliveries', 'goals', 'ultrafix_loops', 'separate_processes',
];

/**
 * `unavailable` blockers that cannot hide running work: the per-API request
 * counters (browser sessions and HTTP/MCP requests are not work an update
 * drains) and the idle shutdown setting itself. Every other source the idle
 * detector could not read may be one that would have reported running work.
 */
const UPDATE_IRRELEVANT_UNAVAILABLE = [/^could not read API activity from /, /^could not read the idle shutdown setting$/];

export interface UpdateRunningWork {
  /** Work the restart would interrupt. */
  running: IdleBlocker[];
  /** Sources the idle detector failed to read, so running work there is unknown. */
  unreadable: IdleBlocker[];
}

/**
 * Splits a fresh idle status's blockers into running work and unread sources.
 * A fresh status records when the detector looked, not that it saw
 * everything: an update must treat any unread work source as unknown activity.
 */
export function classifyUpdateRunningWork(blockers: readonly IdleBlocker[]): UpdateRunningWork {
  return {
    running: blockers.filter(blocker => UPDATE_RUNNING_WORK_SIGNALS.includes(blocker.signal)),
    unreadable: blockers.filter(blocker => blocker.signal === 'unavailable'
      && !UPDATE_IRRELEVANT_UNAVAILABLE.some(pattern => pattern.test(blocker.detail))),
  };
}

/**
 * How many runs an update's restart interrupts, from the idle detector's
 * blockers: the count each one reports (`3 active agent runs`,
 * `tasks: 2 active`), or one when it reports none.
 */
export function countUpdateRunningWork(blockers: ReadonlyArray<Pick<IdleBlocker, 'detail'>>): number {
  return blockers.reduce((total, blocker) => {
    const count = reportedRunCount(blocker.detail);
    return total + (count === null ? 1 : Math.max(1, count));
  }, 0);
}

/**
 * The count a blocker's detail reports: the number before `active`
 * (`3 active agent runs`, `tasks: 2 active`), else a leading number. Parsed
 * word by word, without a backtracking regular expression, since the detail
 * text comes from the idle detector's sources.
 */
function reportedRunCount(detail: string): number | null {
  const words = detail.split(' ');
  const isNumber = (word: string): boolean => word.length > 0 && [...word].every(c => c >= '0' && c <= '9');
  for (let index = 1; index < words.length; index++) {
    const previous = words[index - 1];
    if (words[index].startsWith('active') && isNumber(previous)) return Number(previous);
  }
  let end = 0;
  while (end < detail.length && detail[end] >= '0' && detail[end] <= '9') end++;
  if (end === 0 || /\w/.test(detail.charAt(end))) return null;
  return Number(detail.slice(0, end));
}

/** The warning shown before an update's restart: `N runs in progress will be interrupted`. */
export function describeUpdateRunningWork(blockers: ReadonlyArray<Pick<IdleBlocker, 'detail'>>): string {
  const count = countUpdateRunningWork(blockers);
  return `${count} ${count === 1 ? 'run' : 'runs'} in progress will be interrupted`;
}

export type ProprVersionTuple = [number, number, number];

/** `1.2.3` or `v1.2.3` → [1, 2, 3]; null for anything else, pre-releases included. */
export function parseStableVersion(value: string | null | undefined): ProprVersionTuple | null {
  const match = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(value?.trim() ?? '');
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

export function isStableVersion(value: string | null | undefined): boolean {
  return parseStableVersion(value) !== null;
}

/** Normalised `X.Y.Z` (no leading `v`), or null when not a stable version. */
export function normalizeStableVersion(value: string | null | undefined): string | null {
  const parsed = parseStableVersion(value);
  return parsed ? parsed.join('.') : null;
}

/** Negative when a < b, 0 when equal, positive when a > b. Both must be stable versions. */
export function compareStableVersions(a: string, b: string): number {
  const left = parseStableVersion(a);
  const right = parseStableVersion(b);
  if (!left || !right) throw new Error(`Cannot compare ${a} and ${b}: only stable X.Y.Z versions are compared`);
  for (let index = 0; index < 3; index += 1) {
    if (left[index] !== right[index]) return left[index] - right[index];
  }
  return 0;
}

/** `docker.io/propr/app:<version>`, for a stable release or a development build (`dev-<full sha>`). */
export function proprAppImage(version: string): string {
  const normalized = normalizeProprImageVersion(version);
  if (!normalized) throw new Error(`${version} is not a stable ProPR release or a development build`);
  return `${PROPR_APP_IMAGE_REPOSITORY}:${normalized}`;
}

export function proprReleaseNotesUrl(version: string): string {
  return `https://github.com/${PROPR_GITHUB_REPOSITORY}/releases/tag/v${normalizeStableVersion(version) ?? version}`;
}

/** Whether `image` is the ProPR app image (any registry prefix, tag or digest). */
export function isProprAppImage(image: string | null | undefined): boolean {
  if (!image) return false;
  const repository = image.trim().replace(/@sha256:[a-f0-9]+$/i, '').replace(/:[^/:]+$/, '');
  return /^(?:(?:docker\.io|index\.docker\.io|registry-1\.docker\.io)\/)?propr\/app$/.test(repository);
}

/**
 * The version a ProPR app image reference names: its stable version tag, or
 * `dev-<full sha>` for a development build; null otherwise (no tag, `latest`,
 * the moving `dev` tag, a digest only, another image).
 */
export function proprImageVersion(image: string | null | undefined): string | null {
  if (!image || !isProprAppImage(image)) return null;
  const tag = /:([^/:@]+)(?:@sha256:[a-f0-9]+)?$/i.exec(image.trim())?.[1];
  return normalizeProprImageVersion(tag);
}

export type UpdateTargetProblem = 'not_stable' | 'downgrade' | 'same_version' | 'current_unknown';

/**
 * Why `target` must not be installed over `current`, or null when it may.
 * Only a newer stable release passes.
 */
export function updateTargetProblem(current: string | null | undefined, target: string): { code: UpdateTargetProblem; message: string } | null {
  if (!isStableVersion(target)) {
    return { code: 'not_stable', message: `${target} is not a stable ProPR release; only X.Y.Z releases are installed` };
  }
  if (isProprDevVersion(current)) {
    return {
      code: 'current_unknown',
      message: `The running version is a development build (${current}): a move to a release is checked against git history, not version numbers. Update it from Settings → About & updates`,
    };
  }
  if (!isStableVersion(current)) {
    return { code: 'current_unknown', message: `The running version (${current ?? 'unknown'}) is not a stable release, so an update cannot be checked against it` };
  }
  const order = compareStableVersions(target, current as string);
  if (order < 0) return { code: 'downgrade', message: `${normalizeStableVersion(target)} is older than the running ${normalizeStableVersion(current)}; ProPR never downgrades (the database may already be migrated past it)` };
  if (order === 0) return { code: 'same_version', message: `${normalizeStableVersion(target)} is already running` };
  return null;
}

export interface GitHubReleaseSummary {
  tag_name?: unknown;
  draft?: unknown;
  prerelease?: unknown;
  html_url?: unknown;
  published_at?: unknown;
}

export interface ProprRelease {
  version: string;
  releaseNotesUrl: string;
  publishedAt: string | null;
}

/** The newest stable, published release in a GitHub releases list. */
export function pickLatestStableRelease(releases: readonly GitHubReleaseSummary[]): ProprRelease | null {
  let best: ProprRelease | null = null;
  for (const release of releases) {
    if (release.draft === true || release.prerelease === true) continue;
    const version = typeof release.tag_name === 'string' ? normalizeStableVersion(release.tag_name) : null;
    if (!version) continue;
    if (best && compareStableVersions(version, best.version) <= 0) continue;
    best = {
      version,
      releaseNotesUrl: typeof release.html_url === 'string' && release.html_url ? release.html_url : proprReleaseNotesUrl(version),
      publishedAt: typeof release.published_at === 'string' ? release.published_at : null,
    };
  }
  return best;
}

/** Latest stable ProPR release from GitHub. Throws on network or HTTP errors. */
export async function fetchLatestProprRelease(options: { fetchImpl?: typeof fetch; timeoutMs?: number } = {}): Promise<ProprRelease | null> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const response = await fetchImpl(PROPR_RELEASES_API_URL, {
    headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'propr-update-check' },
    signal: AbortSignal.timeout(options.timeoutMs ?? 10_000),
  });
  if (!response.ok) throw new Error(`GitHub releases returned HTTP ${response.status}`);
  const body = await response.json() as unknown;
  if (!Array.isArray(body)) throw new Error('GitHub releases response was not a list');
  return pickLatestStableRelease(body as GitHubReleaseSummary[]);
}

const MANIFEST_ACCEPT = [
  'application/vnd.oci.image.index.v1+json',
  'application/vnd.docker.distribution.manifest.list.v2+json',
  'application/vnd.oci.image.manifest.v1+json',
  'application/vnd.docker.distribution.manifest.v2+json',
].join(', ');

const SHA256_DIGEST = /^sha256:[a-f0-9]{64}$/;

/** The `sha256:` digest an image reference is pinned to, or null (a tag only). */
export function proprImageDigest(image: string | null | undefined): string | null {
  const digest = /@(sha256:[a-f0-9]{64})$/.exec(image?.trim() ?? '')?.[1];
  return digest ?? null;
}

/**
 * `image` pinned to `digest` (`docker.io/propr/app:X.Y.Z@sha256:…`): Fly pulls
 * exactly those bits, whatever the tag points to later. The tag stays for
 * people (and for the version it names).
 */
export function pinProprAppImage(image: string, digest: string): string {
  if (!SHA256_DIGEST.test(digest)) throw new Error(`${digest} is not a sha256 image digest`);
  return `${image.trim().replace(/@sha256:[a-f0-9]+$/i, '')}@${digest}`;
}

/**
 * The digest `docker.io/propr/app:<version>` points to now (its manifest, or
 * the multi-platform index): an anonymous pull token, then a manifest HEAD,
 * whose `Docker-Content-Digest` names it. An update deploys the image by that
 * digest, so what was checked is what runs, even if the tag is pushed again.
 * Resolves null on 404; throws when the registry cannot be asked (an outage
 * is not a missing release) or names no digest.
 */
export async function resolveProprAppImageDigest(version: string, options: { fetchImpl?: typeof fetch; timeoutMs?: number } = {}): Promise<string | null> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const tag = registryTag(version);
  if (!tag) throw new Error(`${version} is not a stable ProPR release or a development build`);
  const timeout = () => AbortSignal.timeout(options.timeoutMs ?? 10_000);
  const tokenResponse = await fetchImpl('https://auth.docker.io/token?service=registry.docker.io&scope=repository:propr/app:pull', { signal: timeout() });
  if (!tokenResponse.ok) throw new Error(`Docker Hub token request returned HTTP ${tokenResponse.status}`);
  const { token } = await tokenResponse.json() as { token?: unknown };
  if (typeof token !== 'string' || !token) throw new Error('Docker Hub did not return a pull token');
  const manifest = await fetchImpl(`https://registry-1.docker.io/v2/propr/app/manifests/${encodeURIComponent(tag)}`, {
    method: 'HEAD',
    headers: { Authorization: `Bearer ${token}`, Accept: MANIFEST_ACCEPT },
    signal: timeout(),
  });
  if (manifest.status === 404) return null;
  if (!manifest.ok) throw new Error(`Docker Hub manifest check returned HTTP ${manifest.status}`);
  const digest = manifest.headers.get('docker-content-digest')?.trim().toLowerCase() ?? '';
  if (!SHA256_DIGEST.test(digest)) throw new Error(`Docker Hub named no sha256 digest for ${PROPR_APP_IMAGE_REPOSITORY}:${tag}`);
  return digest;
}

/** Whether `docker.io/propr/app:<version>` exists (see {@link resolveProprAppImageDigest}). */
export async function proprAppImageExists(version: string, options: { fetchImpl?: typeof fetch; timeoutMs?: number } = {}): Promise<boolean> {
  return (await resolveProprAppImageDigest(version, options)) !== null;
}

/**
 * The labels of `docker.io/propr/app:<version>` (its image config, for the
 * linux/amd64 image of a multi-platform release). Throws when the registry
 * cannot be read, so an outage is never taken for an image without a label.
 */
export async function proprAppImageLabels(version: string, options: { fetchImpl?: typeof fetch; timeoutMs?: number } = {}): Promise<Record<string, string>> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const tag = registryTag(version);
  if (!tag) throw new Error(`${version} is not a stable ProPR release or a development build`);
  const image = `${PROPR_APP_IMAGE_REPOSITORY}:${tag}`;
  const timeout = () => AbortSignal.timeout(options.timeoutMs ?? 10_000);
  const tokenResponse = await fetchImpl('https://auth.docker.io/token?service=registry.docker.io&scope=repository:propr/app:pull', { signal: timeout() });
  if (!tokenResponse.ok) throw new Error(`Docker Hub token request returned HTTP ${tokenResponse.status}`);
  const { token } = await tokenResponse.json() as { token?: unknown };
  if (typeof token !== 'string' || !token) throw new Error('Docker Hub did not return a pull token');
  const get = async (path: string, accept: string): Promise<JsonRecord> => {
    const response = await fetchImpl(`https://registry-1.docker.io/v2/propr/app/${path}`, { headers: { Authorization: `Bearer ${token}`, Accept: accept }, signal: timeout() });
    if (!response.ok) throw new Error(`Docker Hub returned HTTP ${response.status} for ${path}`);
    const body = await response.json() as unknown;
    if (!isRecord(body)) throw new Error(`Docker Hub returned no JSON object for ${path}`);
    return body;
  };
  let manifest = await get(`manifests/${encodeURIComponent(tag)}`, MANIFEST_ACCEPT);
  if (Array.isArray(manifest.manifests)) {
    const entries = manifest.manifests.filter(isRecord);
    const amd64 = entries.find(entry => isRecord(entry.platform) && entry.platform.os === 'linux' && entry.platform.architecture === 'amd64') ?? entries[0];
    if (!amd64 || typeof amd64.digest !== 'string') throw new Error(`${image} lists no image`);
    manifest = await get(`manifests/${amd64.digest}`, MANIFEST_ACCEPT);
  }
  const digest = isRecord(manifest.config) ? manifest.config.digest : undefined;
  if (typeof digest !== 'string') throw new Error(`${image} has no image config`);
  const config = await get(`blobs/${digest}`, 'application/json');
  const labels = isRecord(config.config) && isRecord(config.config.Labels) ? config.config.Labels : {};
  return Object.fromEntries(Object.entries(labels).filter((entry): entry is [string, string] => typeof entry[1] === 'string'));
}

// ---------------------------------------------------------------------------
// Fly Machine image switch
// ---------------------------------------------------------------------------

type JsonRecord = Record<string, unknown>;

export interface FlyMachineSnapshot {
  id: string;
  state?: string;
  region?: string;
  instance_id?: string;
  image_ref?: { registry?: string; repository?: string; tag?: string; digest?: string; labels?: Record<string, string> | null } | null;
  config?: JsonRecord;
  /** The Machine's recent events, as the Machines API lists them (newest first). */
  events?: FlyMachineEvent[] | null;
}

/** One Machines API event: `exit` events carry how the Machine's process ended. */
export interface FlyMachineEvent {
  type?: string;
  status?: string;
  source?: string;
  /** Epoch ms. */
  timestamp?: number;
  request?: {
    exit_event?: { exit_code?: number; guest_exit_code?: number; oom_killed?: boolean; requested_stop?: boolean; restarting?: boolean } | null;
  } | null;
}

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * The ProPR app image a Machine config runs: the top-level `image` (a Fly
 * dashboard launch, one container) or the `app` container's image
 * (`propr deploy fly`, multi-container).
 */
export function flyMachineAppImage(config: JsonRecord | undefined): string | null {
  if (!config) return null;
  if (typeof config.image === 'string' && isProprAppImage(config.image)) return config.image;
  const containers = Array.isArray(config.containers) ? config.containers.filter(isRecord) : [];
  const app = containers.find(container => container.name === 'app' && typeof container.image === 'string' && isProprAppImage(container.image))
    ?? containers.find(container => typeof container.image === 'string' && isProprAppImage(container.image));
  return app ? app.image as string : null;
}

/**
 * The ProPR app image a Machine runs, pinned to the digest it actually runs:
 * its config's image when that names a digest, else that image pinned to the
 * digest the Machines API reports for it (`image_ref.digest`), so a rollback
 * to it returns to those bits even if the tag was pushed again since. The
 * config's image as it is when no digest is reported (an update then refuses
 * to record it, see {@link buildFlyMachineImageUpdate}).
 */
export function flyMachineRunningImage(machine: Pick<FlyMachineSnapshot, 'config' | 'image_ref'>): string | null {
  const image = flyMachineAppImage(machine.config);
  if (!image || proprImageDigest(image)) return image;
  const digest = machine.image_ref?.digest?.trim().toLowerCase();
  const tag = machine.image_ref?.tag?.trim();
  // A digest reported for another tag (or another repository) is not this image's.
  if (!digest || !SHA256_DIGEST.test(digest) || (tag && /:([^/:@]+)$/.exec(image)?.[1] !== tag)) return image;
  const repository = machine.image_ref?.repository?.trim();
  if (repository && !/(?:^|\/)propr\/app$/.test(repository)) return image;
  return pinProprAppImage(image, digest);
}

/**
 * Whether a Machine is an update's rollback guard: it runs the ProPR app
 * image too, but is never the instance an update or a rollback switches.
 */
export function isFlyUpdateGuardMachine(config: JsonRecord | undefined): boolean {
  const metadata = isRecord(config?.metadata) ? config.metadata : {};
  return metadata[FLY_ROLE_METADATA_KEY] === FLY_UPDATE_GUARD_ROLE;
}

/** The image recorded before the last self-update, if any. */
export function flyMachinePreviousImage(config: JsonRecord | undefined): string | null {
  const metadata = isRecord(config?.metadata) ? config.metadata : {};
  const value = metadata[FLY_PREVIOUS_IMAGE_METADATA_KEY];
  return typeof value === 'string' && isProprAppImage(value) ? value : null;
}

export interface FlyMachineImageUpdate {
  /** Body for `POST /v1/apps/<app>/machines/<id>`. */
  body: { config: JsonRecord; skip_launch: false; region?: string };
  fromImage: string;
  toImage: string;
}

/**
 * Thrown when an update would record, as the image to roll back to, an image
 * not pinned to the digest the Machine runs: a tag alone can be pushed again,
 * and a rollback to it would start other bits than the ones that ran. Fly
 * reported no digest for the running image (`image_ref.digest`), or one for
 * another image, and its config names none.
 */
export class FlyPreviousImageUnpinnedError extends Error {
  constructor(readonly machineId: string, readonly image: string) {
    super(`The digest of the image Machine ${machineId} runs (${image}) could not be read from Fly, so the image to roll back to cannot be recorded exactly `
      + '(a tag can be pushed again with other contents); nothing was changed. '
      + `Pin the Machine to the image it runs first: read its digest with \`fly image show\`, run \`fly machine update ${machineId} --image ${image}@<digest>\`, then update again.`);
    this.name = 'FlyPreviousImageUnpinnedError';
  }
}

export interface FlyMachineImageUpdateOptions {
  /** Record the image replaced in the metadata (an update); false for a rollback. */
  recordPrevious?: boolean;
}

/** What a rollback's restore-only boot does, carried in {@link FLY_ROLLBACK_RESTORE_ENV}. */
export interface FlyRollbackRestorePlan {
  /** The image the Machine runs (the version that restores the database). */
  fromImage: string;
  /** The image the Machine is switched to once the database is restored. */
  toImage: string;
  requestedAt: string;
  /** The fields the restore-only boot replaced, as they were (absent ones are left out). */
  original: JsonRecord;
  /**
   * The Fly secret holding the token the boot switches the Machine with. Fly
   * exposes app secrets as env vars of that name (a container lists it in its
   * `secrets`), so the boot reads `process.env[tokenSecret]`.
   */
  tokenSecret?: string;
  /**
   * Set when the rollback guard rolled the update back by itself (the new
   * version crashed on boot, or never reported healthy): why, in words that
   * follow "because". Kept on the volume's record for Settings to show.
   */
  automatic?: { reason: string };
}

/** The terminal fallback every message after an update names: the CLI rollback, which needs nothing from the instance. */
export function flyRollbackCliCommand(app?: string | null): string {
  return `propr deploy fly --update --rollback${app ? ` --app ${app}` : ''}`;
}

/**
 * The Fly token the restore-only boot switches the Machine with: always a Fly
 * secret, by name, read from the env var Fly sets from it. Its value is never
 * written into a Machine config (`files` or `env`), where anyone who can read
 * the app's Machines would see it. It is never mounted with
 * `files[].secret_name` either: Fly decodes such a secret as base64, and a raw
 * token is not, so Fly destroys (or fails to update) the Machine.
 */
export type FlyRollbackRestoreToken = { secretName: string };

const RESTORE_TOP_LEVEL_FIELDS = ['init', 'files'] as const;
const RESTORE_CONTAINER_FIELDS = ['cmd', 'entrypoint', 'exec', 'files', 'secrets'] as const;

/** Where the ProPR app runs in a config: the top level (dashboard launch) or one container (`propr deploy fly`). */
function proprAppSlot(config: JsonRecord): { record: JsonRecord; fields: readonly string[] } | null {
  if (typeof config.image === 'string' && isProprAppImage(config.image)) return { record: config, fields: RESTORE_TOP_LEVEL_FIELDS };
  const containers = Array.isArray(config.containers) ? config.containers.filter(isRecord) : [];
  const apps = containers.filter(container => typeof container.image === 'string' && isProprAppImage(container.image));
  if (apps.length > 1) throw new Error(`The Machine runs ${apps.length} ProPR app containers; a rollback restores the database from one, so roll it back with propr deploy fly instead`);
  return apps[0] ? { record: apps[0], fields: RESTORE_CONTAINER_FIELDS } : null;
}

/**
 * A Fly dashboard launch: ProPR and Redis in one container started by
 * scripts/fly-launch-entrypoint.sh, which (in an image that ships the
 * restore-only boot) starts that boot in place of ProPR when the plan is set.
 */
function isFlyDashboardLaunchConfig(config: JsonRecord): boolean {
  return typeof config.image === 'string' && isProprAppImage(config.image) && isRecord(config.env) && config.env.PROPR_FLY_LAUNCH === '1';
}

/** The restore-only boot a Machine config is set up for, or null. */
export function flyRollbackRestorePlan(config: JsonRecord | undefined): FlyRollbackRestorePlan | null {
  if (!config) return null;
  let slot: ReturnType<typeof proprAppSlot>;
  try {
    slot = proprAppSlot(config);
  } catch {
    return null;
  }
  const raw = slot && isRecord(slot.record.env) ? slot.record.env[FLY_ROLLBACK_RESTORE_ENV] : undefined;
  if (typeof raw !== 'string') return null;
  try {
    const plan = JSON.parse(raw) as FlyRollbackRestorePlan;
    return plan && typeof plan.fromImage === 'string' && typeof plan.toImage === 'string' && isRecord(plan.original) ? plan : null;
  } catch {
    return null;
  }
}

/**
 * Where a rollback from `fromImage` to `toImage` stands, from the Machine
 * alone (the Machines API), so it can be told without anything from the
 * image rolled back to, which may predate every update endpoint and the
 * version in /health (#4118): `restoring` (the restore-only boot is set up),
 * `switched` (the Machine runs `toImage` with its own command), `aborted`
 * (the restore-only boot refused the database and put the Machine back on
 * `fromImage`), or `changed` (something else replaced it).
 */
export type FlyRollbackProgress = 'restoring' | 'switched' | 'aborted' | 'changed';

export function flyRollbackProgress(machine: FlyMachineSnapshot, rollback: { fromImage: string; toImage: string }): FlyRollbackProgress {
  const plan = flyRollbackRestorePlan(machine.config);
  if (plan) return plan.toImage === rollback.toImage ? 'restoring' : 'changed';
  const image = flyMachineAppImage(machine.config);
  if (image === rollback.toImage) return 'switched';
  if (image === rollback.fromImage) return 'aborted';
  return 'changed';
}

/** Puts back what a restore-only boot replaced in `config` (in place); nothing when it is not set up for one. */
function revertRollbackRestoreBoot(config: JsonRecord): void {
  const plan = flyRollbackRestorePlan(config);
  const slot = plan ? proprAppSlot(config) : null;
  if (!plan || !slot) return;
  // A plan without tokenSecret never touched the container's secrets.
  const fields = plan.tokenSecret ? slot.fields : slot.fields.filter(field => field !== 'secrets');
  for (const field of fields) delete slot.record[field];
  for (const [field, value] of Object.entries(plan.original)) if (fields.includes(field)) slot.record[field] = structuredClone(value);
  const env = { ...(slot.record.env as JsonRecord) };
  delete env[FLY_ROLLBACK_RESTORE_ENV];
  slot.record.env = env;
}

/**
 * The first restart of a rollback: the Machine keeps its image and every
 * other setting, but its ProPR app runs the restore-only boot instead of its
 * command (a dashboard launch keeps its command, whose script starts Redis
 * and then the boot), with the plan in its env and the Fly token from a
 * Fly secret, as the env var Fly sets from it (by name: the value never
 * appears in the config). The boot
 * restores the database, then switches the Machine to `toImage` with its
 * original command ({@link buildFlyMachineImageUpdate} puts it back), or, if
 * the database cannot be made to fit `toImage`, back to how it was.
 */
export function buildFlyRollbackRestoreBoot(
  machine: FlyMachineSnapshot,
  options: { toImage: string; token: FlyRollbackRestoreToken; requestedAt: string; automatic?: { reason: string } },
): FlyMachineImageUpdate {
  const config = isRecord(machine.config) ? structuredClone(machine.config) : null;
  if (!config) throw new Error(`Machine ${machine.id} has no config to update`);
  // A restore-only boot already set up (a retry) is replaced, not nested.
  revertRollbackRestoreBoot(config);
  const fromImage = flyMachineAppImage(config);
  const slot = proprAppSlot(config);
  if (!fromImage || !slot) throw new Error(`Machine ${machine.id} does not run the ProPR app image (${PROPR_APP_IMAGE_REPOSITORY})`);
  if (!options.token?.secretName) throw new Error('The restore-only boot reads its Fly token from a Fly secret; none was named');
  const tokenSecret = options.token.secretName;
  const original: JsonRecord = {};
  for (const field of slot.fields) if (field in slot.record) original[field] = structuredClone(slot.record[field]);
  const plan: FlyRollbackRestorePlan = {
    fromImage, toImage: options.toImage, requestedAt: options.requestedAt, original, tokenSecret,
    ...(options.automatic ? { automatic: options.automatic } : {}),
  };
  const entry = ['node', FLY_ROLLBACK_RESTORE_ENTRY];
  if (isFlyDashboardLaunchConfig(config)) {
    // scripts/fly-launch-entrypoint.sh runs the restore-only boot instead of ProPR when the plan is set, with Redis up.
  } else if (slot.record === config) {
    const init: JsonRecord = isRecord(config.init) ? { ...config.init } : {};
    delete init.cmd;
    delete init.entrypoint;
    config.init = { ...init, exec: entry };
  } else {
    delete slot.record.cmd;
    delete slot.record.entrypoint;
    slot.record.exec = entry;
  }
  if (slot.record !== config) {
    // A container sees only the app secrets its `secrets` lists; a top-level
    // config (a dashboard launch) sees every app secret as an env var.
    const secrets = Array.isArray(slot.record.secrets) ? slot.record.secrets.filter(entry => !isRecord(entry) || entry.env_var !== tokenSecret) : [];
    slot.record.secrets = [...secrets, { env_var: tokenSecret, name: tokenSecret }];
  }
  slot.record.env = { ...(isRecord(slot.record.env) ? slot.record.env : {}), [FLY_ROLLBACK_RESTORE_ENV]: JSON.stringify(plan) };
  return {
    body: { config, skip_launch: false, ...(machine.region ? { region: machine.region } : {}) },
    fromImage,
    toImage: options.toImage,
  };
}

/**
 * The config to put back when a restore-only boot cannot restore the
 * database: the Machine as it was before the rollback (same image, its own command).
 */
export function buildFlyRollbackRestoreAbort(machine: FlyMachineSnapshot): FlyMachineImageUpdate['body'] {
  const config = isRecord(machine.config) ? structuredClone(machine.config) : null;
  if (!config) throw new Error(`Machine ${machine.id} has no config to update`);
  revertRollbackRestoreBoot(config);
  return { config, skip_launch: false, ...(machine.region ? { region: machine.region } : {}) };
}

/**
 * Whether the image a Machine runs ships the restore-only boot, from the image
 * labels the Machines API reports: null when it reports none (unknown).
 */
export function flyMachineShipsRollbackRestore(machine: FlyMachineSnapshot): boolean | null {
  const labels = machine.image_ref?.labels;
  if (!isRecord(labels)) return null;
  return labels[PROPR_ROLLBACK_RESTORE_LABEL] === '1';
}

/**
 * The Machines API update that switches every ProPR app image in the
 * Machine's config to `toImage` and keeps the rest of the config as it is
 * (Redis, the tunnel sidecar, mounts, services). The image it replaces goes in
 * the metadata so a rollback (or the CLI) can find it, pinned to the digest
 * the Machine runs ({@link flyMachineRunningImage}); `fromImage` is that
 * pinned image; without that digest an update is refused
 * ({@link FlyPreviousImageUnpinnedError}). A restore-only boot the config was
 * set up for is undone.
 */
export function buildFlyMachineImageUpdate(machine: FlyMachineSnapshot, toImage: string, options: FlyMachineImageUpdateOptions = {}): FlyMachineImageUpdate {
  const config = isRecord(machine.config) ? structuredClone(machine.config) : null;
  if (!config) throw new Error(`Machine ${machine.id} has no config to update`);
  const fromImage = flyMachineAppImage(config) ? flyMachineRunningImage(machine) : null;
  if (!fromImage) throw new Error(`Machine ${machine.id} does not run the ProPR app image (${PROPR_APP_IMAGE_REPOSITORY}); update it with propr deploy fly instead`);
  // The image recorded for a rollback must be the bits that run now, never a tag that may move.
  if (options.recordPrevious !== false && !proprImageDigest(fromImage)) throw new FlyPreviousImageUnpinnedError(machine.id, fromImage);
  // A rollback's restore-only boot never outlives a switch: the app's own command comes back.
  revertRollbackRestoreBoot(config);
  if (typeof config.image === 'string' && isProprAppImage(config.image)) config.image = toImage;
  if (Array.isArray(config.containers)) {
    config.containers = config.containers.map(container => {
      if (!isRecord(container) || typeof container.image !== 'string' || !isProprAppImage(container.image)) return container;
      return { ...container, image: toImage };
    });
  }
  const metadata = isRecord(config.metadata) ? { ...config.metadata } : {};
  if (options.recordPrevious !== false) metadata[FLY_PREVIOUS_IMAGE_METADATA_KEY] = fromImage;
  config.metadata = metadata;
  return {
    body: { config, skip_launch: false, ...(machine.region ? { region: machine.region } : {}) },
    fromImage,
    toImage,
  };
}

/**
 * The switch that ends a rollback: the Machine to `toImage`, with the app's
 * own command. The previous-image record is cleared when it names `toImage`,
 * so a second rollback cannot bounce between two images. The database must
 * already fit `toImage` (the restore-only boot sees to it).
 */
export function buildFlyMachineRollbackSwitch(machine: FlyMachineSnapshot, toImage: string): FlyMachineImageUpdate {
  const update = buildFlyMachineImageUpdate(machine, toImage, { recordPrevious: false });
  const metadata = { ...(update.body.config.metadata as JsonRecord) };
  if (metadata[FLY_PREVIOUS_IMAGE_METADATA_KEY] === toImage) delete metadata[FLY_PREVIOUS_IMAGE_METADATA_KEY];
  update.body.config.metadata = metadata;
  return update;
}

/**
 * The HTTP status of a failed Machines API call, or null when Fly never
 * answered (a timeout, a lost connection). Both existing clients carry it:
 * `MachinesHttpError` (`@propr/core/fly-machines`) and `FlyApiError` (the
 * CLI's `FlyMachinesApi`).
 */
export function flyApiErrorStatus(error: unknown): number | null {
  const status = error instanceof Error ? (error as Error & { status?: unknown }).status : undefined;
  return typeof status === 'number' && Number.isInteger(status) ? status : null;
}

/** Whether Fly refused a Machines API call because the token does not cover the app (HTTP 401/403). */
export function isFlyTokenDenied(error: unknown): boolean {
  const status = flyApiErrorStatus(error);
  return status === 401 || status === 403;
}

/**
 * Whether a failed Machines API call is a definitive refusal: Fly answered
 * with an error status, so the change was not made. A timeout, a lost
 * connection, an unreadable answer or a gateway error (502, 504: the request
 * may have reached the Machines API, which may still apply it) says nothing
 * about the change: it may have been made.
 */
export function isDefinitiveFlyRefusal(error: unknown): boolean {
  const status = flyApiErrorStatus(error);
  return status !== null && status >= 400 && status !== 502 && status !== 504;
}

/** What a Machine switch whose request failed did; see {@link reconcileFailedFlySwitch}. */
export type FlySwitchOutcome = 'switched' | 'refused' | 'unknown';

/**
 * What a Machine switch whose request failed did, read from the Machine:
 * `switched` when it shows the change (`applied`: it runs that image, or
 * passes that check; Fly accepted the switch and the answer was lost),
 * `refused` when it does not and Fly refused the request, `unknown` when it does not (or cannot be read) and Fly never
 * answered. An unknown switch may still be applied, so whatever protects or
 * recovers it (the rollback guard, the pending record) is
 * kept rather than released.
 */
export async function reconcileFailedFlySwitch(
  error: unknown,
  readMachine: () => Promise<FlyMachineSnapshot | null | undefined>,
  applied: string | ((machine: FlyMachineSnapshot) => boolean),
): Promise<{ outcome: FlySwitchOutcome; machine: FlyMachineSnapshot | null }> {
  const machine = (await readMachine().catch(() => null)) ?? null;
  const shows = typeof applied === 'string' ? (candidate: FlyMachineSnapshot) => flyMachineAppImage(candidate.config) === applied : applied;
  if (machine && shows(machine)) return { outcome: 'switched', machine };
  return { outcome: isDefinitiveFlyRefusal(error) ? 'refused' : 'unknown', machine };
}

/**
 * The Machines API calls a self-update needs, scoped to one Machine.
 * Implemented over the existing clients (`MachinesClient` in the API and the
 * rollback guard, `FlyMachinesApi` in the CLI), and by test stubs.
 */
export interface FlyMachineUpdateClient {
  getMachine(): Promise<FlyMachineSnapshot>;
  updateMachine(body: FlyMachineImageUpdate['body']): Promise<FlyMachineSnapshot>;
  /** Starts a stopped Machine (`POST …/machines/<id>/start`). */
  startMachine?(): Promise<void>;
}

/**
 * Whether a Machine is down and stays down: Fly restarts a crashed process
 * only `restart.max_retries` times, and an update of a Machine it stopped
 * applies the config without starting it (G6).
 */
export function isFlyMachineStopped(machine: FlyMachineSnapshot | null | undefined): boolean {
  return machine?.state === 'stopped' || machine?.state === 'suspended';
}

/** How often {@link startFlyMachineIfStopped} tries, and how long it waits between tries. */
export const FLY_MACHINE_START_ATTEMPTS = 3;
export const FLY_MACHINE_START_RETRY_MS = 5_000;

/**
 * Starts the Machine when it is stopped: a rollback's update of a Machine Fly
 * stopped (its restarts used up) is applied, but nothing runs it, so the
 * restore-only boot never does (G6). Read again before each try, so a
 * Machine Fly starts by itself is left alone; a start Fly refuses (the
 * Machine started meanwhile) is checked by the next read. `started` when it
 * was started, `running` when it was not stopped, `failed` after
 * {@link FLY_MACHINE_START_ATTEMPTS} tries (the last error with it).
 */
export async function startFlyMachineIfStopped(input: {
  getMachine: () => Promise<FlyMachineSnapshot | null | undefined>;
  startMachine: () => Promise<void>;
  attempts?: number;
  retryMs?: number;
  sleep?: (ms: number) => Promise<void>;
  /** A Machine already read: the first try uses it. */
  machine?: FlyMachineSnapshot | null;
}): Promise<{ outcome: 'started' | 'running' | 'failed'; error?: string }> {
  const attempts = Math.max(1, input.attempts ?? FLY_MACHINE_START_ATTEMPTS);
  const sleep = input.sleep ?? ((ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)));
  let error: string | undefined;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    let machine: FlyMachineSnapshot | null | undefined;
    if (attempt === 1 && input.machine !== undefined) machine = input.machine;
    else {
      try {
        machine = await input.getMachine();
      } catch (readError) {
        error = readError instanceof Error ? readError.message : String(readError);
        machine = undefined;
      }
    }
    if (machine && !isFlyMachineStopped(machine)) return { outcome: 'running' };
    if (machine) {
      try {
        await input.startMachine();
        return { outcome: 'started' };
      } catch (startError) {
        error = startError instanceof Error ? startError.message : String(startError);
      }
    }
    if (attempt < attempts) await sleep(input.retryMs ?? FLY_MACHINE_START_RETRY_MS);
  }
  return { outcome: 'failed', ...(error ? { error } : {}) };
}
