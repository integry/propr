import type { PluginPermission, PluginRunnerProviderMode } from './plugins.js';
import type { PluginSettingValues } from './pluginInstallations.js';
import type { RepositoryEvent, RepositoryEventDomain } from './repositoryEvents.js';

/**
 * The plugin handler SDK. A plugin folder may contain `handlers.ts` exporting
 * named async functions `(input, ctx) => result`. `ctx` is the only way a
 * handler touches anything: its settings, a ProPR client limited to the
 * installation's grant and repository limit, outbound HTTP limited to the
 * manifest's `outboundHosts`, a small key-value state store and a structured
 * log. Official plugins run in-process, but only through this interface, so
 * the same plugin can later run out of process.
 *
 * Handlers import nothing from ProPR but `@propr/shared` (these types among
 * them); a lint rule enforces this for `packages/plugins/**`.
 */

/** A handler runs at most this long; a handler still running is reported as a failure. */
export const PLUGIN_HANDLER_TIMEOUT_MS = 30_000;

/** Limits of `ctx.state`, per installation. Values are JSON; sizes are UTF-8 bytes of the serialized value. */
export const PLUGIN_STATE_LIMITS = { keys: 256, keyLength: 200, valueBytes: 16 * 1024, totalBytes: 256 * 1024 } as const;
/** Limits of `ctx.http`. */
export const PLUGIN_HTTP_LIMITS = { requestBytes: 256 * 1024, responseBytes: 1024 * 1024, timeoutMs: 10_000, headers: 64 } as const;
/** Limits of `ctx.log`: lines kept per invocation and characters per message. */
export const PLUGIN_LOG_LIMITS = { lines: 200, messageChars: 2_000, fieldsBytes: 4 * 1024 } as const;
/** Limits of text a handler writes through `ctx.propr`. */
export const PLUGIN_PROPR_LIMITS = { titleChars: 256, bodyChars: 65_536, labelChars: 50, labels: 20, events: 100 } as const;

export type PluginJsonValue = string | number | boolean | null | PluginJsonValue[] | { [key: string]: PluginJsonValue };

/** Why a `ctx` call was refused. Thrown to the handler as a `PluginSdkError`. */
export const PLUGIN_SDK_ERROR_CODES = [
  'permission_denied', 'repository_not_allowed', 'not_found', 'invalid_input',
  'host_not_allowed', 'insecure_url', 'private_address', 'connection_unavailable', 'response_too_large', 'http_failed',
  'state_limit', 'unavailable',
] as const;
export type PluginSdkErrorCode = typeof PLUGIN_SDK_ERROR_CODES[number];
export class PluginSdkError extends Error {
  readonly name = 'PluginSdkError';
  constructor(readonly code: PluginSdkErrorCode, message: string) { super(message); }
}

/** Bounds of a retry delay a handler asks for (`PluginDeliveryError.retryAfterMs`): at least 1 second, at most 6 hours. */
export const PLUGIN_RETRY_AFTER_LIMITS_MS = { min: 1_000, max: 6 * 60 * 60_000 } as const;
/**
 * Thrown by a handler to say how its delivery failed. `retryAfterMs`: the
 * next attempt waits this long instead of the usual schedule (a service's
 * `Retry-After`), bounded by `PLUGIN_RETRY_AFTER_LIMITS_MS`; the attempt still
 * counts. `permanent`: retrying cannot help (the service refused the request),
 * so the delivery is marked failed at once. Any other error is retried on the
 * usual schedule. The message is shown in Activity, redacted.
 */
export class PluginDeliveryError extends Error {
  readonly name = 'PluginDeliveryError';
  readonly retryAfterMs?: number;
  readonly permanent: boolean;
  constructor(message: string, options: { retryAfterMs?: number | null; permanent?: boolean } = {}) {
    super(message);
    this.permanent = options.permanent === true;
    if (!this.permanent && typeof options.retryAfterMs === 'number' && Number.isFinite(options.retryAfterMs)) this.retryAfterMs = clampPluginRetryAfter(options.retryAfterMs);
  }
}
/** A retry delay within `PLUGIN_RETRY_AFTER_LIMITS_MS`. */
export const clampPluginRetryAfter = (ms: number): number => Math.min(PLUGIN_RETRY_AFTER_LIMITS_MS.max, Math.max(PLUGIN_RETRY_AFTER_LIMITS_MS.min, Math.round(ms)));
/**
 * An HTTP `Retry-After` value as milliseconds from `now`: delay-seconds
 * (`120`) or an HTTP date. Null when absent or unreadable; a date in the past
 * is 0.
 */
export function parsePluginRetryAfter(value: string | null | undefined, now: number = Date.now()): number | null {
  const text = value?.trim();
  if (!text) return null;
  if (/^\d{1,10}$/.test(text)) return Number(text) * 1000;
  if (!/^[A-Za-z]{3},/.test(text)) return null;
  const at = Date.parse(text);
  return Number.isFinite(at) ? Math.max(0, at - now) : null;
}

/** The ProPR operations `ctx.propr` offers and the permission each needs. */
export const PLUGIN_PROPR_OPERATIONS = {
  getPullRequest: 'pull_requests.read',
  getIssue: 'issues.read',
  getTask: 'tasks.read',
  getLinkedWork: 'tasks.read',
  followUpLinkedWork: 'tasks.followup',
  listEvents: 'events.read',
  createIssue: 'issues.create',
  createTask: 'tasks.create',
  commentOnPullRequest: 'pull_requests.comment',
  commentOnIssue: 'issues.comment',
  addLabel: 'labels.write',
  removeLabel: 'labels.write',
} as const satisfies Record<string, PluginPermission>;
export type PluginProprOperation = keyof typeof PLUGIN_PROPR_OPERATIONS;

export interface PluginIssueSummary {
  repository: string; number: number; title: string; state: 'open' | 'closed'; url: string;
  labels: string[]; author: string | null; createdAt: string; updatedAt: string;
}
export interface PluginPullRequestSummary extends PluginIssueSummary {
  draft: boolean; merged: boolean; headRef: string; baseRef: string; headSha: string;
}
export interface PluginTaskSummary {
  taskId: string; repository: string; kind: string; issueNumber: number | null; prNumber: number | null;
  state: string | null; model: string | null; createdAt: string;
}
export type PluginLinkedWorkKind = 'issue' | 'pull_request';
/** No raw task data, logs, branch names or provider credentials leave the status boundary. */
export interface PluginLinkedWorkStatus { state: 'open' | 'closed' | 'queued' | 'active' | 'completed' | 'failed' | 'cancelled' | 'none' | 'ambiguous' }
export interface PluginLinkedFollowupResult { state: 'queued' | 'recorded' | 'duplicate' | 'unavailable' | 'ambiguous' | 'unknown' }
export interface PluginCreatedIssue { repository: string; number: number; url: string }
export interface PluginCreatedTask { repository: string; issueNumber: number; jobId: string }
export interface PluginCreatedComment { repository: string; number: number; id: number; url: string }
export interface PluginListEventsInput { repository: string; afterSeq?: number; domains?: RepositoryEventDomain[]; limit?: number }

/**
 * ProPR, as far as this installation may see and change it. Every call is
 * checked against the granted permissions and the repository limit and is
 * recorded with the plugin as the actor; a refused call throws a
 * `PluginSdkError` and is logged.
 */
export interface PluginProprClient {
  getPullRequest(repository: string, number: number): Promise<PluginPullRequestSummary>;
  getIssue(repository: string, number: number): Promise<PluginIssueSummary>;
  getTask(taskId: string): Promise<PluginTaskSummary>;
  /** Safe status for an exact, previously linked issue or pull request. */
  getLinkedWork(repository: string, kind: PluginLinkedWorkKind, number: number): Promise<PluginLinkedWorkStatus>;
  /** Ordinary prose only. A source comment creates at most one follow-up per installation. */
  followUpLinkedWork(repository: string, kind: PluginLinkedWorkKind, number: number, body: string, sourceId: string): Promise<PluginLinkedFollowupResult>;
  listEvents(input: PluginListEventsInput): Promise<RepositoryEvent[]>;
  createIssue(repository: string, issue: { title: string; body?: string; labels?: string[] }): Promise<PluginCreatedIssue>;
  /** Start an ordinary one-shot task for an issue. Handlers never interact with a running task. */
  createTask(repository: string, issueNumber: number): Promise<PluginCreatedTask>;
  commentOnPullRequest(repository: string, number: number, body: string): Promise<PluginCreatedComment>;
  commentOnIssue(repository: string, number: number, body: string): Promise<PluginCreatedComment>;
  addLabel(repository: string, number: number, label: string): Promise<void>;
  removeLabel(repository: string, number: number, label: string): Promise<void>;
}

export interface PluginHttpRequestInit {
  method?: 'GET' | 'HEAD' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  headers?: Record<string, string>;
  /** A text body; use `json` for a JSON body. */
  body?: string;
  json?: PluginJsonValue;
  /** Sign the request with the `signing_secret` connection given to `ctx.http`; required with one, refused without. */
  signature?: PluginHttpSignature;
}
/**
 * How ProPR signs an outbound request with a `signing_secret` connection: it
 * sets `header` to `prefix` followed by the lower-case hex HMAC-SHA256, keyed
 * with the secret, of the body bytes as sent. With `timestampHeader` (a header
 * the handler sets), the signed bytes are that header's value, a `.` and the
 * body. The handler never sees the secret.
 */
export interface PluginHttpSignature {
  header: string;
  /** Printable ASCII before the hex digest, such as `sha256=`; at most 32 characters. */
  prefix?: string;
  timestampHeader?: string;
}
/** A buffered response. Redirects are not followed; the connection's credential never appears in it. */
export interface PluginHttpResponse {
  status: number; ok: boolean; url: string;
  headers: Record<string, string>;
  text(): Promise<string>;
  json<T = unknown>(): Promise<T>;
}
/** `fetch`-like outbound HTTPS, limited to the manifest's `outboundHosts` and the hosts of its `outboundHostsFromSettings` URLs. */
export type PluginHttpFetch = (url: string, init?: PluginHttpRequestInit) => Promise<PluginHttpResponse>;

/** A bounded atomic pair update changes two distinct keys. Undefined keeps a key unchanged. */
export type PluginStateChange = { kind: 'set'; value: PluginJsonValue } | { kind: 'delete' } | undefined;
export type PluginStatePair = readonly [PluginJsonValue | undefined, PluginJsonValue | undefined];
export type PluginStatePairChanges = readonly [PluginStateChange, PluginStateChange];

/** Runtime check for handlers written in JavaScript as well as TypeScript. */
export function checkedPluginStatePairChanges(value: unknown): PluginStatePairChanges | undefined {
  if (value === undefined) return undefined;
  // Refuse asynchronous callbacks without leaking a rejected promise into the process.
  if (value instanceof Promise) void value.catch(() => undefined);
  if (!Array.isArray(value) || value.length !== 2 || !value.every(change => change === undefined ||
    (change && typeof change === 'object' && Object.getPrototypeOf(change) === Object.prototype &&
      ((change.kind === 'delete' && Object.keys(change).length === 1) ||
       (change.kind === 'set' && Object.hasOwn(change, 'value') && Object.keys(change).length === 2))))) {
    throw new PluginSdkError('invalid_input', 'A pair update returns two explicit set/delete changes or undefined; it must not await anything');
  }
  return value as unknown as PluginStatePairChanges;
}

/** A small key-value store scoped to the installation; deleted on uninstall. */
export interface PluginStateStore {
  get<T extends PluginJsonValue = PluginJsonValue>(key: string): Promise<T | undefined>;
  set(key: string, value: PluginJsonValue): Promise<void>;
  delete(key: string): Promise<boolean>;
  /**
   * Read and replace one key atomically: no other `update` of the same
   * installation's state, in this process or another, runs between the read
   * and the write. `change` gets the current value (`undefined` when none)
   * and returns the value to store, or `undefined` to leave it as it is; it
   * must not await anything. The write has the limits of `set`. Resolves to
   * the value stored afterwards.
   */
  update(key: string, change: (current: PluginJsonValue | undefined) => PluginJsonValue | undefined): Promise<PluginJsonValue | undefined>;
  /** Read two distinct keys and apply at most two explicit changes in one installation-scoped transaction.
   * The callback is synchronous. Deletes and writes all commit or roll back together under the same state limits. */
  updatePair(keys: readonly [string,string], change: (current: PluginStatePair) => PluginStatePairChanges | undefined): Promise<void>;
  /** Keys in order, optionally only those starting with `prefix`. */
  keys(prefix?: string): Promise<string[]>;
}

export type PluginLogLevel = 'debug' | 'info' | 'warn' | 'error';
export interface PluginLogLine { level: PluginLogLevel; message: string; fields?: Record<string, PluginJsonValue>; at: number }
export type PluginLogger = Record<PluginLogLevel, (message: string, fields?: Record<string, unknown>) => void>;

export interface PluginContext {
  pluginId: string;
  /** The validated settings of the installation. */
  settings: PluginSettingValues;
  /** Repositories (`owner/repo`) the installation is limited to; `null` for all. */
  repositories: string[] | null;
  propr: PluginProprClient;
  /**
   * Outbound HTTP. With a `token` connection name, its credential is injected
   * as `Authorization: Bearer` (or as the whole `Authorization` value, for a
   * connection with `authorization: raw`); with a `signing_secret` connection name, each
   * request must have a `signature` and ProPR signs it.
   */
  http(connection?: string): PluginHttpFetch;
  state: PluginStateStore;
  log: PluginLogger;
  /** Aborted when the handler runs past its time limit. */
  signal: AbortSignal;
}

/** Handler input envelopes. The dispatcher, webhook route and commands each build one. */
/**
 * A journal event delivered to a subscribed handler. Delivery is at least
 * once: `deliveryId` is the same on every attempt (and after a worker
 * restart), so a handler with side effects can de-duplicate on it. `attempt`
 * counts from 1. `manual` is true on the attempt an administrator's Retry of
 * the failed delivery gives (after they fixed what failed it), and absent on
 * the dispatcher's own attempts.
 */
export interface PluginEventInput { kind: 'event'; event: RepositoryEvent; deliveryId: string; attempt: number; manual?: boolean }
/**
 * A verified inbound webhook request delivered to its handler. `headers` are
 * the request's headers (lower-case names) without the verification headers,
 * cookies and authorization; `body` is the raw body as text. Neither is
 * stored by ProPR. `deliveryId` is the same on every attempt: the sender's
 * delivery id when the webhook declares `deliveryIdHeader`, otherwise one ProPR
 * assigns. `attempt` counts from 1.
 */
export interface PluginWebhookInput { kind: 'webhook'; webhook: string; headers: Record<string, string>; body: string; receivedAt: number; deliveryId: string; attempt: number }
/**
 * A `handler` slash command: the comment's repository (`owner/repo`), the
 * issue or pull request `number` it was posted on (`target`), the commenter's
 * login (`actor`) and the rest of the command line (`args`), which is
 * untrusted text. `deliveryId` is the same on every attempt: `cmd-issue-<id>`
 * for an issue comment (on an issue or a pull request's conversation),
 * `cmd-review-<id>` for a pull request review comment; the two kinds are
 * numbered separately, so `commentId` alone may name either. `attempt` counts
 * from 1.
 */
export interface PluginCommandInput {
  kind: 'command'; command: string; args: string; repository: string; number: number; target: 'issue' | 'pull_request';
  actor: string; commentId: number; deliveryId: string; attempt: number;
}
export interface PluginInvokeInput { kind: 'invoke'; payload: PluginJsonValue }
/**
 * The configure form asks for a setting's choices: `setting` is the key of a
 * setting whose `optionsFrom` names this handler. It runs whether or not the
 * plugin is enabled, with `ctx.http` and `ctx.state` but no `ctx.propr`
 * permission, and returns `PluginSettingOptions`. A failure (the connection is
 * not set yet) is shown next to the field, so its message should say what to
 * do. Only an administrator can ask.
 */
export interface PluginSettingOptionsInput { kind: 'setting_options'; setting: string }
/** One runner of the plugin's runner providers, as an administrator configured it: what a connection check may need (the Fly app a deploy token belongs to). */
export interface PluginConnectionCheckRunner { runner: string; provider: string; settings: PluginRunnerSettings }
/**
 * An administrator is saving a new value of the `token` connection
 * `connection`, whose manifest entry names this handler in `check`. The new
 * value is not stored yet: `ctx.http(connection)` sends it, and only for the
 * length of this run. Make one cheap, read-only request that proves the
 * service accepts it, and return `PluginConnectionCheckResult`.
 *
 * It runs whether or not the plugin is enabled, with `ctx.http` and
 * `ctx.state` but no `ctx.propr` permission, within
 * `PLUGIN_CONNECTION_CHECK_TIMEOUT_MS`. `runners` lists the plugin's
 * configured runners (runner providers only; empty otherwise), for a
 * credential scoped to something a runner setting names.
 */
export interface PluginConnectionCheckInput { kind: 'connection_check'; connection: string; runners: PluginConnectionCheckRunner[] }
/** A runner provider's settings as the administrator chose them for one runner: flat scalars. */
export type PluginRunnerSettings = Record<string, string | number | boolean>;
/**
 * Start one machine, container or sandbox that runs the ProPR runner and joins
 * this instance. Core calls it when runs wait for the runner and it is under
 * its maximum.
 *
 * `provisioningId` is generated by core and is the same on every attempt
 * (and after a worker restart): use it as the service's idempotency key or
 * machine name, so a retried call never creates a second machine. Tag the
 * machine with `tags` so `list` can tell which machines this instance owns.
 *
 * `enrolmentToken` and `instanceUrl` are secret inputs: pass them (or
 * `environment`, which carries them as `PROPR_RUNNER_URL` and
 * `PROPR_RUNNER_TOKEN`) to the machine's boot script or the container's
 * environment and nowhere else. They are redacted from the handler's logs,
 * errors and result, and `ctx.state` refuses any value containing them.
 *
 * Return the provider's machine id at once; the machine may still be
 * starting. It is ready when its runner joins, not when the handler returns.
 */
export interface PluginRunnerProvisionInput {
  kind: 'runner_provision'; provider: string; mode: PluginRunnerProviderMode;
  provisioningId: string; runner: string; settings: PluginRunnerSettings;
  enrolmentToken: string; instanceUrl: string;
  /** The runner's environment: `PROPR_RUNNER_URL`, `PROPR_RUNNER_TOKEN` and, for `ephemeral`, `PROPR_RUNNER_EPHEMERAL=1`. */
  environment: Record<string, string>;
  /** Tags (labels, metadata) to put on the machine: `list` reports them back. */
  tags: PluginRunnerTags;
  attempt: number;
  /**
   * A one-time bootstrap handoff of the enrolment token, for a service that
   * can pass a machine only a boot script the guest keeps (cloud-init user
   * data): put `url` and `code` in the boot script instead of the token, and
   * have it `POST {"code": "<code>"}` to `url` for `{"token": "<token>"}`,
   * keeping the token in memory. The code works once and expires with the
   * token. `code` is a secret input like the token. Absent when the instance
   * offers no handoff.
   */
  bootstrap?: PluginRunnerBootstrap;
}
/** Where and with what a machine redeems its enrolment token once (`POST /api/runners/bootstrap`). */
export interface PluginRunnerBootstrap { url: string; code: string }
/** What identifies a machine as provisioned by this instance: the service's labels or metadata on it. */
export interface PluginRunnerTags { [key: string]: string; 'propr-instance': string; 'propr-provisioning-id': string; 'propr-runner': string }
/** `starting`: provisioned, the runner has not joined yet; `running`; `failed`: will not come up; `gone`: no longer exists. */
export const PLUGIN_RUNNER_MACHINE_STATES = ['starting', 'running', 'failed', 'gone'] as const;
export type PluginRunnerMachineState = typeof PLUGIN_RUNNER_MACHINE_STATES[number];
export type PluginRunnerProvisionResult = { machineId: string; state?: 'starting' | 'running' }
/** The state of one machine on the service. */
export interface PluginRunnerStatusInput { kind: 'runner_status'; provider: string; provisioningId: string; machineId: string; settings: PluginRunnerSettings }
export type PluginRunnerStatusResult = { state: PluginRunnerMachineState; detail?: string }
/**
 * Stop and delete one machine. Called when a host machine has been idle past
 * the runner's idle time, an ephemeral run ended, the runner did not join in
 * time, the runner was revoked, or `list` found a machine this instance no
 * longer tracks. Must succeed for a machine that is already gone. A failure
 * is retried and shown to the operator: a machine not destroyed keeps costing.
 * `machineId` is null when `provision` never returned one: find the machine
 * by `provisioningId`.
 */
export interface PluginRunnerDestroyInput { kind: 'runner_destroy'; provider: string; provisioningId: string; machineId: string | null; settings: PluginRunnerSettings; attempt: number }
/** Optional positive evidence from the provider, never merely an accepted delete request. */
export type PluginRunnerDestroyReceipt = { removedMachineId: string; provisioningId: string };
/**
 * Everything the provider has provisioned for this instance (`instance` is the
 * `propr-instance` tag): the machines whose tags carry it, with their
 * provisioning ids. Core destroys those it no longer tracks, and never one
 * whose tags do not name this instance.
 */
export interface PluginRunnerListInput { kind: 'runner_list'; provider: string; instance: string; settings: PluginRunnerSettings }
export type PluginRunnerListedMachine = { machineId: string; tags: Record<string, string>; state?: PluginRunnerMachineState }
export type PluginRunnerListResult = { machines: PluginRunnerListedMachine[] }
/** The rate of a machine `size` in `region`, from the service's price API. Return null when it has none. */
export interface PluginRunnerPriceInput { kind: 'runner_price'; provider: string; size: string; region?: string }
export type PluginRunnerPriceResult = { perHourUsd?: number; perCpuSecondUsd?: number; perGiBHourUsd?: number }
export type PluginRunnerProviderInput = PluginRunnerProvisionInput | PluginRunnerStatusInput | PluginRunnerDestroyInput | PluginRunnerListInput | PluginRunnerPriceInput;

export type PluginHandlerInput = PluginEventInput | PluginWebhookInput | PluginCommandInput | PluginInvokeInput | PluginSettingOptionsInput | PluginRunnerProviderInput | PluginConnectionCheckInput;

/** A connection check runs at most this long: the administrator's save waits for it. Past it, the value is saved unverified. */
export const PLUGIN_CONNECTION_CHECK_TIMEOUT_MS = 10_000;
/** Characters of a connection check's reason kept. */
export const PLUGIN_CONNECTION_CHECK_REASON_CHARS = 300;
/**
 * What a connection check returns.
 *
 * - `verified`: the service accepted the credential.
 * - `refused`: the service clearly rejected it (HTTP 401 or 403, a revoked or
 *   under-privileged token). ProPR refuses the save with `reason`, which
 *   should say what to do ("set a token with read and write access").
 * - `unverified`: the check could not tell (the service is unreachable, or
 *   there is nothing to check the credential against yet). ProPR saves the
 *   value and shows `reason` as a warning.
 *
 * A check that throws or runs out of time counts as `unverified`: a network
 * blip never blocks saving a credential.
 */
export type PluginConnectionCheckResult =
  | { status: 'verified'; reason?: string }
  | { status: 'refused'; reason: string }
  | { status: 'unverified'; reason: string };

const SETTING_OPTIONS = { options: 250, valueChars: 500, labelChars: 200 } as const;
/**
 * Limits of the choices an `optionsFrom` handler returns. `resultBytes`: the
 * size of its serialized result, room for every choice at its limits even
 * with each character JSON-escaped (6 bytes), so any result within the other
 * limits fits; a handler's other results are held to a much smaller size.
 */
export const PLUGIN_SETTING_OPTIONS_LIMITS = {
  ...SETTING_OPTIONS,
  resultBytes: SETTING_OPTIONS.options * ((SETTING_OPTIONS.valueChars + SETTING_OPTIONS.labelChars) * 6 + 32) + 16,
} as const;
/** One choice of a select: the value saved and the label shown. */
export interface PluginSettingOption { [key: string]: PluginJsonValue; value: string; label: string }
/** What an `optionsFrom` handler returns. */
export interface PluginSettingOptions { [key: string]: PluginJsonValue; options: PluginSettingOption[] }

/** A handler returns nothing or a small JSON result. */
export type PluginHandlerResultValue = PluginJsonValue | void;
export type PluginHandler<I extends PluginHandlerInput = PluginHandlerInput, R extends PluginHandlerResultValue = PluginHandlerResultValue> = (input: I, ctx: PluginContext) => Promise<R>;
export type PluginHandlerModule = Record<string, PluginHandler>;
/** Declare a handler with typed input; identity at runtime. */
export const definePluginHandler = <I extends PluginHandlerInput, R extends PluginHandlerResultValue = void>(handler: PluginHandler<I, R>): PluginHandler<I, R> => handler;

/** What a webhook's `respond` function receives: the verified request, frozen. It gets no `ctx`. */
export interface PluginWebhookRequest { webhook: string; headers: Readonly<Record<string, string>>; body: string; receivedAt: number }
/** A synchronous answer: sent as the response, and the handler does not run. */
export interface PluginWebhookResponse {
  /** 200 by default; a 2xx status. */
  status?: number;
  /** `text/plain` by default; `application/json` for a JSON body. */
  contentType?: 'text/plain' | 'application/json';
  /** At most `PLUGIN_WEBHOOK_LIMITS.responseBytes`. */
  body: string;
}
/**
 * A webhook's `respond` function: a pure, synchronous function of the
 * request, for services that require an immediate challenge echo (Slack's
 * `url_verification`). Return a response to answer with it (the handler does
 * not run), or null to deliver the request to the handler as usual.
 */
export type PluginWebhookResponder = (request: PluginWebhookRequest) => PluginWebhookResponse | null | undefined;
/** Declare a webhook `respond` function; identity at runtime. */
export const definePluginWebhookResponder = (responder: PluginWebhookResponder): PluginWebhookResponder => responder;
/** Limits of inbound webhooks: the raw body size, the response a `respond` function may give, the delivery id length and Slack's timestamp tolerance. */
export const PLUGIN_WEBHOOK_LIMITS = { bodyBytes: 256 * 1024, responseBytes: 4 * 1024, deliveryIdChars: 200, timestampToleranceSeconds: 5 * 60, pending: 1_000 } as const;

/** What `runPluginHandler` returns; it never throws. */
export interface PluginHandlerRun {
  outcome: 'succeeded' | 'failed';
  /** The handler ran past `PLUGIN_HANDLER_TIMEOUT_MS`. */
  timedOut: boolean;
  durationMs: number;
  /** Redacted; null when the handler succeeded. */
  error: string | null;
  logs: PluginLogLine[];
  /** The handler's result, redacted, when it succeeded and returned one. */
  result?: PluginJsonValue;
  /** The handler failed with a `PluginDeliveryError` asking to retry after this long. */
  retryAfterMs?: number;
  /** The handler failed with a permanent `PluginDeliveryError`: not retried. */
  permanent?: boolean;
}

/**
 * The choices an `optionsFrom` handler returned, checked: at most
 * `PLUGIN_SETTING_OPTIONS_LIMITS.options`, each with a non-empty string value
 * and label within their limits, each value once (the first wins). Null when
 * the result is not `{ options: [...] }`.
 */
export function parsePluginSettingOptions(value: unknown): PluginSettingOption[] | null {
  const options = value && typeof value === 'object' && !Array.isArray(value) ? (value as { options?: unknown }).options : undefined;
  if (!Array.isArray(options)) return null;
  const seen = new Set<string>();
  const parsed: PluginSettingOption[] = [];
  for (const option of options) {
    const { value: optionValue, label } = (option && typeof option === 'object' ? option : {}) as { value?: unknown; label?: unknown };
    if (typeof optionValue !== 'string' || !optionValue || optionValue.length > PLUGIN_SETTING_OPTIONS_LIMITS.valueChars) return null;
    if (typeof label !== 'string' || !label.trim()) return null;
    if (seen.has(optionValue)) continue;
    seen.add(optionValue);
    parsed.push({ value: optionValue, label: label.trim().slice(0, PLUGIN_SETTING_OPTIONS_LIMITS.labelChars) });
    if (parsed.length === PLUGIN_SETTING_OPTIONS_LIMITS.options) break;
  }
  return parsed;
}


/**
 * A connection check's result, checked: a known status and, for `refused` and
 * `unverified`, a non-empty reason (one line, cut to
 * `PLUGIN_CONNECTION_CHECK_REASON_CHARS`). Null when it is neither.
 */
export function parsePluginConnectionCheckResult(value: unknown): PluginConnectionCheckResult | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const { status, reason } = value as { status?: unknown; reason?: unknown };
  const text = typeof reason === 'string' ? reason.replace(/\s+/g, ' ').trim().slice(0, PLUGIN_CONNECTION_CHECK_REASON_CHARS) : '';
  if (status === 'verified') return text ? { status, reason: text } : { status };
  if ((status === 'refused' || status === 'unverified') && text) return { status, reason: text };
  return null;
}

const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const MACHINE_ID = /^[\x21-\x7e]{1,200}$/;
/** A `provision` result: a provider machine id (printable, at most 200 characters). Null when the result has none. */
export function parsePluginRunnerProvisionResult(value: unknown): { machineId: string; state: 'starting' | 'running' } | null {
  if (!isRecord(value) || typeof value.machineId !== 'string' || !MACHINE_ID.test(value.machineId)) return null;
  return { machineId: value.machineId, state: value.state === 'running' ? 'running' : 'starting' };
}
/** A `status` result's state, or null. */
export function parsePluginRunnerStatusResult(value: unknown): { state: PluginRunnerMachineState; detail?: string } | null {
  if (!isRecord(value) || !(PLUGIN_RUNNER_MACHINE_STATES as readonly unknown[]).includes(value.state)) return null;
  return { state: value.state as PluginRunnerMachineState, ...(typeof value.detail === 'string' && value.detail ? { detail: value.detail.slice(0, 500) } : {}) };
}
/** A `list` result's machines (each with a machine id and string tags), or null. */
export function parsePluginRunnerListResult(value: unknown): PluginRunnerListedMachine[] | null {
  if (!isRecord(value) || !Array.isArray(value.machines)) return null;
  const machines: PluginRunnerListedMachine[] = [];
  for (const entry of value.machines) {
    if (!isRecord(entry) || typeof entry.machineId !== 'string' || !MACHINE_ID.test(entry.machineId) || !isRecord(entry.tags)) return null;
    const tags = Object.fromEntries(Object.entries(entry.tags).filter((pair): pair is [string, string] => typeof pair[1] === 'string'));
    const state = (PLUGIN_RUNNER_MACHINE_STATES as readonly unknown[]).includes(entry.state) ? entry.state as PluginRunnerMachineState : undefined;
    machines.push({ machineId: entry.machineId, tags, ...(state ? { state } : {}) });
  }
  return machines;
}
/** A `price` result: non-negative finite rates, at least one; null when the provider has none. */
export function parsePluginRunnerPriceResult(value: unknown): { perHourUsd?: number; perCpuSecondUsd?: number; perGiBHourUsd?: number } | null {
  if (!isRecord(value)) return null;
  const rate: { perHourUsd?: number; perCpuSecondUsd?: number; perGiBHourUsd?: number } = {};
  for (const key of ['perHourUsd', 'perCpuSecondUsd', 'perGiBHourUsd'] as const) {
    const amount = value[key];
    if (amount === undefined || amount === null) continue;
    if (typeof amount !== 'number' || !Number.isFinite(amount) || amount < 0) return null;
    rate[key] = amount;
  }
  return Object.keys(rate).length ? rate : null;
}
