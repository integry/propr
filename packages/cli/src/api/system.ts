import type { SpritePoolStatus } from '@propr/shared';
/**
 * System Status API
 *
 * Functions for interacting with the ProPR backend system status and queue endpoints.
 * These functions provide a typed interface to check system health and queue statistics.
 */

import { ApiClient, createApiClient } from "./index.js";

/**
 * System status response from the backend.
 */
export interface SystemStatus {
  spritePool?: SpritePoolStatus;
  /**
   * API health status.
   */
  api: string;

  /**
   * Redis connection status ('connected' | 'disconnected').
   */
  redis: string;

  /**
   * Daemon status ('running' | 'stopped').
   */
  daemon: string;

  /**
   * Worker status ('running' | 'stopped').
   */
  worker: string;

  /**
   * Number of active workers.
   */
  workerCount?: number;

  /**
   * GitHub authentication status ('connected' | 'disconnected').
   */
  githubAuth: string;

  /**
   * Resolved GitHub auth mode — how ProPR authenticates to GitHub
   * ('demo' | 'relay' | 'app' | 'none').
   */
  githubAuthMode?: string;

  /**
   * Resolved GitHub event intake mode — how GitHub events arrive
   * ('routing_websocket' | 'polling' | 'direct_webhook' | 'unknown').
   */
  githubEventIntake?: string;

  /**
   * Routing WebSocket runtime state, present when the routing_websocket intake
   * path is active and the daemon has published its connection state.
   */
  routing?: RoutingState;
  /** Opt-in idle shutdown status the daemon publishes (see @propr/shared IdleShutdownStatus). */
  idleShutdown?: unknown;

  /**
   * Claude authentication status ('connected' | 'disconnected' |
   * 'not_applicable' | 'unknown').
   */
  claudeAuth: string;

  /**
   * Repository indexing queue health ('idle' | 'active' | 'queued' |
   * 'failed' | 'disconnected' | 'unknown').
   */
  indexing?: string;

  /**
   * Operational warnings reported by the server (including `runner_disconnected`
   * and `runner_at_limit`).
   */
  warnings?: Array<{ type?: string; message?: string }>;

  /**
   * Per-runner health; absent from servers before the runners read model.
   */
  runners?: SystemStatusRunner[];

  /**
   * Timestamp of the status check.
   */
  timestamp: string;
}

/** One runner in the system status. */
export interface SystemStatusRunner {
  id: string;
  kind: string;
  connection: string;
  /** `ok`, `disabled`, `disconnected`, or `at_limit` once it stayed full for the alert window. */
  health: "ok" | "disabled" | "disconnected" | "at_limit";
  running: number;
  waiting: number;
  effectiveLimit: number | null;
  /** Aliases of the enabled agents that list this runner. */
  usedBy: string[];
  atLimitSince: string | null;
}

/**
 * Runtime state of the routing WebSocket intake connection (default deployments).
 */
export interface RoutingState {
  /** Whether the routing WebSocket is currently connected to the relay. */
  connected: boolean;
  /** The routing relay origin the daemon dials (PROPR_ROUTING_URL). */
  routingUrl: string;
  /** Delivery id of the most recently ACKed GitHub event, or null if none yet. */
  lastDeliveryId: string | null;
  /** ISO-8601 timestamp of the most recent ACK sent to the relay, or null. */
  lastAckAt: string | null;
}

/**
 * Queue statistics response from the backend.
 */
export interface QueueStats {
  /**
   * Number of jobs waiting in the queue.
   */
  waiting: number;

  /**
   * Number of jobs currently being processed.
   */
  active: number;

  /**
   * Number of successfully completed jobs.
   */
  completed: number;

  /**
   * Number of failed jobs.
   */
  failed: number;

  /**
   * Number of delayed jobs.
   */
  delayed: number;

  /**
   * Total number of jobs (sum of all states).
   */
  total: number;
}

/**
 * Fetches the current system status from the backend.
 *
 * This function retrieves health information about various backend components
 * including the API, Redis, daemon, workers, and authentication status.
 *
 * @param client - Optional ApiClient instance. If not provided, one will be created.
 * @returns A promise resolving to the system status.
 *
 * @example
 * ```typescript
 * // Get system status
 * const status = await getSystemStatus();
 * console.log(`API: ${status.api}`);
 * console.log(`Redis: ${status.redis}`);
 * console.log(`Workers: ${status.workerCount}`);
 * ```
 */
export async function getSystemStatus(
  client?: ApiClient
): Promise<SystemStatus> {
  const apiClient = client ?? (await createApiClient());
  const response = await apiClient.get<SystemStatus>("/api/status");
  return response.data;
}

/**
 * Fetches queue statistics from the backend.
 *
 * This function retrieves information about the current state of the task queue
 * including counts of waiting, active, completed, failed, and delayed jobs.
 *
 * @param client - Optional ApiClient instance. If not provided, one will be created.
 * @returns A promise resolving to the queue statistics.
 *
 * @example
 * ```typescript
 * // Get queue stats
 * const stats = await getQueueStats();
 * console.log(`Active: ${stats.active}`);
 * console.log(`Completed: ${stats.completed}`);
 * console.log(`Failed: ${stats.failed}`);
 * ```
 */
export async function getQueueStats(client?: ApiClient): Promise<QueueStats> {
  const apiClient = client ?? (await createApiClient());
  const response = await apiClient.get<QueueStats>("/api/queue/stats");
  return response.data;
}
