import {
  PluginDeliveryError, PluginSdkError, parsePluginRetryAfter,
  type PluginConnectionCheckResult, type PluginContext, type PluginHttpRequestInit, type PluginHttpResponse, type PluginJsonValue,
} from '@propr/shared';

/**
 * JSON requests of the official runner provider plugins (`hetzner-cloud`,
 * `fly-machines`) to their service's API, through `ctx.http(<token connection>)`:
 * ProPR adds the API token, and only the hosts in the manifest's
 * `outboundHosts` are reachable. Error messages name the service, the HTTP
 * status and the service's coded reason only, never a request body: a
 * `provision` request carries the machine's boot secrets.
 */

/** `ctx.http` refusals that are configuration problems: retrying cannot help. */
const PERMANENT_SDK_CODES = new Set(['host_not_allowed', 'insecure_url', 'private_address', 'invalid_input', 'permission_denied']);

export interface ProviderService {
  /** The service's name in messages. */
  name: string;
  /** The token connection's name. */
  connection: string;
  /** What to do when the connection is not set. */
  notConnected: string;
  /** The service's coded reason in an error body (`error.code`), if any. */
  reason?(body: unknown): string | null;
  /** What a 401 or 403 means for this service's token and how to fix it; a generic hint otherwise. */
  refused?(status: number): string;
}

export interface ProviderResponse<T> { status: number; body: T | null }

/** A refusal from the service, with its HTTP status and coded reason. */
export class ProviderApiError extends PluginDeliveryError {
  /** The service's own coded reason (`error.code`), alone. */
  readonly code: string | null;
  constructor(readonly service: string, readonly status: number, readonly reason: string | null, options: { permanent?: boolean; retryAfterMs?: number | null; code?: string | null } = {}) {
    super(`${service} answered HTTP ${status}${reason ? ` (${reason})` : ''}`, options);
    this.code = options.code ?? null;
  }
}

const codeOf = (value: unknown): string | null => (typeof value === 'string' && /^[A-Za-z0-9_.-]{1,64}$/.test(value) ? value : null);

/**
 * One request. Answers 2xx and the `accept`ed statuses (a 404 of a machine
 * that is already gone); throws `ProviderApiError` for other answers
 * (permanent for 4xx other than 408, 409 and 429) and `PluginDeliveryError`
 * when the service cannot be reached or the connection is not set.
 */
export async function providerRequest<T>(ctx: PluginContext, service: ProviderService, url: string, init: PluginHttpRequestInit = {}, accept: readonly number[] = []): Promise<ProviderResponse<T>> {
  let response: PluginHttpResponse; let status: number; let retryAfter: string | undefined; let text: string;
  try {
    response = await ctx.http(service.connection)(url, { ...init, headers: { accept: 'application/json', ...(init.json !== undefined ? { 'content-type': 'application/json' } : {}), ...init.headers } });
    status = response.status; retryAfter = response.headers['retry-after'];
    text = (await response.text()).slice(0, 2_000_000);
  } catch (error) {
    const sdk = error instanceof PluginSdkError ? error : null;
    if (sdk?.code === 'connection_unavailable') throw new PluginDeliveryError(service.notConnected, { permanent: true });
    if (sdk && PERMANENT_SDK_CODES.has(sdk.code)) throw new PluginDeliveryError(`The ${service.name} API request was refused: ${sdk.message}`, { permanent: true });
    throw new PluginDeliveryError(`${service.name} could not be reached: ${sdk ? sdk.code : 'the request failed'}`);
  }
  let body: unknown = null;
  if (text) {
    try { body = JSON.parse(text); } catch { body = null; }
  }
  if ((status >= 200 && status < 300) || accept.includes(status)) return { status, body: body as T | null };
  const reason = codeOf(service.reason?.(body));
  // The service's own code (Hetzner: `forbidden` for a Read-only token) is kept, but never
  // replaces the step that fixes it.
  const refused = service.refused?.(status) ?? 'the API token was refused; set a token with read and write access under Connections';
  if (status === 401 || status === 403) {
    const error = new ProviderApiError(service.name, status, reason ? `${reason}: ${refused}` : refused, { permanent: true, code: reason });
    // The response object has no credential. Core matches its identity to the private request binding.
    Object.defineProperty(error, 'cause', { value: response });
    throw error;
  }
  const transient = status >= 500 || status === 408 || status === 409 || status === 429;
  throw new ProviderApiError(service.name, status, reason, { permanent: !transient, retryAfterMs: parsePluginRetryAfter(retryAfter), code: reason });
}

/**
 * A connection check (`PluginConnectionCheckInput`) made of one read-only
 * request with the token being saved: `verified` when the service answers
 * 2xx, `refused` with `refusal(status, code)` when it rejects the token
 * (401 or 403), and `unverified` when it cannot be reached or answers
 * anything else: an outage must not block saving a token.
 */
export async function checkProviderToken(
  ctx: PluginContext, service: ProviderService, url: string, refusal: (status: number, code: string | null) => string,
): Promise<PluginConnectionCheckResult> {
  try {
    await providerRequest(ctx, service, url);
    return { status: 'verified' };
  } catch (error) {
    if (error instanceof ProviderApiError && (error.status === 401 || error.status === 403)) return { status: 'refused', reason: refusal(error.status, error.code) };
    return { status: 'unverified', reason: error instanceof Error && error.message ? error.message : `${service.name} could not be reached` };
  }
}

/** A JSON object, or null. */
export const record = (value: unknown): Record<string, PluginJsonValue> | null =>
  (value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, PluginJsonValue> : null);

/** A runner setting as a trimmed string, or the fallback. */
export const settingText = (settings: Record<string, string | number | boolean>, key: string, fallback = ''): string => {
  const value = settings[key];
  return typeof value === 'string' && value.trim() ? value.trim() : typeof value === 'number' ? String(value) : fallback;
};
