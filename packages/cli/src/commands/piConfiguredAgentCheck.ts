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

/**
 * How to repair a failed check. `propr agent login pi` always writes the host
 * Pi dir (HOST_PI_DIR, else ~/.pi/agent), so it is offered only when that is
 * the store the checked agent uses; an agent with its own (managed) store is
 * signed in again from its own Settings login.
 */
export function piCredentialRecoveryHint(provider: string, agentId: string | undefined, hostLoginTargetsStore: boolean): string {
  const apiKey = "or set the provider's API key in the agent's environment variables in Settings.";
  if (hostLoginTargetsStore || !agentId) return `Re-authenticate with: propr agent login pi --provider ${provider}, ${apiKey}`;
  return `Sign in to ${provider} again with the agent's own login in Settings → Agents (agent ${agentId}), ${apiKey}`;
}

/** The image cell for a configured Pi agent, from the stack's health check. */
export async function runConfiguredPiAgentCheck(
  check: PiAgentHealthCheck,
  agentId: string,
  piProvider: string,
  signal?: AbortSignal,
  /** Whether `propr agent login pi` writes the store this agent uses. */
  hostLoginTargetsStore = false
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
  const fix = piCredentialRecoveryHint(provider, agentId, hostLoginTargetsStore);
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
