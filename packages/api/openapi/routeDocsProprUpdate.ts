import { z } from 'zod';
import { component, querySet } from './schemas.js';
import type { RouteDoc } from './types.js';

const isoDateTime = z.string().meta({ format: 'date-time' });

const ProprRelease = z.object({
  version: z.string().describe('Stable `X.Y.Z` release version.'),
  releaseNotesUrl: z.string(),
  publishedAt: isoDateTime.nullable(),
});

export const FlyUpdateRecord = component('FlyUpdateRecord', z.object({
  phase: z.enum(['restarting', 'completed', 'failed', 'rolling_back', 'rolled_back', 'replaced'])
    .describe('`replaced`: a later deploy (a fly.toml pinning an older image) put the Machine back on an older image.'),
  action: z.enum(['update', 'rollback']).optional().describe('Whether the record is an update or a rollback.'),
  fromImage: z.string(),
  toImage: z.string(),
  fromVersion: z.string().nullable(),
  toVersion: z.string().nullable(),
  startedAt: isoDateTime,
  finishedAt: isoDateTime.optional(),
  message: z.string().optional(),
}), 'The last Fly self-update or rollback, kept on the data volume.');

export const ProprUpdateStatus = component('ProprUpdateStatus', z.object({
  enabled: z.boolean().describe('Whether the release check runs. Off with `PROPR_UPDATE_CHECK=off` or `PROPR_AIR_GAPPED=1`.'),
  disabledReason: z.string().nullable(),
  currentVersion: z.string(),
  latest: ProprRelease.nullable().describe('Latest stable release on GitHub, cached for six hours.'),
  updateAvailable: z.boolean(),
  checkedAt: isoDateTime.nullable(),
  error: z.string().nullable(),
  fly: z.object({
    supported: z.boolean().describe('One-click update is offered: the instance runs on a Fly Machine.'),
    reason: z.string().nullable(),
    app: z.string().nullable(),
    machineId: z.string().nullable(),
    imageRef: z.string().nullable(),
    dashboardLaunch: z.boolean(),
    token: z.object({
      configured: z.boolean(),
      sources: z.array(z.enum(['fly_secret', 'volume', 'idle_stop_token'])),
    }),
    lastUpdate: FlyUpdateRecord.nullable(),
    rollbackImage: z.string().nullable().describe('The image a rollback switches back to, chosen as the rollback chooses it: the previous image in the Machine metadata (written by an update from Settings or `propr deploy fly --update`), else what the last record still owes; null when none (a completed rollback consumed it).'),
    pinNote: z.string(),
  }),
}), 'Running and latest ProPR version, and the Fly self-update state.');

export const FlyUpdateTokenRequest = component('FlyUpdateTokenRequest', z.object({
  token: z.string().describe('App-scoped deploy token from `fly tokens create deploy -a <app>`. Verified against this Machine, then stored encrypted on the volume.'),
}).strict(), 'Store the token the Machine updates itself with.');

export const FlyUpdateRequest = component('FlyUpdateRequest', z.object({
  version: z.string().optional().describe('Stable release to install; the latest when omitted. Never older than the running version.'),
  confirmRunningWork: z.boolean().optional().describe('Restart even though work is running (it is interrupted as on any restart).'),
}).strict(), 'Start a Fly self-update.');

export const FlyRollbackRequest = component('FlyRollbackRequest', z.object({
  confirmRunningWork: z.boolean().optional().describe('Restart even though work is running (it is interrupted as on any restart).'),
}).strict(), 'Roll back a Fly self-update.');

export const FlyUpdateAccepted = component('FlyUpdateAccepted', z.object({
  update: FlyUpdateRecord,
  pinNote: z.string(),
}), 'Fly accepted the new Machine config and restarts the Machine. Poll `GET /api/admin/updates` until `currentVersion` reports the new version.');

const RollbackGuardHandle = component('FlyRollbackGuard', z.object({
  machineId: z.string().describe('The guard Machine; address it with the `fly-force-instance-id` header.'),
  url: z.string().describe('The app address the guard answers on (`https://<app>.fly.dev`).'),
  key: z.string().describe('One-time key for `POST <url>/api/updates/fly/guard/rollback` with body `{ key }`. Only its hash leaves this response.'),
  expiresAt: isoDateTime.describe('When the guard stops offering the rollback.'),
}), 'A short-lived Machine on the previous image that rolls the instance back if the new image never comes up.');

export const FlyUpdateStarted = component('FlyUpdateStarted', z.object({
  update: FlyUpdateRecord,
  guard: RollbackGuardHandle.nullable().describe('Null when the instance has no HTTP service the guard could answer on.'),
  pinNote: z.string(),
}), 'Fly accepted the update and restarts the Machine. Poll `GET /api/admin/updates` until `currentVersion` reports the new version; if it never does, roll back through `guard`.');

const IdleBlockerSchema = z.object({ signal: z.string(), detail: z.string() });

export const RestartHoldStatus = component('RestartHoldStatus', z.object({
  holdId: z.string().nullable().describe('This hold; `DELETE ?holdId=` releases it (and no later hold). Null when nothing is held.'),
  held: z.boolean().describe('Whether new work is held back (every work queue paused); false when the hold could not be taken, or lapsed while running work was read.'),
  expiresAt: isoDateTime.nullable().describe('When the hold lapses on its own unless the restart (or `DELETE`) releases it first. Running work is read within the first half of the lease; switch the Machine only while enough of it is left, and take the hold again otherwise.'),
  blockers: z.array(IdleBlockerSchema).nullable().describe('Work running now, read after the hold; null when it could not be read.'),
  unreadable: z.array(IdleBlockerSchema).describe('Work sources that could not be read.'),
}), 'The restart hold `propr deploy fly --update` takes before it switches the Machine.');

export const RestartHoldReleaseQuery = querySet('RestartHoldReleaseQuery', z.object({
  holdId: z.string().describe('The `holdId` the hold request returned.'),
}));

export const RestartHoldReleased = component('RestartHoldReleased', z.object({
  held: z.boolean(),
}), 'The restart hold was released.');

const TOKEN_ERRORS = {
  403: { description: 'The token does not cover this app; code `TOKEN_INSUFFICIENT`.' },
  409: { description: 'Not on Fly (`NOT_FLY`) or air-gapped (`AIR_GAPPED`).' },
  502: { description: 'The Fly Machines API failed; code `FLY_API_FAILED`.' },
};

/** Settings → About & updates (issue #4118). */
export const PROPR_UPDATE_ROUTE_DOCS: Record<string, RouteDoc> = {
  'GET /api/admin/updates': {
    operationId: 'getProprUpdateStatus',
    summary: 'Read the running and latest ProPR version',
    description: 'Answers from the cached release check and starts a background refresh when it is stale; never waits on GitHub.',
    tags: ['Administration'],
    responses: { 200: { description: 'Version and update state.', schema: ProprUpdateStatus } },
  },
  'POST /api/admin/updates/check': {
    operationId: 'checkProprUpdate',
    summary: 'Check GitHub for the latest ProPR release now',
    tags: ['Administration'],
    responses: { 200: { description: 'Version and update state after the check.', schema: ProprUpdateStatus } },
  },
  'PUT /api/admin/updates/fly/token': {
    operationId: 'putFlyUpdateToken',
    summary: 'Store the Fly deploy token used for one-click updates',
    tags: ['Administration'],
    requestBody: { schema: FlyUpdateTokenRequest },
    responses: {
      200: { description: 'The token was verified and stored.', schema: ProprUpdateStatus },
      400: { description: 'The body is not `{ token }` or the token is empty.' },
      ...TOKEN_ERRORS,
    },
  },
  'DELETE /api/admin/updates/fly/token': {
    operationId: 'deleteFlyUpdateToken',
    summary: 'Forget the stored Fly deploy token',
    description: 'A token set as the `PROPR_FLY_UPDATE_TOKEN` Fly secret is not affected.',
    tags: ['Administration'],
    responses: { 200: { description: 'The stored token was removed.', schema: ProprUpdateStatus } },
  },
  'POST /api/admin/updates/fly': {
    operationId: 'startFlyUpdate',
    summary: 'Update this Fly Machine to a newer ProPR release',
    description: 'Checks that the target is a newer stable release, that the token covers the app and that the image exists, starts the rollback guard Machine, holds new work back and checks that none is running (unless confirmed), records the current image for rollback, then switches the Machine image through the Machines API. A switch request Fly does not answer (a timeout, a lost connection) is checked against the Machine: while it may still switch, the update is answered as started, with `update.message` saying so, and the guard and the hold on new work stay.',
    tags: ['Administration'],
    requestBody: { schema: FlyUpdateRequest },
    responses: {
      202: { description: 'Fly accepted the update and restarts the Machine, or did not answer and may still (`update.message` says so).', schema: FlyUpdateStarted },
      400: { description: 'Not a newer stable release (`INVALID_TARGET`) or an invalid body.' },
      403: TOKEN_ERRORS[403],
      409: { description: 'Running work needs confirming (`RUNNING_WORK`), another update or rollback is restarting the instance (`RESTART_IN_PROGRESS`), the image does not exist (`IMAGE_NOT_FOUND`), or not on Fly (`NOT_FLY`).' },
      428: { description: 'No Fly token is configured; code `TOKEN_REQUIRED`.' },
      502: { description: 'The Machines API or the registry failed, or the rollback guard could not be started (`ROLLBACK_GUARD_FAILED`).' },
      503: { description: 'The latest release could not be read; code `NO_RELEASE`.' },
    },
  },
  'POST /api/admin/updates/fly/rollback': {
    operationId: 'rollbackFlyUpdate',
    summary: 'Roll this Fly Machine back to the image it ran before the last update',
    description: 'Refuses while work is running (unless confirmed), like an update. A completed rollback consumes its target, so a second rollback does not switch back to the image just rolled back from.',
    tags: ['Administration'],
    requestBody: { schema: FlyRollbackRequest },
    responses: {
      202: { description: 'Fly accepted the rollback and restarts the Machine, or did not answer and may still (`update.message` says so).', schema: FlyUpdateAccepted },
      400: { description: 'An invalid body.' },
      403: TOKEN_ERRORS[403],
      409: { description: 'Running work needs confirming (`RUNNING_WORK`), another update or rollback is restarting the instance (`RESTART_IN_PROGRESS`), no rollback target is outstanding (`NO_ROLLBACK_IMAGE`), or not on Fly.' },
      428: { description: 'No Fly token is configured; code `TOKEN_REQUIRED`.' },
      502: TOKEN_ERRORS[502],
    },
  },
  'POST /api/admin/updates/restart-hold': {
    operationId: 'holdProprRestart',
    summary: 'Hold new work back and report what runs, before a restart',
    description: 'Used by `propr deploy fly --update` right before it switches the Machine: pauses every work queue (running jobs finish, new ones wait), then reads queues and database work live. The process that boots after the restart releases the hold; so do its lease and `DELETE` with its `holdId`. Only one hold is in place at a time.',
    tags: ['Administration'],
    responses: {
      200: { description: 'The hold and the work running now.', schema: RestartHoldStatus },
      409: { description: 'Another update or rollback holds the restart; code `RESTART_IN_PROGRESS`.' },
    },
  },
  'DELETE /api/admin/updates/restart-hold': {
    operationId: 'releaseProprRestartHold',
    summary: 'Release the restart hold (the restart is not happening)',
    tags: ['Administration'],
    query: RestartHoldReleaseQuery,
    responses: {
      200: { description: 'New work may start again (unless a later hold, which this does not release, is in place).', schema: RestartHoldReleased },
      400: { description: 'No `holdId`.' },
    },
  },
};
