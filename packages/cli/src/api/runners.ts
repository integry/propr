/**
 * Runners API
 *
 * Wrappers over the runner administration routes (`/api/admin/runners`):
 * the runners read model and the operator actions on one runner. Every route
 * needs an instance administrator, as Settings > Runners does.
 */

import { encodeId } from "../utils/identifiers.js";
import type { AddRemoteRunnerResponse, AgentRunnerRate, RotateRunnerEnrolmentTokenResponse, RunnerStatus, RunnersStatusResponse } from "@propr/shared";
import { createApiClient, type ApiClient } from "./client.js";

export const RUNNERS_API_BASE = "/api/admin/runners";

export interface RunnerApiOptions {
  /** Injected in tests; the configured client otherwise. */
  client?: ApiClient;
}

export interface AddRemoteRunnerRequest {
  name: string;
  id?: string;
  labels?: string[];
  expiresInSeconds?: number;
  sshTarget?: string;
}

export interface AddProviderRunnerRequest {
  id: string;
  plugin: string;
  provider: string;
  settings: Record<string, string | number | boolean>;
  maxMachines: number;
  minWarm?: number;
  runsPerMachine?: number;
  idleSeconds?: number;
  joinTimeoutSeconds?: number;
  limit?: number;
}

/** The full settings of a provider-backed runner (`PUT /api/admin/runners/:id/settings`): they replace the current ones. */
export interface ProviderRunnerSettingsRequest {
  settings: Record<string, string | number | boolean>;
  maxMachines: number;
  minWarm?: number;
  runsPerMachine?: number;
  idleSeconds?: number;
  joinTimeoutSeconds?: number;
}

/**
 * The enrolment record of a revoked runner (`RemoteRunner` in the API spec).
 * It is not a `RunnerStatus`: it has no limits, counts or machines.
 */
export interface RevokedRunnerRecord {
  id: string;
  name: string;
  kind: string;
  state: "pending" | "active" | "revoked";
  labels: string[];
  lastSeenAt: string | null;
  revokedAt?: string | null;
}

/** What `POST /api/admin/runners/:id/revoke` returns (`RemoteRunnerRevocation`). */
export interface RevokeRunnerResponse {
  runner: RevokedRunnerRecord;
  closedConnections: number;
  fencedHolders: number;
}

/** What `POST /api/admin/runners/:id/release-runs` returns (`RemoteRunnerRunsRelease`). */
export interface ReleaseRunnerRunsResponse {
  runner: RevokedRunnerRecord;
  releasedHolders: number;
}

/** The route of one runner, with its id encoded. */
export function runnerPath(id: string, action: string): string {
  return `${RUNNERS_API_BASE}/${encodeId(id, "Runner ID")}/${action}`;
}

const clientOf = async (options: RunnerApiOptions): Promise<ApiClient> => options.client ?? await createApiClient();

/** Every runner with its connection, limits, counts, rate, packages and machines. */
export async function getRunnersStatus(options: RunnerApiOptions = {}): Promise<RunnersStatusResponse> {
  return (await (await clientOf(options)).get<RunnersStatusResponse>(`${RUNNERS_API_BASE}/status`)).data;
}

/** Add a remote runner: returns its one-time join token and commands. */
export async function addRemoteRunner(body: AddRemoteRunnerRequest, options: RunnerApiOptions = {}): Promise<AddRemoteRunnerResponse> {
  return (await (await clientOf(options)).post<AddRemoteRunnerResponse>(`${RUNNERS_API_BASE}/remote`, { body })).data;
}

/** Add a runner backed by a plugin's runner provider. */
export async function addProviderRunner(body: AddProviderRunnerRequest, options: RunnerApiOptions = {}): Promise<{ runner: RunnerStatus | null }> {
  return (await (await clientOf(options)).post<{ runner: RunnerStatus | null }>(`${RUNNERS_API_BASE}/provider`, { body })).data;
}

/** Set (or, with null, clear) the operator limit of a runner. */
export async function setRunnerLimit(id: string, limit: number | null, options: RunnerApiOptions = {}): Promise<{ runner: RunnerStatus | null }> {
  return (await (await clientOf(options)).put<{ runner: RunnerStatus | null }>(runnerPath(id, "limit"), { body: { limit } })).data;
}

/** Replace a provider-backed runner's settings; `changed` is false when they were already these. */
export async function setProviderRunnerSettings(id: string, body: ProviderRunnerSettingsRequest, options: RunnerApiOptions = {}): Promise<{ runner: RunnerStatus | null; changed: boolean }> {
  return (await (await clientOf(options)).put<{ runner: RunnerStatus | null; changed: boolean }>(runnerPath(id, "settings"), { body })).data;
}

/** Set (or, with null, clear) the compute rate of a runner. */
export async function setRunnerRate(id: string, rate: AgentRunnerRate | null, options: RunnerApiOptions = {}): Promise<{ runner: RunnerStatus | null }> {
  return (await (await clientOf(options)).put<{ runner: RunnerStatus | null }>(runnerPath(id, "rate"), { body: { rate } })).data;
}

/** Enable or disable a runner. */
export async function setRunnerEnabled(id: string, enabled: boolean, options: RunnerApiOptions = {}): Promise<{ runner: RunnerStatus | null }> {
  return (await (await clientOf(options)).post<{ runner: RunnerStatus | null }>(runnerPath(id, enabled ? "enable" : "disable"), { body: {} })).data;
}

/** Revoke a runner's enrolment: its connections close and its holders are fenced. */
export async function revokeRunner(id: string, options: RunnerApiOptions = {}): Promise<RevokeRunnerResponse> {
  return (await (await clientOf(options)).post<RevokeRunnerResponse>(runnerPath(id, "revoke"), { body: {} })).data;
}

/** Release the run slots a revoked runner still holds, on the operator's confirmation that its runs are gone. */
export async function releaseRunnerRuns(id: string, options: RunnerApiOptions = {}): Promise<ReleaseRunnerRunsResponse> {
  return (await (await clientOf(options)).post<ReleaseRunnerRunsResponse>(runnerPath(id, "release-runs"), { body: {} })).data;
}

export interface RotateRunnerTokenRequest {
  expiresInSeconds?: number;
  sshTarget?: string;
}

/** Replace a pending runner's enrolment token: the old one stops working; returns the new token and join commands. */
export async function rotateRunnerEnrolmentToken(id: string, body: RotateRunnerTokenRequest = {}, options: RunnerApiOptions = {}): Promise<RotateRunnerEnrolmentTokenResponse> {
  return (await (await clientOf(options)).post<RotateRunnerEnrolmentTokenResponse>(runnerPath(id, "enrolment-token"), { body })).data;
}
