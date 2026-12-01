/**
 * API Client Types
 *
 * Type definitions for the CLI API client.
 */

/**
 * HTTP methods supported by the API client.
 */
export type HttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

/**
 * Options for making API requests.
 */
export interface RequestOptions {
  /**
   * HTTP method to use. Defaults to GET.
   */
  method?: HttpMethod;

  /**
   * Request body. FormData is sent as multipart. Other values are JSON stringified.
   */
  body?: unknown;

  /**
   * Additional headers to include in the request.
   */
  headers?: Record<string, string>;

  /**
   * Query parameters to append to the URL.
   */
  params?: Record<string, string | number | boolean | undefined>;

  /**
   * Request timeout in milliseconds. Defaults to 30000 (30 seconds).
   */
  timeout?: number;

  /**
   * Caller cancellation. An aborted request is never retried and rejects with
   * a `RequestCancelledError`.
   */
  signal?: AbortSignal;

  /**
   * Set to `false` to send a GET exactly once. Use it for reads whose answer
   * depends on when the server handles them, so a repeat is not equivalent.
   * Defaults to retrying transient transport failures.
   */
  retry?: boolean;

  /**
   * Expected successful response body. `json` (the default) rejects any
   * non-empty body that is not JSON; `csv` accepts only a `text/csv` body.
   * Either way an HTML page, such as the web UI served from a mistaken
   * remote URL, rejects with an `InvalidApiResponseError`.
   */
  responseType?: "json" | "csv";
}

/**
 * API client configuration options.
 */
export interface ApiClientOptions {
  /**
   * Base URL for the API. If not provided, reads from ConfigManager.
   */
  baseUrl?: string;

  /**
   * GitHub token for authentication. If not provided, reads from ConfigManager.
   */
  token?: string;

  /**
   * Default timeout for requests in milliseconds.
   */
  defaultTimeout?: number;
}

/**
 * Error codes returned by the API client.
 */
export type ApiErrorCode =
  | "UNAUTHORIZED"
  | "FORBIDDEN"
  | "NOT_FOUND"
  | "BAD_REQUEST"
  | "INTERNAL_ERROR"
  | "NETWORK_ERROR"
  | "TIMEOUT"
  | "INVALID_RESPONSE"
  | "UNKNOWN";

/**
 * Structured error response from the API.
 */
export interface ApiErrorResponse {
  error: string;
  code?: string;
  details?: unknown;
}

/**
 * API response wrapper.
 */
export interface ApiResponse<T> {
  data: T;
  status: number;
  headers: Headers;
}
