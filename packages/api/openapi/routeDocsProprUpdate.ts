import { z } from 'zod';
import { component } from './schemas.js';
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

export const FlyUpdateAccepted = component('FlyUpdateAccepted', z.object({
  update: FlyUpdateRecord,
  pinNote: z.string(),
}), 'Fly accepted the new Machine config and restarts the Machine. Poll `/health` until it reports the new version.');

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
    description: 'Checks that the target is a newer stable release, that no work is running (unless confirmed), that the token covers the app and that the image exists, records the current image for rollback, then switches the Machine image through the Machines API.',
    tags: ['Administration'],
    requestBody: { schema: FlyUpdateRequest },
    responses: {
      202: { description: 'Fly accepted the update and restarts the Machine.', schema: FlyUpdateAccepted },
      400: { description: 'Not a newer stable release (`INVALID_TARGET`) or an invalid body.' },
      403: TOKEN_ERRORS[403],
      409: { description: 'Running work needs confirming (`RUNNING_WORK`), the image does not exist (`IMAGE_NOT_FOUND`), or not on Fly (`NOT_FLY`).' },
      428: { description: 'No Fly token is configured; code `TOKEN_REQUIRED`.' },
      502: { description: 'The Machines API or the registry failed.' },
      503: { description: 'The latest release could not be read; code `NO_RELEASE`.' },
    },
  },
  'POST /api/admin/updates/fly/rollback': {
    operationId: 'rollbackFlyUpdate',
    summary: 'Roll this Fly Machine back to the image it ran before the last update',
    tags: ['Administration'],
    responses: {
      202: { description: 'Fly accepted the rollback and restarts the Machine.', schema: FlyUpdateAccepted },
      403: TOKEN_ERRORS[403],
      409: { description: 'No previous image is recorded (`NO_ROLLBACK_IMAGE`) or not on Fly.' },
      428: { description: 'No Fly token is configured; code `TOKEN_REQUIRED`.' },
      502: TOKEN_ERRORS[502],
    },
  },
};
