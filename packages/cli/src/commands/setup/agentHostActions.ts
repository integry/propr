import { inspectSetupImagePlatform } from "./imagePlatform.js";
import { localSetupSearchPath } from "../../utils/localSetupPlatform.js";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import type { AgentSetupActions } from "@propr/local-setup";
import type { ConfigManager } from "../../config/index.js";
import type { AuthenticationCommandHandoff } from "../../auth/githubLogin.js";
import { localhostServiceUrl } from "../../utils/dockerPort.js";
import type { OrchestratorConfig, OrchestratorModule } from "../../orchestrator/index.js";

type HostConfig = { orch: OrchestratorModule; cfg: OrchestratorConfig };

/** Bind the portable agent setup engine to the CLI API and Docker launcher. */
export function createDefaultAgentSetupActions(configManager?: ConfigManager, options: {
  authenticationHandoff?: AuthenticationCommandHandoff;
  /** Test seam for the resolved host orchestrator and configuration. */
  loadHostConfig?: (rootDir: string) => Promise<HostConfig>;
} = {}): AgentSetupActions {
  const loadHostConfig = options.loadHostConfig ?? (async (rootDir: string): Promise<HostConfig> => {
    const { getHostConfig } = await import("../../orchestrator/index.js");
    return getHostConfig({ configManager, root: rootDir });
  });
  const localApiClient = async (rootDir: string): Promise<import("../../api/client.js").ApiClient> => {
    const { cfg } = await loadHostConfig(rootDir);
    const { createApiClient } = await import("../../api/client.js");
    return createApiClient({ baseUrl: localhostServiceUrl(cfg.apiPort) });
  };

  const listAgents = async (rootDir: string) => {
    const { listAgents: listStackAgents } = await import("../../api/agents.js");
    return (await listStackAgents(await localApiClient(rootDir))).agents;
  };

  return {
    listAgents,
    async addAgent(rootDir, options) {
      const { addAgent } = await import("../../api/agents.js");
      await addAgent(options, await localApiClient(rootDir));
    },
    async loginableAgents() {
      const { loginableAgents } = await import("../agentValidation.js");
      return loginableAgents();
    },
    async loginAgent(rootDir, type, loginOptions = {}) {
      const { localImagePresent, planAgentLogin } = await import("../agentValidation.js");
      const { orch, cfg } = await loadHostConfig(rootDir);
      const temporaryRoot = mkdtempSync(join(tmpdir(), "propr-setup-login-"));
      const workspaceDir = join(temporaryRoot, "workspace");
      mkdirSync(workspaceDir, { recursive: true, mode: 0o700 });
      try {
        const { plan, error } = planAgentLogin(type, cfg, workspaceDir, orch.validateDockerBindPath);
        if (error || !plan) return { available: false, success: false, detail: error };
        if (!localImagePresent(orch, plan.image)) {
          return { available: true, success: false, detail: `image ${plan.image} not present locally — run \`propr images pull\`` };
        }
        mkdirSync(plan.hostDir, { recursive: true, mode: 0o700 });
        if (process.platform === "darwin") await inspectSetupImagePlatform(orch, plan.image, true, true, loginOptions.signal);
        loginOptions.signal?.throwIfAborted();
        const dockerArgs = process.platform === "darwin"
          ? [plan.dockerArgs[0], "--platform", "linux/amd64", ...plan.dockerArgs.slice(1)]
          : plan.dockerArgs;
        const result = options.authenticationHandoff
          ? await options.authenticationHandoff("docker", dockerArgs, {
              title: `ProPR · ${type} authentication`,
              signal: loginOptions.signal,
            })
          : spawnSync("docker", dockerArgs, { stdio: "inherit", env: { ...process.env, PATH: localSetupSearchPath() } });
        loginOptions.signal?.throwIfAborted();
        return result.status === 0
          ? { available: true, success: true, detail: `${type} login finished — credentials written to ${plan.hostDir}` }
          : { available: true, success: false, detail: `${type} login exited with code ${result.status ?? "?"}` };
      } finally {
        rmSync(temporaryRoot, { recursive: true, force: true });
      }
    },
    async validateAgents(rootDir, types, validationOptions = {}) {
      const { validateAgents } = await import("../agentValidation.js");
      const { orch, cfg } = await loadHostConfig(rootDir);
      const rows = await validateAgents(orch, cfg, {
        agents: types,
        skipHost: true,
        signal: validationOptions.signal,
        // Pi checks the provider of the configured agent's default model.
        loadPiAgents: async () => (await listAgents(rootDir))
          .filter((agent) => agent.type === "pi" && agent.enabled)
          .map((agent) => ({ id: agent.id, defaultModel: agent.defaultModel, supportedModels: agent.supportedModels, configPath: agent.configPath })),
        // ...with the credentials its tasks use (incl. API keys from Settings).
        checkPiAgentHealth: async (agentId, signal) => {
          const { checkAgentHealth } = await import("../../api/agents.js");
          return checkAgentHealth(agentId, await localApiClient(rootDir), { timeoutMs: 120_000, signal });
        },
      });
      return rows.map((row) => ({
        type: row.type,
        status: row.image.status === "ok" ? "ok" as const : row.image.status === "fail" ? "failed" as const : "skipped" as const,
        // An unreadable agy keyring login is fixed on the host, not by retrying.
        detail: row.type === "antigravity" && row.image.status === "fail" && row.image.fix
          ? `${row.image.detail}. ${row.image.fix}`
          : row.image.detail,
      }));
    },
  };
}
