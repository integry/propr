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

const RemoteRunnerTokenRequest = component('RemoteRunnerTokenRequest', z.object({ expiresInSeconds }).strict(), 'Issue a new enrolment token.');

const RemoteRunnerRevocation = component('RemoteRunnerRevocation', z.object({
  runner: RemoteRunner,
  closedConnections: z.number().int().describe('Live connections of the runner this API process closed.'),
  fencedHolders: z.number().int().describe('Admission ledger holders on this runner that were fenced.'),
}), 'Result of revoking a runner.');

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
  'POST /api/admin/runners/:runnerId/enrolment-token': {
    operationId: 'rotateRunnerEnrolmentToken',
    summary: 'Replace a pending runner\'s enrolment token',
    description: `The previous token stops working. An enrolled runner keeps its key: revoke it and create a new runner to enrol another machine. ${ADMIN_ONLY}`,
    tags: ['Administration'],
    pathParams: RUNNER_PATH_PARAMS,
    requestBody: { schema: RemoteRunnerTokenRequest, description: 'Optional; `{}` issues a token with the default lifetime.' },
    responses: {
      200: { description: 'The runner and its new enrolment token.', schema: RemoteRunnerWithToken },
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
  'DELETE /api/admin/runners/:runnerId': {
    operationId: 'deleteRunner',
    summary: 'Delete a remote runner',
    description: `An enrolled runner is revoked first. ${ADMIN_ONLY}`,
    tags: ['Administration'],
    pathParams: RUNNER_PATH_PARAMS,
    responses: {
      204: { description: 'The runner is deleted.' },
      404: { description: 'No such runner; code `RUNNER_NOT_FOUND`.' },
      503: { description: 'The runner was revoked, but its admission holders could not be fenced, so it was not deleted; code `RUNNER_FENCE_FAILED`.' },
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
