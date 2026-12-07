import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after } from 'node:test';
import {
  FlyUpdateApiError,
  IDLE_STATUS_REDIS_KEY,
  type FlyMachineImageUpdate,
  type FlyMachineSnapshot,
  type FlyMachineUpdateClient,
  type ProprRelease,
} from '@propr/shared';
import { createReleaseChecker } from '../services/proprUpdate/releaseChecker.js';
import { createUpdateStore, type UpdateStore } from '../services/proprUpdate/updateStore.js';
import { FlyUpdateError, type FlySelfUpdateDeps } from '../services/proprUpdate/flySelfUpdate.js';

export const tempDirs: string[] = [];
after(() => { for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true }); });

export function tempStore(env: NodeJS.ProcessEnv): UpdateStore {
  const dir = mkdtempSync(join(tmpdir(), 'propr-update-'));
  tempDirs.push(dir);
  return createUpdateStore(env, join(dir, 'propr-update'));
}

export const release = (version: string): ProprRelease => ({ version, releaseNotesUrl: `https://github.com/integry/propr/releases/tag/v${version}`, publishedAt: null });

export const FLY_ENV = {
  FLY_APP_NAME: 'my-propr',
  FLY_MACHINE_ID: 'm-123',
  FLY_IMAGE_REF: 'docker.io/propr/app:0.9.4',
  SESSION_SECRET: 'session-secret',
};

export interface Harness {
  deps: FlySelfUpdateDeps;
  store: UpdateStore;
  updates: FlyMachineImageUpdate['body'][];
  tokensTried: string[];
  machine: FlyMachineSnapshot;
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
  const deps: FlySelfUpdateDeps = {
    env,
    currentVersion: '0.9.4',
    store,
    releases: createReleaseChecker({ env: {}, currentVersion: '0.9.4', fetchLatest: async () => (latest ? release(latest) : null) }),
    redis: { get: async key => (key === IDLE_STATUS_REDIS_KEY && idleStatus ? JSON.stringify(idleStatus) : null) },
    createClient: (_context, token): FlyMachineUpdateClient => {
      const deny = () => { throw new FlyUpdateApiError(403, `the Fly token does not cover app ${FLY_ENV.FLY_APP_NAME} (HTTP 403)`); };
      return {
        getMachine: async () => { tokensTried.push(token); if (!accepted.has(token)) deny(); return structuredClone(machine); },
        updateMachine: async body => { if (!accepted.has(token)) deny(); updates.push(body); return { id: machine.id, config: body.config }; },
      };
    },
    imageExists: async () => {
      if (options.imageExists instanceof Error) throw options.imageExists;
      return options.imageExists ?? true;
    },
  };
  return { deps, store, updates, tokensTried, machine };
}

export async function rejectsWith(promise: Promise<unknown>, code: string): Promise<FlyUpdateError> {
  let caught: unknown;
  await promise.catch(error => { caught = error; });
  assert.ok(caught instanceof FlyUpdateError, `expected FlyUpdateError ${code}, got ${String(caught)}`);
  assert.equal(caught.code, code);
  return caught;
}
