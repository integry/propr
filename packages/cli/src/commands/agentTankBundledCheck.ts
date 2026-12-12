import type { AgentTankMode } from "@propr/shared";
import type { AgentTankBundledSupport } from "../api/agentTank.js";
import type { CheckResult } from "./checkCommands.js";

/**
 * `propr check` row for bundled Agent Tank: whether the stack can run the
 * usage probe at all. Without a Docker daemon (a Fly-launched instance) it
 * runs on the agents' Sprites or Fly Machines runtime; with neither, every
 * probe would fail, so the reason is shown instead of a silent failure in the
 * sidebar. Best effort: a stopped stack or an older backend shows nothing.
 */
export interface AgentTankBundledState {
  mode: AgentTankMode;
  support?: AgentTankBundledSupport;
}

const TRANSPORT_LABELS: Record<string, string> = {
  docker: "a local Docker container",
  sprites: "Sprites",
  "fly-machines": "Fly Machines",
};

export async function checkAgentTankBundled(read: () => Promise<AgentTankBundledState>): Promise<CheckResult[]> {
  let state: AgentTankBundledState;
  try {
    state = await read();
  } catch {
    return [];
  }
  if (state.mode !== "bundled" || !state.support) return [];
  const { support } = state;
  if (support.supported) {
    const where = support.transports.map(transport => TRANSPORT_LABELS[transport] ?? transport).join(", ");
    return [{
      name: "Agent Tank (bundled)",
      status: support.reason ? "warn" : "ok",
      detail: support.reason ? `usage probe runs on ${where}; ${support.reason}` : `usage probe runs on ${where}`,
      group: "Agents",
    }];
  }
  return [{
    name: "Agent Tank (bundled)",
    status: "warn",
    detail: support.reason ?? "bundled mode cannot run its usage probe on this deployment",
    group: "Agents",
    fix: "Run agents on Sprites or Fly Machines, deploy with --legacy-docker, or point `propr tank` at an external Agent Tank.",
  }];
}
