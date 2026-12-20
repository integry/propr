import { z } from 'zod';
import { component } from './schemas.js';
import type { RouteDoc } from './types.js';

const isoDateTime = z.string().meta({ format: 'date-time' });

export const RemoteRunner = component('RemoteRunner', z.object({
  id: z.string().describe('Runner id; shares the runner id syntax of `agent_runners`.'),
  name: z.string(),
  kind: z.string(),
  state: z.enum(['pending', 'active', 'revoked']).describe('`pending` until the runner enrols, `active` after, `revoked` for good.'),
  publicKeyFingerprint: z.string().nullable().describe('`SHA256:<base64>` of the enrolled public key; null until enrolment.'),
  enrolmentTokenExpiresAt: isoDateTime.nullable().describe('Expiry of the outstanding enrolment token; null when none is outstanding.'),
  lastSeenAt: isoDateTime.nullable(),
  connectedAt: isoDateTime.nullable().describe('When the runner\'s current dial-out session was established; null while it has none.'),
  disconnectedAt: isoDateTime.nullable().describe('When the runner\'s last session ended; null before the first.'),
  reportedCapacity: z.record(z.string(), z.unknown()).nullable().describe('What the runner last reported about its capacity.'),
  labels: z.array(z.string()),
  providerPlugin: z.string().nullable().describe('Plugin that provisioned this runner, if a provider plugin did.'),
  providerMachineId: z.string().nullable(),
  createdByUserId: z.string().nullable(),
  enrolledAt: isoDateTime.nullable(),
  revokedAt: isoDateTime.nullable(),
  createdAt: isoDateTime,
  updatedAt: isoDateTime,
}).loose(), 'A remote runner. Never carries its enrolment token or token hash.');

const RemoteRunnerList = component('RemoteRunnerList', z.object({ runners: z.array(RemoteRunner) }), 'Every runner of this instance.');

const RemoteRunnerEnrolmentToken = component('RemoteRunnerEnrolmentToken', z.object({
  token: z.string().describe('One-time enrolment token (`prre_<runner id>.<secret>`). Shown only in this response.'),
  expiresAt: isoDateTime,
}), 'A one-time enrolment token.');

const RemoteRunnerWithToken = component('RemoteRunnerWithToken', z.object({
  runner: RemoteRunner,
  enrolment: RemoteRunnerEnrolmentToken,
}), 'A pending runner and its one-time enrolment token.');

const expiresInSeconds = z.number().int().min(60).max(86_400).optional()
  .describe('Enrolment token lifetime in seconds; default 3600 (one hour), at most one day.');

const RemoteRunnerCreateRequest = component('RemoteRunnerCreateRequest', z.object({
  name: z.string().min(1).max(80),
  id: z.string().optional().describe('Runner id (lowercase letters, digits and hyphens, starting with a letter); generated when omitted. Built-in runner ids are refused.'),
  kind: z.string().optional().describe('Runner kind; default `remote`.'),
  labels: z.array(z.string()).max(32).optional(),
  expiresInSeconds,
}).strict(), 'Create a runner.');

const RemoteRunnerTokenRequest = component('RemoteRunnerTokenRequest', z.object({
  expiresInSeconds,
  sshTarget: z.string().optional().describe('`user@host` filled into the SSH form of the join command.'),
  instanceUrl: z.string().optional().describe('The URL the runner dials; default PROPR_RUNNER_INSTANCE_URL, else API_PUBLIC_URL.'),
}).strict(), 'Issue a new enrolment token.');

const RemoteRunnerRevocation = component('RemoteRunnerRevocation', z.object({
  runner: RemoteRunner,
  closedConnections: z.number().int().describe('Live connections of the runner this API process closed.'),
  fencedHolders: z.number().int().describe('Admission ledger holders on this runner that were fenced.'),
}), 'Result of revoking a runner.');

const RemoteRunnerRunsRelease = component('RemoteRunnerRunsRelease', z.object({
  runner: RemoteRunner,
  releasedHolders: z.number().int().describe('Admission ledger holders of the revoked runner released on this confirmation.'),
}), "Result of releasing a revoked runner's run slots.");

const RemoteRunnerEnrolRequest = component('RemoteRunnerEnrolRequest', z.object({
  token: z.string().describe('The one-time enrolment token.'),
  ephemeral: z.boolean().optional().describe('Required for a runner of kind ephemeral.'),
  publicKey: z.string().describe('The runner\'s Ed25519 public key, as SPKI PEM or base64 SPKI DER.'),
}), 'A runner\'s enrolment exchange.');

const RemoteRunnerEnrolment = component('RemoteRunnerEnrolment', z.object({
  runnerId: z.string(),
  ephemeral: z.boolean().optional(),
  hostKey: z.string().describe('The instance host key (Ed25519, SPKI PEM) the runner pins.'),
  hostKeyFingerprint: z.string().describe('`SHA256:<base64>` of the host key.'),
}), 'The result of a runner\'s enrolment.');

const count = z.number().int().min(0);

const RunnerMachine = component('RunnerMachine', z.object({
  provisioningId: z.string(),
  machineId: z.string().nullable(),
  runnerId: z.string().nullable().describe('The enrolled runner on the machine, once it joined.'),
  mode: z.enum(['host', 'ephemeral']),
  state: z.enum(['provisioning', 'starting', 'ready', 'destroying', 'destroyed']),
  requestedAt: isoDateTime,
  joinedAt: isoDateTime.nullable(),
  destroyedAt: isoDateTime.nullable(),
  ageSeconds: count,
  costUsd: z.number().nullable().describe('List-price cost so far at the runner\'s hourly rate; null when no rate is known.'),
  lastError: z.string().nullable(),
  outdated: z.boolean().optional().describe('A live machine started with provider settings the runner no longer has: it takes no new runs and is retired once its runs end.'),
}), 'A machine a provider plugin provisioned for a provider-backed runner.');

const RunnerRate = component('RunnerRate', z.object({
  perHourUsd: z.number().min(0).optional(),
  perCpuSecondUsd: z.number().min(0).optional(),
  perGiBHourUsd: z.number().min(0).optional(),
  monthlyUsd: z.number().min(0).optional(),
  billedWhileIdle: z.boolean().optional(),
}).strict(), 'A runner\'s own compute rate.');

const RunnerStatus = component('RunnerStatus', z.object({
  id: z.string().describe('The runner id agents name.'),
  kind: z.string(),
  builtIn: z.boolean(),
  enabled: z.boolean(),
  name: z.string().nullable(),
  os: z.string().nullable(),
  arch: z.string().nullable(),
  emulated: z.boolean().nullable().describe('Runs execute the amd64 agent image under emulation; null when unknown.'),
  connection: z.enum(['connected', 'disconnected', 'pending', 'revoked', 'not_applicable']),
  lastSeenAt: isoDateTime.nullable(),
  capabilities: z.array(z.string()),
  limits: z.object({
    inferred: count.nullable(), inferredSource: z.string().nullable(), operator: z.number().int().positive().nullable(), effective: count.nullable(),
  }),
  running: count,
  oldestHeldSince: isoDateTime.nullable().optional().describe('Admission time of the oldest slot this revoked runner definition still holds; null if unknown.'),
  waiting: count,
  waitReasons: z.object({ globalLimit: count, agentCeiling: count, runnerLimit: count, recovering: count, starting: count }),
  rate: RunnerRate.nullable(),
  rateSource: z.enum(['operator', 'provider', 'rate_table', 'none']),
  hourlyUsd: z.number().nullable(),
  packages: z.object({ status: z.enum(['disabled', 'pending', 'building', 'ready', 'failed']), activePackages: z.array(z.string()), error: z.string().optional() }).nullable(),
  load: z.object({
    cpuCores: z.number().nullable(), cpuTotal: z.number().nullable(), memoryBytes: z.number().nullable(), memoryTotalBytes: z.number().nullable(), sampledAt: isoDateTime,
  }).nullable(),
  enrolment: z.object({
    runnerId: z.string(), name: z.string(), state: z.enum(['pending', 'active', 'revoked']), publicKeyFingerprint: z.string().nullable(),
    enrolmentTokenExpiresAt: isoDateTime.nullable(), enrolledAt: isoDateTime.nullable(),
    revokedAt: isoDateTime.nullable().optional().describe('When the enrolled machine was revoked; not a heartbeat or slot acquisition time.'), labels: z.array(z.string()),
  }).nullable(),
  provider: z.object({
    plugin: z.string(), provider: z.string(), mode: z.enum(['host', 'ephemeral']).nullable(), maxMachines: count, minWarm: count, runsPerMachine: count,
    idleSeconds: count, joinTimeoutSeconds: count, settings: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])),
  }).nullable(),
  machines: z.array(RunnerMachine),
  usedBy: z.array(z.string()).describe('Aliases of the enabled agents that list this runner.'),
  health: z.enum(['ok', 'disabled', 'disconnected', 'at_limit']),
  atLimitSince: isoDateTime.nullable(),
}), 'A runner with its state, limits, admission counts, rate, packages, load and (provider-backed) machines.');

const RunnerProviderType = component('RunnerProviderType', z.object({
  plugin: z.string(), pluginName: z.string(), provider: z.string(), name: z.string(), description: z.string().optional(),
  mode: z.enum(['host', 'ephemeral']),
  settings: z.record(z.string(), z.unknown()).describe('The manifest\'s settings schema for a runner of this type.'),
  capabilities: z.object({ add: z.array(z.string()), remove: z.array(z.string()) }),
  priced: z.boolean(),
}), 'An installed plugin\'s runner provider an administrator can add a runner of.');

const RunnersStatus = component('RunnersStatus', z.object({
  asOf: isoDateTime,
  runners: z.array(RunnerStatus),
  providerTypes: z.array(RunnerProviderType),
  atLimitAlertSeconds: count.describe('Seconds a runner must stay full before it reports `at_limit` (PROPR_RUNNER_AT_LIMIT_ALERT_SECONDS).'),
}), 'Every runner and the provider types an administrator can add.');

const RunnerResult = component('RunnerResult', z.object({ runner: RunnerStatus.nullable() }), 'The runner after the change.');

const AddRemoteRunnerRequest = component('AddRemoteRunnerRequest', z.object({
  name: z.string().min(1).max(80),
  id: z.string().optional().describe('Runner id; generated when omitted.'),
  kind: z.enum(['remote', 'ephemeral']).optional(),
  labels: z.array(z.string()).max(32).optional(),
  expiresInSeconds,
  sshTarget: z.string().optional().describe('`user@host` filled into the SSH form of the join command.'),
  instanceUrl: z.string().optional().describe('The URL the runner dials; default PROPR_RUNNER_INSTANCE_URL, else API_PUBLIC_URL.'),
}).strict(), 'Add a remote runner.');

const runnerJoin = () => z.object({
  token: z.string().describe('The one-time enrolment token. Shown only in this response.'),
  expiresAt: isoDateTime,
  instanceUrl: z.string(),
  command: z.string().describe('`propr runner join <url> --token <token> --no-connect && propr runner install`, run on the machine.'),
  sshCommand: z.string().describe('The same over SSH, with the token in the remote command\'s environment.'),
});

const AddRemoteRunnerResponse = component('AddRemoteRunnerResponse', z.object({
  runner: RunnerStatus.nullable(),
  join: runnerJoin(),
}), 'The new runner and how its machine joins.');

const RotatedRunnerEnrolmentToken = component('RotatedRunnerEnrolmentToken', z.object({
  runner: RemoteRunner,
  enrolment: RemoteRunnerEnrolmentToken,
  join: runnerJoin().optional().describe('The join command and its SSH form with the new token; absent when no instance URL is configured.'),
}), 'A pending runner, its new one-time enrolment token and how its machine joins with it.');

const AddProviderRunnerRequest = component('AddProviderRunnerRequest', z.object({
  id: z.string(),
  plugin: z.string(),
  provider: z.string(),
  settings: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional().describe('The provider\'s settings, keys as in its manifest.'),
  maxMachines: z.number().int().min(1),
  minWarm: z.number().int().min(0).optional(),
  runsPerMachine: z.number().int().min(1).optional(),
  idleSeconds: z.number().int().optional(),
  joinTimeoutSeconds: z.number().int().optional(),
  limit: z.number().int().positive().optional(),
}).strict(), 'Add a runner of an installed provider plugin\'s type.');

const ProviderRunnerSettingsRequest = component('ProviderRunnerSettingsRequest', z.object({
  plugin: z.string().optional().describe('Must be the runner\'s plugin when given: the plugin and provider cannot be changed.'),
  provider: z.string().optional().describe('Must be the runner\'s provider when given.'),
  settings: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional().describe('The provider\'s settings, keys as in its manifest. Settings left out are cleared.'),
  maxMachines: z.number().int().min(1),
  minWarm: z.number().int().min(0).optional(),
  runsPerMachine: z.number().int().min(1).optional(),
  idleSeconds: z.number().int().optional(),
  joinTimeoutSeconds: z.number().int().optional(),
}).strict(), 'The full settings of a provider-backed runner, replacing its current ones; validated as on creation.');

const ProviderRunnerSettingsResult = component('ProviderRunnerSettingsResult', z.object({
  runner: RunnerStatus.nullable(),
  changed: z.boolean().describe('False when the settings were already these (nothing was saved or audited).'),
}), 'The runner after its settings were replaced.');

const RunnerLimitRequest = component('RunnerLimitRequest', z.object({ limit: z.number().int().positive().nullable() }).strict(), 'Set (or clear, with null) the operator limit.');
const RunnerRateRequest = component('RunnerRateRequest', z.object({ rate: RunnerRate.nullable() }).strict(), 'Set (or clear, with null) the runner\'s own rate.');

const RunnerConnectionTest = component('RunnerConnectionTest', z.object({
  runner: z.string(), ok: z.boolean(), detail: z.string(), testedAt: isoDateTime,
}), 'The outcome of a runner connection test.');

const RunnerBootstrapRequest = component('RunnerBootstrapRequest', z.object({
  code: z.string().describe('The machine\'s one-time bootstrap code (`prbc_…`), from its boot script.'),
}), 'A provisioned machine\'s bootstrap handoff.');

const RunnerBootstrap = component('RunnerBootstrap', z.object({
  token: z.string().describe('The machine runner\'s one-time enrolment token, for `propr runner join`. Answered once.'),
}), 'The enrolment token a bootstrap code hands off.');

const RUNNER_PATH_PARAMS = { runnerId: 'The runner id.' };
const ADMIN_ONLY = 'Administrators only (`instance.manage_members`). Written to the instance audit log (`GET /api/admin/role-audit`).';

/** Remote runner enrolment, identity and revocation (issue #4081). */
export const RUNNER_ROUTE_DOCS: Record<string, RouteDoc> = {
  'GET /api/admin/runners': {
    operationId: 'listRunners',
    summary: 'List remote runners',
    description: 'Administrators only (`instance.manage_members`).',
    tags: ['Administration'],
    responses: {
      200: { description: 'Every runner, by name.', schema: RemoteRunnerList },
    },
  },
  'POST /api/admin/runners': {
    operationId: 'createRunner',
    summary: 'Create a remote runner and its one-time enrolment token',
    description: `The runner is \`pending\` until a machine enrols with the token, which expires (one hour by default) and works once. ${ADMIN_ONLY}`,
    tags: ['Administration'],
    requestBody: { schema: RemoteRunnerCreateRequest },
    responses: {
      201: { description: 'The pending runner and its enrolment token.', schema: RemoteRunnerWithToken },
      400: { description: 'Invalid name, id, kind, labels or token lifetime.' },
      409: { description: 'A runner with this id or name exists; code `RUNNER_EXISTS`.' },
    },
  },
  'GET /api/admin/runners/status': {
    operationId: 'getRunnersStatus',
    summary: 'Runners with their state, limits and counts',
    description: 'Every runner (built-in, operator-defined, remote and provider-backed) with its kind, operating system and architecture, emulation, connection state, last seen, capabilities, inferred, operator-set and effective limit, running and waiting counts, rate and its source, package status, load, provider machines and health; and the runner provider types of installed plugins. Roles that may see instance settings (`instance.manage_settings`). Live changes arrive on the socket as `runner:update` after `subscribe:runners`.',
    tags: ['Administration'],
    responses: { 200: { description: 'The runners.', schema: RunnersStatus } },
  },
  'POST /api/admin/runners/remote': {
    operationId: 'addRemoteRunner',
    summary: 'Add a remote runner and get its join command',
    description: `Creates the pending runner and the runner definition agents name it by, and returns the one-time enrolment token with the join command and its SSH form. ${ADMIN_ONLY}`,
    tags: ['Administration'],
    requestBody: { schema: AddRemoteRunnerRequest },
    responses: {
      201: { description: 'The runner and its join instructions.', schema: AddRemoteRunnerResponse },
      400: { description: 'Invalid name, id, labels or token lifetime.' },
      409: { description: 'A runner with this id or name exists (`RUNNER_EXISTS`), or no instance URL is configured (`RUNNER_INSTANCE_URL_UNSET`).' },
    },
  },
  'POST /api/admin/runners/provider': {
    operationId: 'addProviderRunner',
    summary: 'Add a runner of an installed provider plugin\'s type',
    description: 'Defines a provider-backed runner (kind `plugin`) with the provider\'s settings and its scaling limits; the worker provisions its machines on demand. Administrators only (`instance.manage_members`).',
    tags: ['Administration'],
    requestBody: { schema: AddProviderRunnerRequest },
    responses: {
      201: { description: 'The runner.', schema: RunnerResult },
      400: { description: 'Unknown provider or invalid settings.' },
      409: { description: 'A runner with this id exists; code `RUNNER_EXISTS`.' },
    },
  },
  'PUT /api/admin/runners/:runnerId/limit': {
    operationId: 'setRunnerLimit',
    summary: 'Set a runner\'s operator limit',
    description: 'The effective limit is the lower of this and what the runner infers; it applies to waiting launches at once, and lowering it stops no running run. Built-in runners are configured from the environment (409 `RUNNER_BUILT_IN`). Administrators only (`instance.manage_members`).',
    tags: ['Administration'],
    pathParams: RUNNER_PATH_PARAMS,
    requestBody: { schema: RunnerLimitRequest },
    responses: { 200: { description: 'The runner.', schema: RunnerResult }, 400: { description: 'Invalid limit.' }, 404: { description: 'No such runner.' }, 409: { description: 'A built-in runner.' } },
  },
  'PUT /api/admin/runners/:runnerId/rate': {
    operationId: 'setRunnerRate',
    summary: 'Set a runner\'s compute rate',
    description: 'The runner\'s own rate takes precedence over its provider\'s price and `PROPR_COMPUTE_RATES`. Administrators only (`instance.manage_members`).',
    tags: ['Administration'],
    pathParams: RUNNER_PATH_PARAMS,
    requestBody: { schema: RunnerRateRequest },
    responses: { 200: { description: 'The runner.', schema: RunnerResult }, 400: { description: 'Invalid rate.' }, 404: { description: 'No such runner.' }, 409: { description: 'A built-in runner.' } },
  },
  'PUT /api/admin/runners/:runnerId/settings': {
    operationId: 'setProviderRunnerSettings',
    summary: 'Replace a provider-backed runner\'s settings',
    description: `Replaces the scaling limits and provider settings of a provider-backed runner (kind \`plugin\`), validated as adding the runner validates them; omitted scaling limits take their defaults and omitted provider settings are cleared. The runner keeps its id, so agents listing it need no change. Scaling limits apply at once; lowering \`maxMachines\` starts no new machine above it and destroys no busy one. Machines started with other provider settings (another server type or location) take no new runs, finish the ones they hold and are then retired; new machines use the new settings. A runner whose last machine could not be provisioned is tried again at once with new provider settings. ${ADMIN_ONLY}`,
    tags: ['Administration'],
    pathParams: RUNNER_PATH_PARAMS,
    requestBody: { schema: ProviderRunnerSettingsRequest },
    responses: {
      200: { description: 'The runner, and whether anything changed.', schema: ProviderRunnerSettingsResult },
      400: { description: 'Invalid settings (`INVALID_RUNNER_SETTINGS`), or an attempt to change the plugin or provider.' },
      404: { description: 'No such runner; code `RUNNER_NOT_FOUND`.' },
      409: { description: 'A built-in runner (`RUNNER_BUILT_IN`), a runner that is not provider-backed (`RUNNER_NOT_PROVIDER_BACKED`), its provider plugin is not installed (`UNKNOWN_RUNNER_PROVIDER`), or the settings changed during the request (`RUNNER_SETTINGS_CONFLICT`; reload and retry).' },
    },
  },
  'POST /api/admin/runners/:runnerId/enable': {
    operationId: 'enableRunner',
    summary: 'Enable a runner',
    description: 'Administrators only (`instance.manage_members`).',
    tags: ['Administration'],
    pathParams: RUNNER_PATH_PARAMS,
    responses: { 200: { description: 'The runner.', schema: RunnerResult }, 404: { description: 'No such runner.' }, 409: { description: 'A built-in runner.' } },
  },
  'POST /api/admin/runners/:runnerId/disable': {
    operationId: 'disableRunner',
    summary: 'Disable a runner',
    description: 'A disabled runner refuses new launches; runs of agents that list another runner spill to it. Administrators only (`instance.manage_members`).',
    tags: ['Administration'],
    pathParams: RUNNER_PATH_PARAMS,
    responses: { 200: { description: 'The runner.', schema: RunnerResult }, 404: { description: 'No such runner.' }, 409: { description: 'A built-in runner.' } },
  },
  'POST /api/admin/runners/:runnerId/test': {
    operationId: 'testRunnerConnection',
    summary: 'Test a runner\'s connection',
    description: 'Checks that the runner is connected (remote runners) and reports its capacity. Administrators only (`instance.manage_members`).',
    tags: ['Administration'],
    pathParams: RUNNER_PATH_PARAMS,
    responses: { 200: { description: 'The outcome.', schema: RunnerConnectionTest }, 404: { description: 'No such runner.' } },
  },
  'POST /api/admin/runners/:runnerId/enrolment-token': {
    operationId: 'rotateRunnerEnrolmentToken',
    summary: 'Replace a pending runner\'s enrolment token',
    description: `The previous token stops working. This is how a pending runner whose join token was lost or expired joins (Settings > Runners "New join token", \`propr runner token\`). An enrolled runner keeps its key: revoke it and create a new runner to enrol another machine. ${ADMIN_ONLY}`,
    tags: ['Administration'],
    pathParams: RUNNER_PATH_PARAMS,
    requestBody: { schema: RemoteRunnerTokenRequest, description: 'Optional; `{}` issues a token with the default lifetime.' },
    responses: {
      200: { description: 'The runner, its new enrolment token and the join command with it.', schema: RotatedRunnerEnrolmentToken },
      400: { description: 'Invalid token lifetime.' },
      404: { description: 'No such runner; code `RUNNER_NOT_FOUND`.' },
      409: { description: 'The runner is enrolled (`RUNNER_ALREADY_ENROLLED`) or revoked (`RUNNER_REVOKED`).' },
    },
  },
  'POST /api/admin/runners/:runnerId/revoke': {
    operationId: 'revokeRunner',
    summary: 'Revoke a remote runner',
    description: `Closes the runner's connection, refuses every reconnect and fences its holders in the agent-run admission ledger, so its running executions stop. Revoking again repeats the closing and fencing. ${ADMIN_ONLY}`,
    tags: ['Administration'],
    pathParams: RUNNER_PATH_PARAMS,
    responses: {
      200: { description: 'The runner is revoked.', schema: RemoteRunnerRevocation },
      404: { description: 'No such runner; code `RUNNER_NOT_FOUND`.' },
      503: { description: 'The runner is revoked, but its admission holders could not be fenced; code `RUNNER_FENCE_FAILED`. Revoke again to retry.' },
    },
  },
  'POST /api/admin/runners/:runnerId/release-runs': {
    operationId: 'releaseRevokedRunnerRuns',
    summary: "Release a revoked runner's run slots",
    description: `Revocation fences a runner's running executions but keeps charging them against the instance, alias and runner limits until their removal is confirmed, and a revoked runner can never confirm it. After checking that nothing of those runs is left on the machine (the runner stops and removes them itself once their leases lapse), the operator confirms it here, and the slots are released. Only for a revoked runner. ${ADMIN_ONLY}`,
    tags: ['Administration'],
    pathParams: RUNNER_PATH_PARAMS,
    responses: {
      200: { description: 'The run slots still held by the revoked runner are released.', schema: RemoteRunnerRunsRelease },
      404: { description: 'No such runner; code `RUNNER_NOT_FOUND`.' },
      409: { description: 'The runner is not revoked; code `RUNNER_NOT_REVOKED`. Its own removal confirmations release its runs.' },
      503: { description: 'The admission ledger could not be updated; code `RUNNER_RELEASE_FAILED`. Try again.' },
    },
  },
  'DELETE /api/admin/runners/:runnerId': {
    operationId: 'deleteRunner',
    summary: 'Delete a remote runner',
    description: `An enrolled runner is revoked first. ${ADMIN_ONLY}`,
    tags: ['Administration'],
    pathParams: RUNNER_PATH_PARAMS,
    responses: {
      204: { description: 'The runner is deleted.' },
      404: { description: 'No such runner; code `RUNNER_NOT_FOUND`.' },
      409: { description: 'The runner is revoked but still holds run slots, so it was not deleted; code `RUNNER_RUNS_HELD`. Release them (`POST /api/admin/runners/{runnerId}/release-runs`) once nothing of its runs is left on the machine, then delete it.' },
      503: { description: 'The runner was revoked, but its admission holders could not be fenced or counted, so it was not deleted; code `RUNNER_FENCE_FAILED` or `RUNNER_RELEASE_FAILED`.' },
    },
  },
  'POST /api/runners/enrol': {
    operationId: 'enrolRunner',
    summary: 'Enrol a runner with its one-time token',
    description: 'Called by the runner on first start. The token is compared in constant time and consumed; the public key is stored and from then on is the only key accepted for this runner id. The response carries the instance host key the runner pins. Written to the instance audit log.',
    tags: ['Administration'],
    requestBody: { schema: RemoteRunnerEnrolRequest },
    responses: {
      200: { description: 'The runner is enrolled.', schema: RemoteRunnerEnrolment },
      400: { description: 'The public key is not an Ed25519 key; code `INVALID_RUNNER_PUBLIC_KEY`.' },
      401: { description: 'The token is unknown or already used (`ENROLMENT_TOKEN_INVALID`) or has expired (`ENROLMENT_TOKEN_EXPIRED`).' },
      429: { description: 'Too many requests from this address.' },
    },
  },
  'POST /api/runners/bootstrap': {
    operationId: 'redeemRunnerBootstrap',
    summary: 'Redeem a provisioned machine\'s one-time bootstrap code for its enrolment token',
    description: 'Called by the boot script of a machine a runner provider plugin provisioned, when the provider\'s service can pass the machine only a boot script the guest keeps on disk (cloud-init user data): the script carries this one-time code instead of the enrolment token. The code is spent by the first redemption and expires with the token; the token is answered once, with `Cache-Control: no-store`, and neither is logged.',
    tags: ['Administration'],
    requestBody: { schema: RunnerBootstrapRequest },
    responses: {
      200: { description: 'The enrolment token.', schema: RunnerBootstrap },
      401: { description: 'The code is unknown, already used or expired; code `BOOTSTRAP_CODE_INVALID`.' },
      429: { description: 'Too many requests from this address.' },
    },
  },
};
