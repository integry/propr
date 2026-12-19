import { rmSync, statSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { basename, isAbsolute, join } from "node:path";
import { randomUUID } from "node:crypto";
import type { RunnerEgressPolicy } from "@propr/shared";
import { EGRESS_BRIDGE_PRELUDE, EGRESS_CONTAINER_PROXY_PORT, EGRESS_CONTAINER_SOCKET_DIR } from "@propr/shared/dist/egressBridge.js";
import { mergeEgressStats, startRunnerProxy, type EgressProxyStats } from "@propr/shared/dist/runnerEgress.js";
import type { RunnerExecutionBackend } from "./backend.js";

const ROOT_PREFIX = "propr-egress-";

/**
 * What a runner persists about a restricted run's proxy, so a successor process can serve the
 * same bind source the container already mounts (a new path would not be visible inside it).
 */
export interface RunEgressState {
  root: string;
  policy: RunnerEgressPolicy;
  /** Counts up to the last checkpoint; a restored proxy continues from them. */
  stats?: EgressProxyStats;
}

/** Only a directory this module created is ever removed by a persisted path. */
function isEgressRoot(root: string): boolean {
  return isAbsolute(root) && basename(root).startsWith(ROOT_PREFIX);
}

export function removeRunEgressRoot(root: string | undefined): void {
  if (root && isEgressRoot(root)) rmSync(root, { recursive: true, force: true });
}

/**
 * Opens a run's proxy in a fresh private directory, or (with `restore`) again in the directory an
 * earlier runner process created and a still-running container mounts. A restore whose directory
 * is gone fails: the container's mount can no longer reach any socket the runner creates.
 */
export async function openRunEgress(policy: RunnerEgressPolicy, options: { probe?: boolean; restore?: Omit<RunEgressState, "policy"> } = {}) {
  const { restore } = options;
  if (restore && !isEgressRoot(restore.root)) throw new Error(`invalid egress socket directory ${restore.root}`);
  // Keep the host parent private and the mounted directory traversable by the agent.
  const root = restore?.root ?? await mkdtemp(join(tmpdir(), ROOT_PREFIX));
  const directory = join(root, "socket");
  try {
    if (restore) {
      if (!statSync(directory, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`egress socket directory ${directory} is gone`);
    } else {
      await mkdir(directory, { mode: 0o755 });
    }
    const proxy = await startRunnerProxy(directory, policy, options.probe ? { noProxy: [] } : undefined);
    const carried = restore?.stats;
    let closing: Promise<void> | undefined;
    return {
      root,
      mount: `${directory}:${EGRESS_CONTAINER_SOCKET_DIR}:ro`,
      stats: (): EgressProxyStats => carried ? mergeEgressStats(carried, proxy.stats()) : proxy.stats(),
      /** Stops the proxy. `keep` leaves the directory for a successor process that restores it. */
      close: (keep = false) => closing ??= proxy.close().finally(() => keep ? undefined : rm(root, { recursive: true, force: true })),
    };
  } catch (error) {
    // A restored directory stays: the caller ends the run, and the run's removal removes it.
    if (!restore) await rm(root, { recursive: true, force: true });
    throw error;
  }
}

// A fresh host-only endpoint makes the positive control independent of DNS and internet access.
// The negative control uses the same service through a host absent from the policy.
export async function probeRestrictedNetwork(backend: RunnerExecutionBackend, image: string): Promise<boolean> {
  const challenge = randomUUID();
  const server = createServer((_request, response) => response.end(challenge));
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const { port } = server.address() as AddressInfo;
    const allow = [{ host: "127.0.0.1", wildcard: false, ports: [port] }];
    const proxy = await openRunEgress({ mode: "restricted", allow, privateAddressAllow: allow }, { probe: true });
    try {
      const script = `${EGRESS_BRIDGE_PRELUDE}
exec node -e '
const http = require("node:http");
const assert = require("node:assert/strict");
const get = host => new Promise((resolve, reject) => {
  http.get({host:"127.0.0.1", port:${EGRESS_CONTAINER_PROXY_PORT}, path:"http://" + host + ":${port}/"}, res => {
    let body = "";
    res.on("data", chunk => body += chunk);
    res.on("end", () => resolve([res.statusCode, body]));
  }).on("error", reject);
});
setTimeout(() => process.exit(1), 10000).unref();
(async () => {
  assert.equal((await get("localhost"))[0], 403);
  assert.deepEqual(await get("127.0.0.1"), [200, "${challenge}"]);
})().catch(() => process.exit(1));'`;
      await backend.runOnce(image, ["/bin/bash", "-lc", script], proxy.mount);
      const stats = proxy.stats();
      return stats.deniedConnections === 1 && stats.allowedConnections === 1 && stats.failedConnections === 0;
    } finally {
      await proxy.close();
    }
  } catch {
    return false;
  } finally {
    server.close();
    server.closeAllConnections();
  }
}
