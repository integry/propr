/**
 * Agent-run admission API
 *
 * Read-only report from `GET /api/agent-run-admission`: what admission
 * enforces globally and per agent, with the other limits a scheduler must
 * respect. Not subscription usage.
 */

import { ApiClient, createApiClient } from "./index.js";

export interface AdmissionStateCounts { reserved: number; running: number; draining: number; recovering: number; total: number }
export interface AdmissionWaitingCounts { total: number; globalLimit: number; agentCeiling: number; /** Absent from servers before per-runner limits. */ runnerLimit?: number; recovering: number; starting: number }

/** The stored admission configuration compared with the configured limit and generation. */
export interface AdmissionConfiguration {
  status: "current" | "uninitialized" | "pending_generation" | "mismatch" | "missing";
  /** False when admission refuses every launch: `limit` minus `inUse` is then not usable capacity. */
  admitting: boolean;
  stored: { limit: number; generation: number } | null;
}

export interface AdmissionAgent {
  alias: string;
  ceiling: number | null;
  inUse: number;
  holders: AdmissionStateCounts;
  nested: { total: number; chargedUnderParent: number; countedAgainstCeiling: number };
  waiting: AdmissionWaitingCounts;
  deferred: number;
  tasks: Array<{ taskId: string; alias: string | null; state: string; waitReason?: string; nested: boolean; since?: string }>;
}

/** Where a runner's connection stands; built-in runners of the worker host are `not_applicable`. */
export type AdmissionRunnerConnection = "connected" | "disconnected" | "pending" | "revoked" | "not_applicable";

/** Admission state of one runner. Every runner shares the one global limit and the agent ceilings. */
export interface AdmissionRunner {
  runner: string;
  /** The runner's operator limit; null = global limit only. */
  limit: number | null;
  inUse: number;
  holders: AdmissionStateCounts;
  nested: { total: number; chargedUnderParent: number; countedAgainstLimit: number };
  waiting: AdmissionWaitingCounts;
  /** Absent from servers before the runners read model. */
  connection?: AdmissionRunnerConnection;
  /** The lower of the inferred and operator limits; null when neither bounds the runner. */
  effectiveLimit?: number | null;
  /** Human-readable reasons launches wait, e.g. "2 waiting on the runner limit". */
  waitReasons?: string[];
  tasks?: Array<{ taskId: string; alias?: string | null; state: string; waitReason?: string; nested?: boolean; since?: string }>;
}

export interface AgentRunAdmissionReport {
  asOf: string;
  admission: {
    enabled: boolean;
    agentCeilingsConfigured: boolean;
    global: null | {
      limit: number;
      limitSource: string;
      generation: number;
      configuration: AdmissionConfiguration;
      nestedLimit: number;
      nestedLimitSource: string;
      inUse: number;
      holders: AdmissionStateCounts;
      unattributedHolders: number;
      nested: { total: number; chargedUnderParent: number; countedAgainstOtherAgent: number };
      waiting: AdmissionWaitingCounts;
      deferred: number;
    };
    unavailable?: string;
  };
  agents: AdmissionAgent[];
  /** Absent from servers before per-runner limits. */
  runners?: AdmissionRunner[];
  queueWorkers: { label: string; inUse: number | null; total: number | null; workers: number | null };
  repositoryWorkflowSlots: { label: string; repositories: Array<{ repository: string; inUse: number; limit: number; waiting: number }>; unavailable?: string };
  /** Absent from servers older than the runtime capability report. */
  runtime?: AdmissionRuntime | null;
  runtimeUnavailable?: string;
  subscriptionUsage: string;
}

/** What the default agent runtime can enforce; admission refuses runs needing what it lacks. */
export interface AdmissionRuntime {
  runtime: string;
  selectedBy: string;
  registered: string[];
  capabilities: { bindMounts: boolean; restrictedNetwork: boolean; mcpPrivateNetwork: boolean; mcpReachableUrl: boolean; reattach: boolean };
  network: {
    instanceMode: "open" | "restricted" | null;
    enforced: boolean | null;
    restrictedRuns: "enforced" | "refused";
    enforcement: { method: string; description: string } | null;
    refusal?: string;
    refusingRuns: boolean;
    unavailable?: string;
  };
  mcp: { transport: "private-network" | "reachable-url" | "ssh-reverse-forward" | "unavailable"; reason: string };
  /** Absent from servers older than the visual preview capability. */
  visualPreviews?: {
    images: "available" | "unavailable" | "unknown";
    video: "available" | "unavailable" | "unknown";
    source: "agent-image" | "sprite-setup";
    reason: string;
  };
}

export async function getAgentRunAdmission(client?: ApiClient): Promise<AgentRunAdmissionReport> {
  const apiClient = client ?? (await createApiClient());
  const response = await apiClient.get<AgentRunAdmissionReport>("/api/agent-run-admission");
  return response.data;
}
