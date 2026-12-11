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
  rolledBackAt: isoDateTime.optional().describe('Set on an update when a rollback started switching the Machine back from its image.'),
  automaticRollback: z.object({
    reason: z.string().describe('Why, worded to follow "because": the new version crashed N times on boot, or was not healthy within 10 minutes.'),
    at: isoDateTime,
  }).optional().describe('Set when the rollback guard rolled the update back by itself.'),
  keptDatabase: z.string().optional().describe('Where the database the rollback replaced (the one the new version left) is kept on the volume, when the copy from before the update was restored.'),
  notifyPending: z.boolean().optional().describe('Administrators are still to be notified of this outcome (by the next boot that can).'),
}), 'The last Fly self-update or rollback, kept on the data volume.');

const RollbackDatabaseState = component('FlyRollbackDatabase', z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('compatible') }).describe('The image rolled back to starts on the database as it is.'),
  z.object({
    kind: z.literal('restore'),
    snapshotTakenAt: isoDateTime.describe('When the running version copied the database, right before migrating it.'),
    migrations: z.array(z.string()).describe('Migrations applied since, which the image rolled back to does not have.'),
  }).describe('The running version migrated the database: the rollback restores the copy taken before (changes since are discarded; the current database is kept on the volume). Confirm with `restoreDatabase`.'),
  z.object({
    kind: z.literal('unavailable'),
    migrations: z.array(z.string()),
  }).describe('The running version migrated the database and no copy from before is on the volume (missing, or not taken with `PROPR_UPDATE_DB_SNAPSHOT=off`): the rollback is refused (`DATABASE_INCOMPATIBLE`).'),
  z.object({
    kind: z.literal('unknown'),
    reason: z.string(),
  }).describe('What the running version applied, or which migrations the image rolled back to ships (it recorded none on the volume), is unknown: the rollback is refused (`DATABASE_INCOMPATIBLE`), and `reason` says why.'),
]), 'What a rollback from the running version does to the database.');

const IdleBlockerSchema = z.object({ signal: z.string(), detail: z.string() });

const ChannelMove = z.object({
  target: z.string().describe('The version moved to: a stable `X.Y.Z` release or a development build `dev-<full sha>`.'),
  allowed: z.boolean().describe('Git ancestry allows the move: the target contains the running commit.'),
  problem: z.object({
    code: z.enum(['same_version', 'not_a_version', 'not_descendant', 'dev_not_in_release']),
    message: z.string(),
  }).nullable().describe('Why the move is refused; null when allowed. `dev_not_in_release`: the release does not contain the running dev commit, so the database may hold migrations it lacks (wait for the next release).'),
  aheadBy: z.number().int().describe('Commits the target is ahead of the running build.'),
  compareUrl: z.string().describe('The GitHub page listing the commits between the running build and the target.'),
});

const DevChannelStatus = z.object({
  enabled: z.boolean(),
  latest: z.object({
    version: z.string().describe('`dev-<full sha>`.'),
    sha: z.string(),
    builtAt: isoDateTime.nullable(),
  }).nullable().describe('The latest nightly build of main (what `docker.io/propr/app:dev` names); null when none was read.'),
  move: ChannelMove.nullable().describe('The move from the running build to `latest`.'),
  stableMove: ChannelMove.nullable().describe('On a development build: the move to the latest stable release.'),
  warning: z.string().describe('What an administrator confirms before moving to a development build.'),
  checkedAt: isoDateTime.nullable(),
  error: z.string().nullable(),
});

export const ProprUpdateStatus = component('ProprUpdateStatus', z.object({
  enabled: z.boolean().describe('Whether the release check runs. Off with `PROPR_UPDATE_CHECK=off` or `PROPR_AIR_GAPPED=1`.'),
  disabledReason: z.string().nullable(),
  currentVersion: z.string().describe('The running version: `X.Y.Z`, or `dev-<full sha>` on a development build.'),
  build: z.object({
    channel: z.enum(['stable', 'dev']),
    packageVersion: z.string(),
    sha: z.string().nullable(),
    builtAt: isoDateTime.nullable(),
    label: z.string().describe('For people: `0.9.4`, or `dev @ abc1234 (2026-12-09)`.'),
  }).describe('What the running image was built from.'),
  dev: DevChannelStatus.nullable().describe('The development channel (nightly builds of main); null when not offered.'),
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
    rollbackDatabase: RollbackDatabaseState.nullable().describe('What rolling back to `rollbackImage` does to the database; null without a rollback image or when it could not be read.'),
    pinNote: z.string(),
  }),
  runningWork: z.object({
    running: z.array(IdleBlockerSchema).describe('Work an update or rollback restart interrupts, as the idle detector last saw it.'),
    unreadable: z.array(IdleBlockerSchema).describe('Work sources the idle detector could not read.'),
    checkedAt: isoDateTime.describe('When the idle detector looked.'),
  }).nullable().describe('What a restart would interrupt, from the idle detector\'s current status, for a warning before the update; nothing waits for it or holds it back. Null when no status from the last two minutes is published.'),
}), 'Running and latest ProPR version, and the Fly self-update state.');

export const FlyUpdateTokenRequest = component('FlyUpdateTokenRequest', z.object({
  token: z.string().describe('App-scoped deploy token from `fly tokens create deploy -a <app>`. Checked to reach this Machine, then stored encrypted on the volume. Its scope is not verified: an organization token passes the same check.'),
}).strict(), 'Store the token the Machine updates itself with.');

export const FlyUpdatePrepareRequest = component('FlyUpdatePrepareRequest', z.object({
  version: z.string().optional().describe('A stable release (`X.Y.Z`) or a development build (`dev-<full sha>`) to install; the latest of `channel` when omitted. A stable release over a stable release must be newer; any move involving a development build must contain the running commit in git history.'),
  channel: z.enum(['stable', 'dev']).optional().describe('`dev`: the latest nightly build of main. Default `stable`.'),
  confirmDevelopment: z.boolean().optional().describe('The administrator confirmed installing an unreleased development build (required for one: `DEVELOPMENT_CONFIRMATION_REQUIRED` otherwise).'),
}).strict(), 'Prepare a Fly self-update.');

export const FlyUpdateRequest = component('FlyUpdateRequest', z.object({
  operationId: z.string().describe('The `operationId` that `POST /api/admin/updates/fly/prepare` returned.'),
}).strict(), 'Start a prepared Fly self-update.');

export const FlyRollbackPrepareRequest = component('FlyRollbackPrepareRequest', z.object({
  restoreDatabase: z.boolean().optional().describe('Restore the database copy taken before the update when the image rolled back to cannot start on the migrated database (`fly.rollbackDatabase.kind` is `restore`). Changes made since are discarded.'),
}).strict(), 'Prepare a Fly rollback.');

export const FlyRollbackRequest = component('FlyRollbackRequest', z.object({
  operationId: z.string().optional().describe('The `operationId` that `POST /api/admin/updates/fly/rollback/prepare` returned. Without it the rollback is prepared and started in this request, and its guard arrives only with an answer the restart may cut off.'),
  restoreDatabase: z.boolean().optional().describe('Restore the database copy taken before the update when the image rolled back to cannot start on the migrated database (`fly.rollbackDatabase.kind` is `restore`). Changes made since are discarded.'),
}).strict(), 'Roll back a Fly self-update.');

const RollbackGuardHandle = component('FlyRollbackGuard', z.object({
  machineId: z.string().describe('The guard Machine; address it with the `fly-force-instance-id` header.'),
  url: z.string().describe('The app address the guard answers on (`https://<app>.fly.dev`).'),
  key: z.string().describe('One-time key for `POST <url>/api/updates/fly/guard/rollback` with body `{ key }`. Only its hash leaves this response.'),
  expiresAt: isoDateTime.describe('When the guard stops offering the rollback.'),
}), 'A short-lived Machine on the previous image that rolls the instance back if the new image never comes up.');

export const FlyUpdateAccepted = component('FlyUpdateAccepted', z.object({
  update: FlyUpdateRecord,
  guard: RollbackGuardHandle.nullable().describe('A guard Machine on the image rolled back from that watches the rollback: `POST <url>/api/updates/fly/guard/rollback/status` with body `{ key }` answers `{ rollback: { phase: rolling_back | rolled_back | failed, image, message? } }` from the Machines API and /health, also when the image rolled back to predates `currentVersion` and this endpoint. Null when it could not start.'),
  pinNote: z.string(),
}), 'Fly accepted the rollback and restarts the Machine. Poll the guard (or, without one, `GET /api/admin/updates`) until the rollback ends.');

export const FlyUpdatePrepared = component('FlyUpdatePrepared', z.object({
  operationId: z.string().describe('Names the update for `POST /api/admin/updates/fly` (and `DELETE /api/admin/updates/fly/prepare`).'),
  plan: z.object({
    fromImage: z.string(),
    toImage: z.string(),
    fromVersion: z.string().nullable(),
    toVersion: z.string(),
  }),
  guard: RollbackGuardHandle.nullable().describe('Keep it before starting the update: the answer to the start may never arrive (Fly stops the instance as it switches). The guard rolls the update back by itself when the new version exits 3 times or does not report healthy within 10 minutes of the switch; `POST <url>/api/updates/fly/guard/rollback/status` with body `{ key }` also answers `update: { switched, exits, autoRollback: { reason, dueInMs, close } | null, canKeepWaiting }`, and `POST <url>/api/updates/fly/guard/keep-waiting` moves the automatic rollback 10 minutes later, once. Null when the instance has no HTTP service the guard could answer on.'),
  expiresAt: isoDateTime.describe('When the prepared update lapses unless started; its guard is then removed.'),
  pinNote: z.string(),
}), 'The update was checked and its rollback guard started; nothing restarted yet.');

export const FlyRollbackPrepared = component('FlyRollbackPrepared', z.object({
  operationId: z.string().describe('Names the rollback for `POST /api/admin/updates/fly/rollback` (and `DELETE /api/admin/updates/fly/prepare`).'),
  plan: z.object({
    fromImage: z.string(),
    toImage: z.string(),
    fromVersion: z.string().nullable(),
    toVersion: z.string().nullable(),
  }),
  guard: RollbackGuardHandle.nullable().describe('The guard Machine that watches the rollback (see `FlyUpdateAccepted.guard`). Keep it before starting the rollback: the answer to the start may never arrive. Null when it could not start.'),
  expiresAt: isoDateTime.describe('When the prepared rollback lapses unless started; its guard is then removed.'),
  pinNote: z.string(),
}), 'The rollback was checked and its watching guard started; nothing restarted yet.');

export const FlyUpdateStarted = component('FlyUpdateStarted', z.object({
  update: FlyUpdateRecord,
  guard: RollbackGuardHandle.nullable().describe('The guard the prepare returned; null when the instance has no HTTP service the guard could answer on.'),
  pinNote: z.string(),
}), 'Fly accepted the update and restarts the Machine. Poll `GET /api/admin/updates` until `currentVersion` reports the new version; if it never does, roll back through `guard`.');

export const FlyUpdateCancelQuery = querySet('FlyUpdateCancelQuery', z.object({
  operationId: z.string().describe('The `operationId` the prepare returned.'),
}));

export const FlyUpdateCancelled = component('FlyUpdateCancelled', z.object({
  prepared: z.boolean(),
}), 'The prepared update is gone (or was already).');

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
    description: 'The token must be a Fly macaroon (`FlyV1 fm2_…`); a personal access token (`fo1_…`) is refused. The format does not establish scope: app-scoped deploy tokens and organization tokens share it, and the check that the token can read this Machine passes for both, so a broader token is accepted and gives the instance access beyond this app. It is stored encrypted on the volume and copied to the app secret `PROPR_FLY_SETTINGS_TOKEN`: the rollback guard and a rollback\'s restore-only boot read it from that secret by name, so its value never appears in a Machine config. A token that cannot be stored as that secret is not saved.',
    tags: ['Administration'],
    requestBody: { schema: FlyUpdateTokenRequest },
    responses: {
      200: { description: 'The token reached this Machine and was stored (its scope is not verified).', schema: ProprUpdateStatus },
      400: { description: 'The body is not `{ token }`, the token is empty, or it is not a Fly deploy token (`TOKEN_INSUFFICIENT`: a personal access token reaches every app of its account).' },
      ...TOKEN_ERRORS,
    },
  },
  'DELETE /api/admin/updates/fly/token': {
    operationId: 'deleteFlyUpdateToken',
    summary: 'Forget the stored Fly deploy token',
    description: 'Also deletes the `PROPR_FLY_SETTINGS_TOKEN` app secret it was copied to (best effort). A token set as the `PROPR_FLY_UPDATE_TOKEN` Fly secret is not affected.',
    tags: ['Administration'],
    responses: { 200: { description: 'The stored token was removed.', schema: ProprUpdateStatus } },
  },
  'POST /api/admin/updates/fly/prepare': {
    operationId: 'prepareFlyUpdate',
    summary: 'Prepare an update of this Fly Machine to a newer ProPR release',
    description: 'Checks that the target is a newer stable release, that the token covers the app and that the image exists, then starts the rollback guard Machine and returns it with its one-time key. Nothing restarts. Keep the guard, then start the update with `POST /api/admin/updates/fly`: Fly stops the instance as it accepts the switch, so the answer to that request may never arrive. A prepared update that is not started within ten minutes lapses and its guard is removed.',
    tags: ['Administration'],
    requestBody: { schema: FlyUpdatePrepareRequest },
    responses: {
      200: { description: 'The update is prepared and its guard is up.', schema: FlyUpdatePrepared },
      400: { description: 'Not a newer stable release, or a move git ancestry does not allow (`INVALID_TARGET`, with `reason`), or an invalid body.' },
      403: TOKEN_ERRORS[403],
      409: { description: 'A development build needs `confirmDevelopment` (`DEVELOPMENT_CONFIRMATION_REQUIRED`), the image does not exist (`IMAGE_NOT_FOUND`), the Machine does not run the ProPR image (`NOT_PROPR_IMAGE`), or not on Fly (`NOT_FLY`).' },
      428: { description: 'No Fly token is configured; code `TOKEN_REQUIRED`.' },
      502: { description: 'The Machines API or the registry failed, GitHub could not tell whether the target contains the running commit (`ANCESTRY_UNAVAILABLE`), or the rollback guard could not be started (`ROLLBACK_GUARD_FAILED`).' },
      503: { description: 'The latest release (or development build) could not be read; code `NO_RELEASE`.' },
    },
  },
  'DELETE /api/admin/updates/fly/prepare': {
    operationId: 'cancelFlyUpdate',
    summary: 'Drop a prepared update or rollback that will not be started',
    description: 'Removes its guard. Nothing happens when it lapsed, was cancelled or was started.',
    tags: ['Administration'],
    query: FlyUpdateCancelQuery,
    responses: {
      200: { description: 'The prepared update is gone.', schema: FlyUpdateCancelled },
      400: { description: 'No `operationId`.' },
      409: { description: 'The update is being started; code `RESTART_IN_PROGRESS`.' },
    },
  },
  'POST /api/admin/updates/fly': {
    operationId: 'startFlyUpdate',
    summary: 'Start a prepared update of this Fly Machine',
    description: 'Reads the Machine again (it must still run the image the update was prepared from), records the current image for rollback, then switches the Machine image through the Machines API. The restart interrupts whatever runs, like any Fly deploy (`runningWork` in `GET /api/admin/updates` says what, beforehand); nothing waits for it. A refusal before the switch (the update is already being started, the token) keeps the update prepared for a retry. A switch request Fly does not answer (a timeout, a lost connection) is checked against the Machine: while it may still switch, the update is answered as started, with `update.message` saying so, and the guard stays. The answer may also never arrive, when Fly stops the instance first: poll `GET /api/admin/updates` as after a 202.',
    tags: ['Administration'],
    requestBody: { schema: FlyUpdateRequest },
    responses: {
      202: { description: 'Fly accepted the update and restarts the Machine, or did not answer and may still (`update.message` says so).', schema: FlyUpdateStarted },
      400: { description: 'An invalid body.' },
      403: TOKEN_ERRORS[403],
      409: { description: 'The update is already being started (`RESTART_IN_PROGRESS`), the update is not prepared (`UPDATE_NOT_PREPARED`: it lapsed, was cancelled or started), the Machine changed since it was prepared (`MACHINE_CHANGED`), or not on Fly (`NOT_FLY`).' },
      428: { description: 'No Fly token is configured; code `TOKEN_REQUIRED`.' },
      502: { description: 'Fly refused the switch; code `FLY_API_FAILED`.' },
    },
  },
  'POST /api/admin/updates/fly/rollback/prepare': {
    operationId: 'prepareFlyRollback',
    summary: 'Prepare a rollback of this Fly Machine to the image it ran before the last update',
    description: 'Checks that a rollback target is outstanding and what the rollback does to the database (confirmed with `restoreDatabase`), then starts the guard Machine that watches the rollback and returns it with its one-time key. Nothing restarts. Keep the guard, then start the rollback with `POST /api/admin/updates/fly/rollback` and its `operationId`: Fly stops the instance as it accepts the switch, so the answer may never arrive, and the image rolled back to may predate `GET /api/admin/updates`. A prepared rollback that is not started within ten minutes lapses and its guard is removed (`DELETE /api/admin/updates/fly/prepare` drops it sooner).',
    tags: ['Administration'],
    requestBody: { schema: FlyRollbackPrepareRequest },
    responses: {
      200: { description: 'The rollback is prepared, watched by `guard` when it could start.', schema: FlyRollbackPrepared },
      400: { description: 'An invalid body.' },
      403: TOKEN_ERRORS[403],
      409: { description: 'The database copy from before the update must be restored and that needs confirming (`DATABASE_RESTORE_REQUIRED`) or is missing, or what the running version applied (or the image rolled back to ships) is unknown (`DATABASE_INCOMPATIBLE`), no rollback target is outstanding (`NO_ROLLBACK_IMAGE`), or not on Fly.' },
      428: { description: 'No Fly token is configured; code `TOKEN_REQUIRED`.' },
      502: TOKEN_ERRORS[502],
    },
  },
  'POST /api/admin/updates/fly/rollback': {
    operationId: 'rollbackFlyUpdate',
    summary: 'Roll this Fly Machine back to the image it ran before the last update',
    description: 'Starts the rollback `operationId` names (prepare it first to hold its guard before the restart; without one it is prepared here). The Machine is read again: it must still owe the rollback that was prepared (`MACHINE_CHANGED` otherwise). The restart interrupts whatever runs, like an update. A refusal before the switch keeps the rollback prepared for a retry. A completed rollback consumes its target, so a second rollback does not switch back to the image just rolled back from. The rollback needs nothing from the image it goes back to: the Machine first restarts on the image it runs now in a restore-only boot, which restores the copy of the database taken before the update when the running version migrated it (confirmed with `restoreDatabase`; changes made since are discarded and the current database is kept on the volume), then switches the Machine to the earlier image itself. When the database cannot be restored, that boot switches nothing and puts the Machine back as it was, recording why in `lastUpdate`.',
    tags: ['Administration'],
    requestBody: { schema: FlyRollbackRequest },
    responses: {
      202: { description: 'Fly accepted the rollback and restarts the Machine, or did not answer and may still (`update.message` says so).', schema: FlyUpdateAccepted },
      400: { description: 'An invalid body.' },
      403: TOKEN_ERRORS[403],
      409: { description: 'The database copy from before the update must be restored and that needs confirming (`DATABASE_RESTORE_REQUIRED`) or is missing, or what the running version applied (or the image rolled back to ships) is unknown (`DATABASE_INCOMPATIBLE`), the rollback is already being started (`RESTART_IN_PROGRESS`), no rollback target is outstanding (`NO_ROLLBACK_IMAGE`), the rollback is not prepared (`UPDATE_NOT_PREPARED`: it lapsed, was cancelled or started), the Machine changed since it was prepared (`MACHINE_CHANGED`), or not on Fly.' },
      428: { description: 'No Fly token is configured; code `TOKEN_REQUIRED`.' },
      502: TOKEN_ERRORS[502],
    },
  },
};
