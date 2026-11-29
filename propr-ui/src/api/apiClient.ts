import { DEMO_MODE_READ_ONLY_CODE, DESKTOP_TRANSPORT_SCOPE_HEADER } from '@propr/shared';
import { normalizeApiBaseUrl, ProprClient, ProprClientError } from '@propr/client';
import type { DesktopBridge } from '../../../apps/desktop/src/shared/contract';
import { getRuntimeApiBaseUrlState, pathWithActiveHostedTunnelFlow } from '../config/runtimeConfig';
import { currentUiPathname, isDesktopRuntime, navigateToUiPath } from '../config/runtimeMode';
import { DESKTOP_ACCESS_INVALID_EVENT, DESKTOP_GITHUB_AUTHORIZATION_REQUIRED_EVENT, GITHUB_REAUTH_REASON_MESSAGES, knownGitHubReauthReason } from '../desktop/types';
import { reportGitHubTokenRefreshError } from './githubTokenRefresh';
import { demoModeUnavailableResponse } from './demoModeRequestGate';

export interface DesktopConnectionScope {
  bridge: DesktopBridge;
  profileId: string;
  transportScope: string;
}

let desktopConnectionScope: DesktopConnectionScope | null = null;
let desktopScopeController = new AbortController();
let authenticatedApiReadIdentity: string | null = null;
let apiReadScopeGeneration = 0;
let apiReadScopeController = new AbortController();
const inFlightApiReads = new Map<string, Promise<unknown>>();

const apiReadScopeChangedError = (): DOMException =>
  new DOMException('Authenticated API scope changed', 'AbortError');

const invalidateInFlightApiReads = (): void => {
  apiReadScopeGeneration += 1;
  apiReadScopeController.abort();
  apiReadScopeController = new AbortController();
  inFlightApiReads.clear();
};

export const getAuthenticatedApiReadScopeGeneration = (): number => apiReadScopeGeneration;

/**
 * Publish the validated browser/Desktop account that owns authenticated reads.
 * A changed identity fences responses issued for the previous account. Desktop
 * profile and transport changes are fenced separately below, before validation.
 */
export const setAuthenticatedApiReadIdentity = (
  identity: string | null,
  expectedGeneration: number = apiReadScopeGeneration,
): void => {
  if (expectedGeneration !== apiReadScopeGeneration) return;
  if (authenticatedApiReadIdentity === identity) return;
  authenticatedApiReadIdentity = identity;
  invalidateInFlightApiReads();
};

/**
 * Share only concurrent, explicitly selected reads in the current authenticated
 * scope. Entries are removed after either success or failure; this is not a data
 * cache, so a settled refresh always starts a fresh request.
 */
export const shareInFlightApiRead = <T>(
  key: string,
  load: (signal: AbortSignal) => Promise<T>,
): Promise<T> => {
  const existing = inFlightApiReads.get(key) as Promise<T> | undefined;
  if (existing) return existing;

  const generation = apiReadScopeGeneration;
  const signal = apiReadScopeController.signal;
  let loadPromise: Promise<T>;
  try {
    loadPromise = load(signal);
  } catch (error) {
    loadPromise = Promise.reject(error);
  }

  let abortListener: (() => void) | undefined;
  const promise = new Promise<T>((resolve, reject) => {
    let settled = false;
    const finish = (callback: (value: T | unknown) => void, value: T | unknown) => {
      if (settled) return;
      settled = true;
      if (abortListener) signal.removeEventListener('abort', abortListener);
      callback(value);
    };
    abortListener = () => finish(reject, apiReadScopeChangedError());
    signal.addEventListener('abort', abortListener, { once: true });
    loadPromise.then(
      value => {
        if (signal.aborted || generation !== apiReadScopeGeneration) {
          finish(reject, apiReadScopeChangedError());
          return;
        }
        finish(resolve as (value: T | unknown) => void, value);
      },
      error => finish(reject, signal.aborted || generation !== apiReadScopeGeneration
        ? apiReadScopeChangedError()
        : error),
    );
  });

  inFlightApiReads.set(key, promise);
  void promise.then(
    () => { if (inFlightApiReads.get(key) === promise) inFlightApiReads.delete(key); },
    () => { if (inFlightApiReads.get(key) === promise) inFlightApiReads.delete(key); },
  );
  return promise;
};

const invalidateDesktopRequests = (): void => {
  desktopScopeController.abort();
  desktopScopeController = new AbortController();
  invalidateInFlightApiReads();
};
const desktopScopeListeners = new Set<() => void>();
const responseScopes = new WeakMap<Response, DesktopConnectionScope | null>();
const responseGuards = new WeakMap<Response, () => void>();
const DEFINITIVE_INSTANCE_TOKEN_CODES = new Set([
  'INVALID_INSTANCE_TOKEN',
  'INSTANCE_TOKEN_EXPIRED',
  'INSTANCE_TOKEN_REVOKED',
]);
const GITHUB_USER_GRANT_CODES = new Set(['GITHUB_REAUTH_REQUIRED', 'GITHUB_AUTHORIZATION_REQUIRED']);
const GITHUB_REAUTH_MESSAGE = 'GitHub authorization is required. Sign in with the same GitHub account in your instance’s browser login, then retry your original action in Desktop. Desktop pairing does not renew GitHub authorization.';
const AUTHORIZATION_CHANGE_CODES = new Set([
  'AUTHORIZATION_CHANGED',
  'USER_NOT_WHITELISTED',
  'INSUFFICIENT_INSTANCE_PERMISSION',
]);

const createProprClient = (baseUrl: string): ProprClient => new ProprClient({
  baseUrl,
  authentication: isDesktopRuntime()
    ? { type: 'none' }
    : { type: 'session', applyByDefault: false },
});

const initialApiConfiguration = getRuntimeApiBaseUrlState();

export let API_BASE_URL = initialApiConfiguration.apiBaseUrl;
// This live binding is null only while hosted runtime configuration is blocked;
// callers that can run in that state must use getProprClient(). Packaged desktop
// transport is initialized only after a valid activation and can use the binding.
export let proprClient: ProprClient = initialApiConfiguration.issue
  ? null as never
  : createProprClient(API_BASE_URL);

export const getProprClient = (): ProprClient => {
  if (proprClient) return proprClient;
  throw new ProprClientError('The ProPR connection configuration is invalid.', {
    kind: 'configuration',
    code: 'INVALID_RUNTIME_CONFIGURATION',
  });
};

/** Update the live bindings used by existing API modules when desktop profiles switch. */
export const setApiBaseUrl = (value: string): void => {
  const nextApiBaseUrl = normalizeApiBaseUrl(value);
  const nextProprClient = createProprClient(nextApiBaseUrl);
  invalidateDesktopRequests();
  API_BASE_URL = nextApiBaseUrl;
  proprClient = nextProprClient;
  desktopScopeListeners.forEach(listener => listener());
};

export const setDesktopConnectionScope = (
  scope: DesktopConnectionScope | null,
  apiBaseUrl?: string,
): void => {
  const nextApiBaseUrl = apiBaseUrl === undefined ? API_BASE_URL : normalizeApiBaseUrl(apiBaseUrl);
  const nextProprClient = createProprClient(nextApiBaseUrl);
  invalidateDesktopRequests();
  API_BASE_URL = nextApiBaseUrl;
  desktopConnectionScope = scope;
  proprClient = nextProprClient;
  desktopScopeListeners.forEach(listener => listener());
};

export const getDesktopConnectionScope = (): DesktopConnectionScope | null => desktopConnectionScope;
export const subscribeDesktopConnectionScope = (listener: () => void): (() => void) => {
  desktopScopeListeners.add(listener);
  return () => desktopScopeListeners.delete(listener);
};
export const getDesktopSocketConfigurationKey = (): string => {
  const scope = desktopConnectionScope;
  return `${isDesktopRuntime() ? 'desktop' : 'browser'}\u0000${API_BASE_URL}\u0000${scope?.profileId ?? ''}\u0000${scope?.transportScope ?? ''}`;
};
export const INSTANCE_AUTHORIZATION_CHANGED_EVENT = 'propr:instance-authorization-changed';
const TOKEN_REFRESHED_CODE = 'TOKEN_REFRESHED';
const SAFE_PUBLIC_ERROR_CODES = new Set(['AGENT_VERSION_LOOKUP_UNAVAILABLE']);

export class DemoModeReadOnlyError extends Error {
  readonly code = DEMO_MODE_READ_ONLY_CODE;

  constructor(message = 'Demo mode is read-only. Write and AI execution actions are disabled.') {
    super(message);
    this.name = 'DemoModeReadOnlyError';
  }
}

interface CommittedConfigWriteBody extends ApiErrorBody {
  committed: true;
}

interface ApiErrorBody {
  code?: string;
  committed?: boolean;
  error?: string;
  lock_lost_after_commit?: boolean;
  message?: string;
  warning?: string;
  [key: string]: unknown;
}

export class CommittedConfigWriteError extends Error {
  readonly committed = true;
  readonly status: number;
  readonly warning?: string;
  readonly lockLostAfterCommit: boolean;
  readonly responseBody: CommittedConfigWriteBody;

  constructor(status: number, body: CommittedConfigWriteBody) {
    super(body.warning || body.error || 'Configuration changes were committed, but the request did not complete normally.');
    this.name = 'CommittedConfigWriteError';
    this.status = status;
    this.warning = body.warning;
    this.lockLostAfterCommit = body.lock_lost_after_commit === true;
    this.responseBody = body;
  }
}

export class TokenRefreshRetryRequiredError extends Error {
  readonly code = TOKEN_REFRESHED_CODE;

  constructor(message = 'Your GitHub token was refreshed. Please retry the request.') {
    super(message);
    this.name = 'TokenRefreshRetryRequiredError';
  }
}

export const isCommittedConfigWriteError = (error: unknown): error is CommittedConfigWriteError =>
  error instanceof CommittedConfigWriteError || (
    error instanceof Error
    && 'committed' in error
    && (error as { committed?: unknown }).committed === true
  );

export const isDemoModeReadOnlyError = (error: unknown): error is DemoModeReadOnlyError =>
  error instanceof DemoModeReadOnlyError || (
    error instanceof Error
    && 'code' in error
    && (error as { code?: unknown }).code === DEMO_MODE_READ_ONLY_CODE
  );

const shouldRetryAfterTokenRefresh = async (response: Response): Promise<boolean> => {
  if (response.status !== 401) return false;
  try {
    const data = await response.clone().json() as { code?: string };
    return data.code === TOKEN_REFRESHED_CODE;
  } catch {
    return false;
  }
};

const parseApiErrorBody = async (response: Response): Promise<ApiErrorBody | null> => {
  try {
    return await response.clone().json() as ApiErrorBody;
  } catch {
    return null;
  }
};

const getApiErrorMessage = (data: ApiErrorBody | null): string | undefined =>
  data?.message || data?.error;

const isCurrentDesktopScope = (scope: DesktopConnectionScope | null): boolean => {
  if (!scope) return !isDesktopRuntime();
  return desktopConnectionScope?.profileId === scope.profileId
    && desktopConnectionScope.transportScope === scope.transportScope;
};

const scopeForResponse = (response: Response): DesktopConnectionScope | null =>
  responseScopes.has(response) ? responseScopes.get(response) ?? null : desktopConnectionScope;

const isCurrentDesktopGrantFailure = (
  response: Response, data: ApiErrorBody | null, scope: DesktopConnectionScope | null,
): scope is DesktopConnectionScope =>
  (response.status === 401 || response.status === 403)
  && GITHUB_USER_GRANT_CODES.has(data?.code ?? '') && scope !== null && isCurrentDesktopScope(scope);

export const handleDesktopAccessCode = async (
  code: string | undefined,
  scope: DesktopConnectionScope | null,
): Promise<'invalidated' | 'authorization-changed' | 'retryable'> => {
  if (!code) return 'retryable';
  if (AUTHORIZATION_CHANGE_CODES.has(code)) {
    if (!isCurrentDesktopScope(scope)) return 'retryable';
    invalidateInFlightApiReads();
    window.dispatchEvent(new Event(INSTANCE_AUTHORIZATION_CHANGED_EVENT));
    return 'authorization-changed';
  }
  if (!scope) return 'retryable';
  if (DEFINITIVE_INSTANCE_TOKEN_CODES.has(code)) {
    const result = await scope.bridge.connection.invalidate({
      profileId: scope.profileId,
      transportScope: scope.transportScope,
      code,
    });
    if (result.invalidated && isCurrentDesktopScope(scope)) {
      window.dispatchEvent(new CustomEvent(DESKTOP_ACCESS_INVALID_EVENT, {
        detail: {
          profileId: scope.profileId,
          transportScope: scope.transportScope,
          code,
        },
      }));
      return 'invalidated';
    }
    return 'retryable';
  }
  return 'retryable';
};

const throwUnauthorizedResponse = async (data: ApiErrorBody | null, response: Response): Promise<never> => {
  if (data?.code === TOKEN_REFRESHED_CODE) {
    throw new TokenRefreshRetryRequiredError(getApiErrorMessage(data));
  }
  setAuthenticatedApiReadIdentity(null);
  if (isDesktopRuntime()) {
    await handleDesktopAccessCode(data?.code, scopeForResponse(response));
    throw new Error(data?.code === 'INVALID_INSTANCE_TOKEN'
      ? 'This desktop connection was revoked or expired.'
      : 'Desktop authentication is required.');
  }
  if (currentUiPathname() === '/login') throw new Error('Authentication required');
  // Preserve only the validated active flow so login/OAuth cannot be driven by
  // arbitrary raw URL input or copied sessionStorage.
  navigateToUiPath(pathWithActiveHostedTunnelFlow('/login'));
  throw new Error('Authentication required');
};

const isSafePublicError = (data: ApiErrorBody | null): boolean =>
  typeof data?.code === 'string' && SAFE_PUBLIC_ERROR_CODES.has(data.code);

export interface ApiFetchOptions {
  /** Only enable when the route guarantees TOKEN_REFRESHED is returned before side effects. */
  replayMutationAfterTokenRefresh?: boolean;
}

const isReplayableApiRequest = (
  input: RequestInfo | URL,
  init: RequestInit | undefined,
  options: ApiFetchOptions
): boolean => {
  const method = (init?.method ?? (typeof Request !== 'undefined' && input instanceof Request ? input.method : 'GET')).toUpperCase();
  if (typeof Request !== 'undefined' && input instanceof Request && (input.body || input.bodyUsed)) return false;
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return true;
  return options.replayMutationAfterTokenRefresh === true
    && (init?.body == null || typeof init.body === 'string');
};

const scopedRequestInit = (
  input: RequestInfo | URL,
  init: RequestInit | undefined,
  scope: DesktopConnectionScope | null,
): RequestInit | undefined => {
  if (!scope) return init;
  const headers = new Headers(typeof Request !== 'undefined' && input instanceof Request
    ? input.headers
    : undefined);
  new Headers(init?.headers).forEach((value, name) => headers.set(name, value));
  headers.set(DESKTOP_TRANSPORT_SCOPE_HEADER, scope.transportScope);
  return { ...init, headers };
};

export const apiFetch = async (
  input: RequestInfo | URL,
  init?: RequestInit,
  options: ApiFetchOptions = {}
): Promise<Response> => {
  const demoRefusal = demoModeUnavailableResponse(input, init);
  if (demoRefusal) return demoRefusal;
  const requestScope = desktopConnectionScope;
  if (isDesktopRuntime() && !requestScope) throw new Error('Desktop authentication is required.');
  const requestClient = getProprClient();
  let requestInit = scopedRequestInit(input, init, requestScope);
  const scopeSignal = desktopScopeController.signal;
  if (requestScope) {
    const callerSignal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
    requestInit = { ...requestInit, signal: callerSignal
      ? AbortSignal.any([scopeSignal, callerSignal]) : scopeSignal };
  }
  const checkCurrent = () => {
    if (requestScope && (scopeSignal.aborted || requestInit?.signal?.aborted || !isCurrentDesktopScope(requestScope))) {
      throw new DOMException('Desktop connection changed', 'AbortError');
    }
  };
  const guardResponse = (response: Response): Response => {
    try { checkCurrent(); } catch (error) {
      // Discard an unconsumed late response even when the transport ignored abort.
      void response.body?.cancel().catch(() => undefined);
      throw error;
    }
    responseScopes.set(response, requestScope);
    if (!requestScope) return response;
    responseGuards.set(response, checkCurrent);
    // A response may have arrived before switching while its body is still pending.
    for (const method of ['json', 'text', 'blob', 'arrayBuffer', 'formData'] as const) {
      if (typeof response[method] !== 'function') continue;
      const read = response[method].bind(response);
      Object.defineProperty(response, method, { value: async () => {
        checkCurrent();
        const body = await read();
        checkCurrent();
        return body;
      } });
    }
    if (typeof response.clone === 'function') {
      const clone = response.clone.bind(response);
      Object.defineProperty(response, 'clone', { value: () => { checkCurrent(); return guardResponse(clone()); } });
    }
    return response;
  };
  let response = guardResponse(await requestClient.fetch(input, requestInit));
  const retry = isReplayableApiRequest(input, init, options)
    && await shouldRetryAfterTokenRefresh(response);
  checkCurrent();
  if (retry && isCurrentDesktopScope(requestScope)) {
    response = guardResponse(await requestClient.fetch(input, requestInit));
  }
  if (response.status === 503) {
    const data = await parseApiErrorBody(response);
    checkCurrent();
    reportGitHubTokenRefreshError(data?.code);
  }
  return response;
};

export const handleApiResponse = async (response: Response): Promise<Response> => {
  responseGuards.get(response)?.();
  if (response.ok) return response;

  const data = await parseApiErrorBody(response);
  responseGuards.get(response)?.();
  // A user grant failure leaves the Desktop instance token and current form intact.
  // Only these statuses describe the caller's grant (an agent owner's 409 does not).
  const scope = scopeForResponse(response);
  if (isCurrentDesktopGrantFailure(response, data, scope)) {
    const reason = knownGitHubReauthReason(data?.reason);
    window.dispatchEvent(new CustomEvent(DESKTOP_GITHUB_AUTHORIZATION_REQUIRED_EVENT, {
      detail: { profileId: scope.profileId, transportScope: scope.transportScope, code: data?.code, ...(reason ? { reason } : {}) },
    }));
    throw new Error(reason ? `${GITHUB_REAUTH_REASON_MESSAGES[reason]} ${GITHUB_REAUTH_MESSAGE}` : GITHUB_REAUTH_MESSAGE);
  }
  if (response.status === 401) return await throwUnauthorizedResponse(data, response);
  const errorMessage = getApiErrorMessage(data);

  if (data?.code === DEMO_MODE_READ_ONLY_CODE) {
    throw new DemoModeReadOnlyError(errorMessage);
  }
  if (data?.code === 'INSUFFICIENT_INSTANCE_PERMISSION') {
    await handleDesktopAccessCode(data.code, scopeForResponse(response));
  }
  if (data?.committed === true) {
    throw new CommittedConfigWriteError(response.status, {
      ...data,
      committed: true,
    });
  }
  if ((isSafePublicError(data) || response.status < 500) && errorMessage) {
    throw new Error(errorMessage);
  }
  throw new Error(
    response.status >= 500
      ? `The server ran into a problem (HTTP ${response.status}). Please try again in a moment.`
      : `The request could not be completed (HTTP ${response.status}).`
  );
};
