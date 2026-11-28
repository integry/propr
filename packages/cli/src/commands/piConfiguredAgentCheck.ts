/**
 * Image validation of a configured Pi agent through the stack's own health
 * check. A configured agent may get its provider credential from an API key
 * in its Settings environment variables, which the stack forwards to the
 * container by name; the CLI only sees those values redacted. Asking the
 * stack runs `pi auth check --no-refresh` with the same effective credentials
 * as tasks (store and keys) and keeps every key value out of argv and output.
 */

import type { AgentHealthResponse } from "../api/agents.js";

/** Runs the stack's health check of one configured agent. */
export type PiAgentHealthCheck = (agentId: string, signal?: AbortSignal) => Promise<AgentHealthResponse>;

export interface PiConfiguredCheckCell {
  status: "ok" | "warn" | "fail";
  detail: string;
  fix?: string;
}

const ID = /^[a-z0-9_.-]{1,64}$/i;
const id = (value: unknown): string | undefined => (typeof value === "string" && ID.test(value) ? value : undefined);

/** The image cell for a configured Pi agent, from the stack's health check. */
export async function runConfiguredPiAgentCheck(
  check: PiAgentHealthCheck,
  agentId: string,
  piProvider: string,
  signal?: AbortSignal
): Promise<PiConfiguredCheckCell> {
  let result: AgentHealthResponse;
  try {
    result = await check(agentId, signal);
  } catch (error) {
    signal?.throwIfAborted();
    return {
      status: "warn",
      detail: `could not run the stack's Pi credential check: ${error instanceof Error ? error.message : String(error)}`,
      fix: "Start the stack (`propr start`) and check again, or pass --provider to check the host directory alone.",
    };
  }
  const provider = id(result.credentials?.provider) ?? piProvider;
  if (result.status === "ready") return { status: "ok", detail: `${provider} credentials ready` };
  if (result.status === "preparing") {
    return { status: "warn", detail: "the agent image is being prepared by the worker — check again in a few minutes" };
  }
  if (result.status === "disabled") return { status: "warn", detail: "the configured Pi agent is disabled — skipped" };
  const fix = `Re-authenticate with: propr agent login pi --provider ${provider}, or set the provider's API key in the agent's environment variables in Settings.`;
  if (result.credentials) {
    const reason = id(result.credentials.reason);
    const status = result.credentials.status;
    return {
      status: "fail",
      detail: `${provider} credentials ${status}${reason ? ` (${reason})` : ""}${result.error ? `: ${result.error}` : ""}`,
      fix,
    };
  }
  return { status: "fail", detail: result.error || "the stack's Pi credential check failed", fix };
}
