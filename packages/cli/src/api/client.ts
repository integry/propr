/**
 * CLI API Client
 *
 * A configured HTTP client for communicating with the ProPR backend REST API.
 * Automatically reads the base URL and authorization headers from ConfigManager
 * and provides standardized error handling.
 */

import { DEFAULT_LOCAL_API_BASE_URL } from "@propr/shared";
import { ConfigManager, createConfigManager } from "../config/index.js";
import {
  ApiClientOptions,
  ApiErrorResponse,
  ApiResponse,
  HttpMethod,
  RequestOptions,
} from "./types.js";
import {
  ApiError,
  createApiError,
  InvalidApiResponseError,
  NetworkError,
  RequestCancelledError,
  TimeoutError,
  UnauthorizedError,
} from "./errors.js";

/**
 * Default base URL for the ProPR backend API.
 */
const DEFAULT_BASE_URL = DEFAULT_LOCAL_API_BASE_URL;

/**
 * Default request timeout in milliseconds (30 seconds).
 */
const DEFAULT_TIMEOUT = 30000;

/** Maximum attempts for idempotent reads across transient tunnel failures. */
const GET_REQUEST_ATTEMPTS = 3;
const GET_RETRY_BASE_DELAY_MS = 250;

/** Resolves after `ms`, or as soon as `signal` aborts so a cancelled request never sits in a retry delay. */
function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener("abort", done, { once: true });
  });
}

function isJsonContentType(contentType: string): boolean {
  return /^application\/(?:[\w.+-]+\+)?json\b/i.test(contentType.trim());
}

function looksLikeHtml(body: string): boolean {
  return /^\s*<(?:!doctype\s+html|html|head|body)\b/i.test(body);
}

/**
 * Reads a successful response body, accepting only what a ProPR API sends for
 * `responseType`. An empty body (204, or an empty 200) reads as "" as before.
 */
async function readSuccessBody(response: Response, responseType: "json" | "csv"): Promise<unknown> {
  const contentType = response.headers.get("content-type") ?? "";
  const text = await response.text();
  if (text.length === 0) return "";
  const invalid = () => new InvalidApiResponseError(response.status, contentType || undefined);
  if (responseType === "csv") {
    if (!/^text\/csv\b/i.test(contentType.trim()) || looksLikeHtml(text)) throw invalid();
    return text;
  }
  if (!isJsonContentType(contentType)) throw invalid();
  try {
    return JSON.parse(text);
  } catch {
    throw invalid();
  }
}

/**
 * Reads the body of an error response. A JSON object becomes the structured
 * error and an empty body stays `undefined`. Any other body (an HTML page,
 * plain text, malformed JSON) means the remote is not a ProPR API at all.
 */
async function readErrorBody(response: Response): Promise<ApiErrorResponse | undefined> {
  const contentType = response.headers.get("content-type") ?? "";
  let text = "";
  try {
    text = await response.text();
  } catch {
    return undefined;
  }
  if (text.trim().length === 0) return undefined;
  const invalid = () => new InvalidApiResponseError(response.status, contentType || undefined);
  if (/^text\/html\b/i.test(contentType.trim()) || looksLikeHtml(text)) throw invalid();
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw invalid();
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw invalid();
  return parsed as ApiErrorResponse;
}

/**
 * API Client for making HTTP requests to the ProPR backend.
 *
 * Features:
 * - Automatic authorization header injection from ConfigManager
 * - Base URL configuration with default fallback
 * - Standardized error handling for common HTTP errors
 * - Request timeout support
 * - JSON request/response handling
 *
 * @example
 * ```typescript
 * const client = await createApiClient();
 *
 * // Make a GET request
 * const response = await client.get<{ repos: string[] }>('/api/repos');
 * console.log(response.data.repos);
 *
 * // Make a POST request
 * const result = await client.post<{ jobId: string }>('/api/jobs', {
 *   body: { repo: 'owner/repo' }
 * });
 * console.log(result.data.jobId);
 * ```
 */
export class ApiClient {
  private configManager: ConfigManager;
  private baseUrl: string;
  private token?: string;
  private defaultTimeout: number;

  /**
   * Creates a new ApiClient instance.
   *
   * @param configManager - The ConfigManager instance for reading configuration.
   * @param options - Optional configuration overrides.
   */
  constructor(configManager: ConfigManager, options: ApiClientOptions = {}) {
    this.configManager = configManager;
    this.baseUrl = options.baseUrl ?? this.configManager.getRemoteUrl() ?? DEFAULT_BASE_URL;
    this.token = options.token ?? this.configManager.getGithubToken();
    this.defaultTimeout = options.defaultTimeout ?? DEFAULT_TIMEOUT;
  }

  /**
   * Gets the current base URL.
   *
   * @returns The base URL being used for API requests.
   */
  getBaseUrl(): string {
    return this.baseUrl;
  }

  /**
   * Gets whether a token is configured.
   *
   * @returns True if a token is available for authentication.
   */
  hasToken(): boolean {
    return this.token !== undefined && this.token.length > 0;
  }

  /**
   * Makes an HTTP request to the API.
   *
   * @param endpoint - The API endpoint path (will be prepended with base URL).
   * @param options - Request options.
   * @returns A promise resolving to the API response.
   * @throws {UnauthorizedError} When the server returns 401.
   * @throws {ForbiddenError} When the server returns 403.
   * @throws {NotFoundError} When the server returns 404.
   * @throws {BadRequestError} When the server returns 400.
   * @throws {InternalServerError} When the server returns 500+.
   * @throws {NetworkError} When a network error occurs.
   * @throws {TimeoutError} When the request times out.
   */
  async request<T>(endpoint: string, options: RequestOptions = {}): Promise<ApiResponse<T>> {
    const {
      method = "GET",
      body,
      headers: customHeaders = {},
      params,
      timeout = this.defaultTimeout,
      signal,
      retry = true,
      responseType = "json",
    } = options;

    // Build the full URL
    const url = this.buildUrl(endpoint, params);

    const multipart = body instanceof FormData;

    // Build headers
    const headers: Record<string, string> = {
      ...(!multipart && { "Content-Type": "application/json" }),
      "Accept": responseType === "csv" ? "text/csv" : "application/json",
      ...customHeaders,
    };

    // Add authorization header if token is available
    if (this.token) {
      headers["Authorization"] = `Bearer ${this.token}`;
    }

    // Build fetch options
    const fetchOptions: RequestInit = {
      method,
      headers,
    };

    // Add body for non-GET requests
    if (body !== undefined && method !== "GET") {
      fetchOptions.body = multipart ? body : JSON.stringify(body);
    }

    const maxAttempts = method === "GET" && retry ? GET_REQUEST_ATTEMPTS : 1;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      if (signal?.aborted) throw new RequestCancelledError();
      // Each retry receives its own timeout window and abort signal.
      const controller = new AbortController();
      fetchOptions.signal = controller.signal;
      const timeoutId = setTimeout(() => controller.abort(), timeout);
      const cancel = () => controller.abort();
      signal?.addEventListener("abort", cancel);

      try {
        const response = await fetch(url, fetchOptions);
        clearTimeout(timeoutId);

        // Handle error responses
        if (!response.ok) {
          throw createApiError(response.status, await readErrorBody(response));
        }

        // Parse successful response; anything but a ProPR API body rejects.
        const data = await readSuccessBody(response, responseType) as T;

        return {
          data,
          status: response.status,
          headers: response.headers,
        };
      } catch (error) {
        clearTimeout(timeoutId);
        if (signal?.aborted) throw new RequestCancelledError();

        // Re-throw API errors as-is. HTTP responses are not transport failures.
        if (error instanceof ApiError) {
          throw error;
        }

        const retryableError = error instanceof Error && error.name === "AbortError"
          ? new TimeoutError("Request timed out.", timeout)
          : error instanceof TypeError
            ? new NetworkError(`Network error: ${error.message}`, error)
            : null;

        if (retryableError && attempt < maxAttempts) {
          await sleep(GET_RETRY_BASE_DELAY_MS * attempt, signal);
          continue;
        }

        if (retryableError) throw retryableError;

        // Handle other errors
        throw new NetworkError(
          `Unexpected error: ${error instanceof Error ? error.message : String(error)}`
        );
      } finally {
        signal?.removeEventListener("abort", cancel);
      }
    }

    throw new NetworkError("Request failed after all attempts.");
  }

  /**
   * Makes a GET request.
   *
   * @param endpoint - The API endpoint path.
   * @param options - Request options (method will be ignored).
   * @returns A promise resolving to the API response.
   */
  async get<T>(endpoint: string, options: Omit<RequestOptions, "method" | "body"> = {}): Promise<ApiResponse<T>> {
    return this.request<T>(endpoint, { ...options, method: "GET" });
  }

  /**
   * Makes a POST request.
   *
   * @param endpoint - The API endpoint path.
   * @param options - Request options (method will be ignored).
   * @returns A promise resolving to the API response.
   */
  async post<T>(endpoint: string, options: Omit<RequestOptions, "method"> = {}): Promise<ApiResponse<T>> {
    return this.request<T>(endpoint, { ...options, method: "POST" });
  }

  /**
   * Makes a PUT request.
   *
   * @param endpoint - The API endpoint path.
   * @param options - Request options (method will be ignored).
   * @returns A promise resolving to the API response.
   */
  async put<T>(endpoint: string, options: Omit<RequestOptions, "method"> = {}): Promise<ApiResponse<T>> {
    return this.request<T>(endpoint, { ...options, method: "PUT" });
  }

  /**
   * Makes a PATCH request.
   *
   * @param endpoint - The API endpoint path.
   * @param options - Request options (method will be ignored).
   * @returns A promise resolving to the API response.
   */
  async patch<T>(endpoint: string, options: Omit<RequestOptions, "method"> = {}): Promise<ApiResponse<T>> {
    return this.request<T>(endpoint, { ...options, method: "PATCH" });
  }

  /**
   * Makes a DELETE request.
   *
   * @param endpoint - The API endpoint path.
   * @param options - Request options (method will be ignored).
   * @returns A promise resolving to the API response.
   */
  async delete<T>(endpoint: string, options: Omit<RequestOptions, "method"> = {}): Promise<ApiResponse<T>> {
    return this.request<T>(endpoint, { ...options, method: "DELETE" });
  }

  /**
   * Builds the full URL for a request.
   *
   * @param endpoint - The API endpoint path.
   * @param params - Optional query parameters.
   * @returns The full URL string.
   */
  private buildUrl(endpoint: string, params?: Record<string, string | number | boolean | undefined>): string {
    // Ensure endpoint starts with /
    const normalizedEndpoint = endpoint.startsWith("/") ? endpoint : `/${endpoint}`;

    // Build URL
    const url = new URL(normalizedEndpoint, this.baseUrl);

    // Add query parameters
    if (params) {
      for (const [key, value] of Object.entries(params)) {
        if (value !== undefined) {
          url.searchParams.set(key, String(value));
        }
      }
    }

    return url.toString();
  }

  /**
   * Refreshes the client configuration from ConfigManager.
   * Useful when the configuration may have changed after initialization.
   */
  refreshConfig(): void {
    const newBaseUrl = this.configManager.getRemoteUrl();
    const newToken = this.configManager.getGithubToken();

    if (newBaseUrl !== undefined) {
      this.baseUrl = newBaseUrl;
    }
    if (newToken !== undefined) {
      this.token = newToken;
    }
  }
}

/**
 * Creates and initializes an ApiClient instance.
 *
 * This convenience function creates a ConfigManager, initializes it,
 * and returns a configured ApiClient.
 *
 * @param options - Optional configuration overrides.
 * @returns A promise resolving to an initialized ApiClient.
 *
 * @example
 * ```typescript
 * const client = await createApiClient();
 * const response = await client.get<{ status: string }>('/api/status');
 * console.log(response.data.status);
 * ```
 */
export async function createApiClient(options: ApiClientOptions = {}): Promise<ApiClient> {
  const configManager = await createConfigManager();
  return new ApiClient(configManager, options);
}

/**
 * Creates an ApiClient using an existing ConfigManager instance.
 *
 * Use this when you already have a ConfigManager initialized and want
 * to avoid creating a duplicate instance.
 *
 * @param configManager - An existing ConfigManager instance.
 * @param options - Optional configuration overrides.
 * @returns An ApiClient instance.
 */
export function createApiClientWithConfig(
  configManager: ConfigManager,
  options: ApiClientOptions = {}
): ApiClient {
  return new ApiClient(configManager, options);
}
