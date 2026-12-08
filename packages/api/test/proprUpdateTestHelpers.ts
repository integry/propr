import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after } from 'node:test';
import {
  FLY_ROLLBACK_RESTORE_ENTRY,
  FlyUpdateApiError,
  buildFlyMachineRollbackSwitch,
  classifyUpdateRunningWork,
  flyMachineAppImage,
  flyRollbackRestorePlan,
  proprImageDigest,
  type FlyMachineImageUpdate,
  type FlyMachineSnapshot,
  type FlyMachineUpdateClient,
  type ProprRelease,
} from '@propr/shared';
import { createReleaseChecker } from '../services/proprUpdate/releaseChecker.js';
import { createUpdateStore, type UpdateStore } from '../services/proprUpdate/updateStore.js';
import {
  FlyUpdateError, type FlySelfUpdate, type FlySelfUpdateDeps, type RunningWorkCheck, type StartedFlyUpdate,
} from '../services/proprUpdate/flySelfUpdate.js';
import type { RestartGate } from '../services/proprUpdate/restartGate.js';

export const tempDirs: string[] = [];
after(() => { for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true }); });

export function tempStore(env: NodeJS.ProcessEnv): UpdateStore {
  const dir = mkdtempSync(join(tmpdir(), 'propr-update-'));
  tempDirs.push(dir);
  return createUpdateStore(env, join(dir, 'propr-update'));
}

/** The digest the registry stub resolves every release tag to: an update deploys `tag@digest`. */
export const TARGET_DIGEST = `sha256:${'0a'.repeat(32)}`;
/** The image an update to `version` deploys (pinned to {@link TARGET_DIGEST}). */
export const pinnedImage = (version: string): string => `docker.io/propr/app:${version}@${TARGET_DIGEST}`;

/** The digest the Machines API reports for the image a Machine runs (`image_ref.digest`), as Fly does. */
export const RUNNING_DIGEST = `sha256:${'0b'.repeat(32)}`;
/** The image a Machine running `version` is recorded as by an update: pinned to {@link RUNNING_DIGEST}. */
export const runningImage = (version: string): string => `docker.io/propr/app:${version}@${RUNNING_DIGEST}`;

/**
 * The Machine as the Machines API reads it: with the `image_ref` Fly reports
 * for the image its config names (tag and {@link RUNNING_DIGEST}), unless the
 * fixture sets its own (`image_ref: null`: Fly reported no digest).
 */
export function asRead(machine: FlyMachineSnapshot): FlyMachineSnapshot {
  const read = structuredClone(machine);
  if ('image_ref' in read) return read;
  const image = flyMachineAppImage(read.config);
  const tag = image ? /:([^/:@]+)(?:@sha256:[a-f0-9]+)?$/.exec(image)?.[1] : undefined;
  return tag ? { ...read, image_ref: { registry: 'docker.io', repository: 'propr/app', tag, digest: proprImageDigest(image) ?? RUNNING_DIGEST } } : read;
}

export const release = (version: string): ProprRelease => ({ version, releaseNotesUrl: `https://github.com/integry/propr/releases/tag/v${version}`, publishedAt: null });

export const FLY_ENV = {
  FLY_APP_NAME: 'my-propr',
  FLY_MACHINE_ID: 'm-123',
  FLY_IMAGE_REF: 'docker.io/propr/app:0.9.4',
  SESSION_SECRET: 'session-secret',
};

export interface Harness {
  deps: FlySelfUpdateDeps & { gate: RestartGate };
  store: UpdateStore;
  updates: FlyMachineImageUpdate['body'][];
  tokensTried: string[];
  machine: FlyMachineSnapshot;
  /** What happened, in order: `hold`, `release`, `guard`, `guard-destroyed`, `switch`, `secret-set:<name>`. */
  events: string[];
  /** The app secrets set through the Machines API. */
  secrets: Map<string, string>;
}

export function harness(options: {
  env?: NodeJS.ProcessEnv;
  idleStatus?: unknown;
  latest?: string | null;
  acceptedTokens?: string[];
  imageExists?: boolean | Error;
  machine?: FlyMachineSnapshot;
} = {}): Harness {
  const env = { ...FLY_ENV, PROPR_FLY_UPDATE_TOKEN: 'good-token', ...options.env };
  const store = tempStore(env);
  const updates: FlyMachineImageUpdate['body'][] = [];
  const tokensTried: string[] = [];
  const accepted = new Set(options.acceptedTokens ?? ['good-token']);
  const machine = options.machine ?? {
    id: 'm-123', region: 'iad',
    config: { image: 'docker.io/propr/app:0.9.4', metadata: { fly_process_group: 'app' } },
  };
  const idleStatus = options.idleStatus === undefined
    ? { enabled: false, afterMs: 900000, source: 'default', idle: true, idleSince: null, shutdownAt: null, blockers: [], nextDueAt: null, checkedAt: new Date().toISOString(), lastShutdown: null, lastWake: null }
    : options.idleStatus;
  const latest = options.latest === undefined ? '0.10.0' : options.latest;
  const events: string[] = [];
  /** The app secrets set through the Machines API. */
  const secrets = new Map<string, string>();
  // The work the gate reads after its hold: the blockers of `idleStatus`, or unknown without one.
  const work = (): RunningWorkCheck => {
    if (!idleStatus) return { blockers: null, unreadable: [] };
    const classified = classifyUpdateRunningWork((idleStatus as { blockers: [] }).blockers);
    return { blockers: classified.running, unreadable: classified.unreadable };
  };
  const deps: Harness['deps'] = {
    env,
    currentVersion: '0.9.4',
    store,
    releases: createReleaseChecker({ env: {}, currentVersion: '0.9.4', fetchLatest: async () => (latest ? release(latest) : null) }),
    gate: {
      hold: async () => {
        events.push('hold');
        return { id: 'hold-1', work: work(), held: true, expiresAt: Date.now() + 5 * 60_000, remainingMs: () => 5 * 60_000, release: async () => { events.push('release'); } };
      },
      release: async () => { events.push('release'); },
      releaseLeftoverHold: async () => ({ resumed: [], pending: [] }),
    } as FlySelfUpdateDeps['gate'] & RestartGate,
    launchGuard: async input => {
      events.push('guard');
      return {
        handle: { machineId: 'guard-1', url: `https://${input.context.app}.fly.dev`, key: 'one-time-key', expiresAt: new Date(Date.now() + 60_000).toISOString() },
        destroy: async () => { events.push('guard-destroyed'); },
      };
    },
    createClient: (_context, token): FlyMachineUpdateClient => {
      const deny = () => { throw new FlyUpdateApiError(403, `the Fly token does not cover app ${FLY_ENV.FLY_APP_NAME} (HTTP 403)`); };
      return {
        getMachine: async () => { tokensTried.push(token); if (!accepted.has(token)) deny(); return asRead(machine); },
        updateMachine: async body => { if (!accepted.has(token)) deny(); events.push('switch'); updates.push(body); return { id: machine.id, config: body.config }; },
      };
    },
    imageDigest: async () => {
      if (options.imageExists instanceof Error) throw options.imageExists;
      return options.imageExists === false ? null : TARGET_DIGEST;
    },
    rollbackDatabase: async () => ({ kind: 'compatible' }),
    tokenSecrets: {
      set: async ({ token, name, value }) => {
        if (!accepted.has(token)) throw new FlyUpdateApiError(403, 'denied');
        events.push(`secret-set:${name}`);
        secrets.set(name, value);
      },
      remove: async ({ name }) => { events.push(`secret-removed:${name}`); secrets.delete(name); },
    },
  };
  return { deps, store, updates, tokensTried, machine, events, secrets };
}

export async function rejectsWith(promise: Promise<unknown>, code: string): Promise<FlyUpdateError> {
  let caught: unknown;
  await promise.catch(error => { caught = error; });
  assert.ok(caught instanceof FlyUpdateError, `expected FlyUpdateError ${code}, got ${String(caught)}`);
  assert.equal(caught.code, code);
  return caught;
}

/** An update from Settings: prepare (the checks and the guard), then start (the switch). */
export async function prepareAndStart(update: FlySelfUpdate, input: { version?: string; confirmRunningWork?: boolean } = {}): Promise<StartedFlyUpdate> {
  const prepared = await update.prepare({ version: input.version });
  return update.start({ operationId: prepared.operationId, confirmRunningWork: input.confirmRunningWork });
}

/**
 * A rollback's first restart sets up the restore-only boot on the image the
 * Machine runs; that boot then makes the switch this returns. Asserts the
 * restore-only boot is what `body` asks for (the image unchanged, the boot's
 * entry in place of the app's command).
 */
export function afterRestoreBoot(body: FlyMachineImageUpdate['body'], machineId = 'm-123'): FlyMachineImageUpdate['body'] {
  const plan = flyRollbackRestorePlan(body.config);
  assert.ok(plan, 'the rollback sets up the restore-only boot');
  assert.equal(body.config.image, plan.fromImage, 'the restore-only boot runs on the image the Machine runs');
  assert.deepEqual((body.config.init as { exec?: string[] } | undefined)?.exec, ['node', FLY_ROLLBACK_RESTORE_ENTRY]);
  return buildFlyMachineRollbackSwitch({ id: machineId, config: body.config }, plan.toImage).body;
}
