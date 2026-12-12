import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import type { RunnerEgressPolicy } from "@propr/shared";
import { EGRESS_BRIDGE_PRELUDE, EGRESS_CONTAINER_PROXY_PORT, EGRESS_CONTAINER_SOCKET_DIR } from "@propr/shared/dist/egressBridge.js";
import { startRunnerProxy } from "@propr/shared/dist/runnerEgress.js";
import type { RunnerExecutionBackend } from "./backend.js";

export async function openRunEgress(policy: RunnerEgressPolicy, probe = false) {
  // Keep the host parent private and the mounted directory traversable by the agent.
  const root = await mkdtemp(join(tmpdir(), "propr-egress-"));
  const directory = join(root, "socket");
  try {
    await mkdir(directory, { mode: 0o755 });
    const proxy = await startRunnerProxy(directory, policy, probe ? { noProxy: [] } : undefined);
    let closing: Promise<void> | undefined;
    return {
      mount: `${directory}:${EGRESS_CONTAINER_SOCKET_DIR}:ro`,
      stats: proxy.stats,
      close: () => closing ??= proxy.close().finally(() => rm(root, { recursive: true, force: true })),
    };
  } catch (error) {
    await rm(root, { recursive: true, force: true });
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
    const proxy = await openRunEgress({ mode: "restricted", allow, privateAddressAllow: allow }, true);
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
