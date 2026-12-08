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
/** The sentence the update page and the CLI show about the repository's fly.toml pin. */
export const FLY_UPDATE_PIN_NOTE = 'To keep this version on future dashboard deploys, redeploy from an up-to-date integry/propr `main`.';
/**
 * Set by a rollback in the ProPR container's env: the version rolled back
 * from. When that version migrated the database past the image rolled back
 * to, the image restores, as it boots and before its migration gate, the
 * copy of the database that version took before migrating (see
 * `packages/core/src/db/databaseSnapshot.ts`). An update never carries it.
 */
export const PROPR_RESTORE_DATABASE_ENV = 'PROPR_UPDATE_RESTORE_DATABASE';

/**
 * Idle-detector signals that mean work an update's restart would interrupt
 * (the same signals idle shutdown drains on, less browser sessions and HTTP
 * requests: the administrator updating is one).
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

export function proprAppImage(version: string): string {
  const normalized = normalizeStableVersion(version);
  if (!normalized) throw new Error(`${version} is not a stable ProPR release`);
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

/** The stable version tag of a ProPR app image reference, or null (no tag, `latest`, a digest only, another image). */
export function proprImageVersion(image: string | null | undefined): string | null {
  if (!image || !isProprAppImage(image)) return null;
  const tag = /:([^/:@]+)(?:@sha256:[a-f0-9]+)?$/i.exec(image.trim())?.[1];
  return normalizeStableVersion(tag);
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

/**
 * Whether `docker.io/propr/app:<version>` exists: an anonymous pull token,
 * then a manifest HEAD. Resolves false on 404, throws when the registry cannot
 * be asked (so an outage is not mistaken for a missing release).
 */
export async function proprAppImageExists(version: string, options: { fetchImpl?: typeof fetch; timeoutMs?: number } = {}): Promise<boolean> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const tag = normalizeStableVersion(version);
  if (!tag) throw new Error(`${version} is not a stable ProPR release`);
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
  if (manifest.status === 404) return false;
  if (!manifest.ok) throw new Error(`Docker Hub manifest check returned HTTP ${manifest.status}`);
  return true;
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
  image_ref?: { registry?: string; repository?: string; tag?: string; digest?: string } | null;
  config?: JsonRecord;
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

/** `env` with the database restore request set to `restoreFrom`, or removed when null. */
function withRestoreRequest(env: unknown, restoreFrom: string | null): JsonRecord | undefined {
  const next: JsonRecord = isRecord(env) ? { ...env } : {};
  if (restoreFrom) next[PROPR_RESTORE_DATABASE_ENV] = restoreFrom;
  else delete next[PROPR_RESTORE_DATABASE_ENV];
  return isRecord(env) || restoreFrom ? next : undefined;
}

export interface FlyMachineImageUpdateOptions {
  /** Record the image replaced in the metadata (an update); false for a rollback. */
  recordPrevious?: boolean;
  /**
   * A rollback from this version: the image rolled back to restores the
   * database copy that version took before migrating, when it cannot start
   * on the database as it is. Null or omitted: no restore (an update, or a
   * rollback that needs none), and any earlier request is removed.
   */
  restoreDatabaseFrom?: string | null;
}

/**
 * The Machines API update that switches every ProPR app image in the
 * Machine's config to `toImage` and keeps the rest of the config as it is
 * (Redis, the tunnel sidecar, mounts, services). The image it replaces goes in
 * the metadata so a rollback (or the CLI) can find it.
 */
export function buildFlyMachineImageUpdate(machine: FlyMachineSnapshot, toImage: string, options: FlyMachineImageUpdateOptions = {}): FlyMachineImageUpdate {
  const config = isRecord(machine.config) ? structuredClone(machine.config) : null;
  if (!config) throw new Error(`Machine ${machine.id} has no config to update`);
  const fromImage = flyMachineAppImage(config);
  if (!fromImage) throw new Error(`Machine ${machine.id} does not run the ProPR app image (${PROPR_APP_IMAGE_REPOSITORY}); update it with propr deploy fly instead`);
  const restoreFrom = options.restoreDatabaseFrom?.trim() || null;
  if (typeof config.image === 'string' && isProprAppImage(config.image)) {
    config.image = toImage;
    const env = withRestoreRequest(config.env, restoreFrom);
    if (env) config.env = env;
  }
  if (Array.isArray(config.containers)) {
    config.containers = config.containers.map(container => {
      if (!isRecord(container) || typeof container.image !== 'string' || !isProprAppImage(container.image)) return container;
      const env = withRestoreRequest(container.env, restoreFrom);
      return { ...container, image: toImage, ...(env ? { env } : {}) };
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
 * Roll a Machine back to the image recorded before its last self-update. The
 * record is cleared so a second rollback cannot bounce between two images.
 * `restoreDatabaseFrom` (the version rolled back from) lets the previous
 * image restore the database copy taken before that version migrated it.
 */
export function buildFlyMachineRollback(machine: FlyMachineSnapshot, options: { restoreDatabaseFrom?: string | null } = {}): FlyMachineImageUpdate {
  const previous = flyMachinePreviousImage(machine.config);
  if (!previous) throw new Error(`Machine ${machine.id} has no recorded previous image to roll back to`);
  const update = buildFlyMachineImageUpdate(machine, previous, { recordPrevious: false, restoreDatabaseFrom: options.restoreDatabaseFrom });
  const metadata = { ...(update.body.config.metadata as JsonRecord) };
  delete metadata[FLY_PREVIOUS_IMAGE_METADATA_KEY];
  update.body.config.metadata = metadata;
  return update;
}

/** Macaroon tokens (`fly tokens create deploy`) carry their own `FlyV1 ` scheme; anything else is a Bearer token. */
export function flyTokenAuthorization(token: string): string {
  const trimmed = token.trim();
  if (!trimmed) throw new Error('Fly token is empty');
  return /^FlyV1\s/.test(trimmed) ? trimmed : `Bearer ${trimmed}`;
}

export class FlyUpdateApiError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
    this.name = 'FlyUpdateApiError';
  }
}

/**
 * How much of the instance's restart hold must be left when the Machine is
 * switched: the Machines API call may take its whole 30 s timeout, and new
 * work must stay held back until Fly stops the instance after accepting it.
 */
export const RESTART_HOLD_SWITCH_MARGIN_MS = 60_000;

/**
 * Whether a failed Machines API call is a definitive refusal: Fly answered
 * with an error status, so the change was not made. A timeout, a lost
 * connection, an unreadable answer or a gateway error (502, 504: the request
 * may have reached the Machines API, which may still apply it) says nothing
 * about the change: it may have been made.
 */
export function isDefinitiveFlyRefusal(error: unknown): boolean {
  return error instanceof FlyUpdateApiError && error.status >= 400 && error.status !== 502 && error.status !== 504;
}

/** What a Machine switch whose request failed did; see {@link reconcileFailedFlySwitch}. */
export type FlySwitchOutcome = 'switched' | 'refused' | 'unknown';

/**
 * What a Machine switch to `toImage` whose request failed did, read from the
 * Machine: `switched` when it now runs `toImage` (Fly accepted the switch and
 * the answer was lost), `refused` when it does not and Fly refused the
 * request, `unknown` when it does not (or cannot be read) and Fly never
 * answered. An unknown switch may still be applied, so whatever protects or
 * recovers it (the restart hold, the rollback guard, the pending record) is
 * kept rather than released.
 */
export async function reconcileFailedFlySwitch(
  error: unknown,
  readMachine: () => Promise<FlyMachineSnapshot | null | undefined>,
  toImage: string,
): Promise<{ outcome: FlySwitchOutcome; machine: FlyMachineSnapshot | null }> {
  const machine = (await readMachine().catch(() => null)) ?? null;
  if (machine && flyMachineAppImage(machine.config) === toImage) return { outcome: 'switched', machine };
  return { outcome: isDefinitiveFlyRefusal(error) ? 'refused' : 'unknown', machine };
}

/** The two Machines API calls a self-update needs, scoped to one Machine. */
export interface FlyMachineUpdateClient {
  getMachine(): Promise<FlyMachineSnapshot>;
  updateMachine(body: FlyMachineImageUpdate['body']): Promise<FlyMachineSnapshot>;
}

/**
 * Machines API client for one Machine. `baseUrl` is
 * `http://_api.internal:4280` from inside the Machine, or
 * `https://api.machines.dev` from the CLI. A 401/403 throws
 * {@link FlyUpdateApiError} with the status so callers can say the token is
 * missing or does not cover the app.
 */
export function createFlyMachineUpdateClient(options: {
  app: string;
  machineId: string;
  token: string;
  baseUrl: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}): FlyMachineUpdateClient {
  const fetchImpl = options.fetchImpl ?? fetch;
  const authorization = flyTokenAuthorization(options.token);
  let baseUrl = options.baseUrl;
  while (baseUrl.endsWith('/')) baseUrl = baseUrl.slice(0, -1);
  const url = `${baseUrl}/v1/apps/${encodeURIComponent(options.app)}/machines/${encodeURIComponent(options.machineId)}`;
  const call = async (method: 'GET' | 'POST', body?: unknown): Promise<FlyMachineSnapshot> => {
    const response = await fetchImpl(url, {
      method,
      headers: {
        Authorization: authorization,
        Accept: 'application/json',
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(options.timeoutMs ?? 30_000),
    });
    const text = await response.text().catch(() => '');
    if (!response.ok) {
      // The token is never part of the message.
      const detail = text.trim().slice(0, 200);
      const what = response.status === 401 || response.status === 403
        ? `the Fly token does not cover app ${options.app} (HTTP ${response.status}); create one with \`fly tokens create deploy -a ${options.app}\``
        : `Fly Machines API ${method} machine ${options.machineId} failed with HTTP ${response.status}${detail ? `: ${detail}` : ''}`;
      throw new FlyUpdateApiError(response.status, what);
    }
    try {
      const parsed = JSON.parse(text) as FlyMachineSnapshot;
      if (!parsed || typeof parsed.id !== 'string') throw new Error('no id');
      return parsed;
    } catch {
      throw new FlyUpdateApiError(response.status, `Fly Machines API ${method} machine ${options.machineId} did not return a Machine`);
    }
  };
  return {
    getMachine: () => call('GET'),
    updateMachine: body => call('POST', body),
  };
}
