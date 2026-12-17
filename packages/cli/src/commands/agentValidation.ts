/**
 * Live agent validation for `propr check` (opt-in, see --validate-agents).
 *
 * Per agent, three checks:
 *   • Version — compare the agent CLI version on the host vs inside the image
 *               (free, no LLM call). Images are usually newer; a mismatch can
 *               explain host-vs-image behavior differences.
 *   • Host    — run the agent's CLI on the host with host credentials (billable).
 *   • Image   — run the agent's Docker image with the credential directory
 *               mounted, mirroring the worker (billable).
 *   Pi's host and image checks run `pi auth check --no-refresh` instead of a
 *   prompt, so they neither rotate OAuth tokens nor spend model tokens. They
 *   check the provider the operator chose (--provider), else that of the
 *   configured Pi agent's default model, else DEFAULT_PI_LOGIN_PROVIDER.
 *
 * Comparing host vs image pinpoints failures: host OK + image FAIL ⇒ a
 * credential mount / container config problem rather than a bad credential.
 *
 * All checks run concurrently via async spawn. Image invocations mirror
 * @propr/core's agent buildDockerArgs / analyze(); they are best-effort
 * reconstructions — verify against real images on the host.
 */

import { localSetupSearchPath } from "../utils/localSetupPlatform.js";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import {
  AGENT_DEFAULTS,
  AGENT_LOGIN_DESCRIPTORS,
  ANTIGRAVITY_KEYRING_MARKER_FILE,
  ANTIGRAVITY_TOKEN_FILE,
  antigravityLoginFailureReason,
  antigravityMissingLoginReason,
  LOGINABLE_AGENT_TYPES,
  buildAgentLoginCommand,
  claudeCodeConnectorEnvironment,
  CLAUDE_CODE_CONNECTOR_SETTINGS_ARGS,
  getManagedAgentConfigRelativePath,
  getPiLoginProviders,
  describePiAuthStoreRefusal,
  isValidAgentLoginProvider,
  interpretPiAuthCheckResult,
  parsePiAuthCheckResult,
  type AgentLoginOptions,
} from "@propr/shared";
import type { OrchestratorConfig, OrchestratorModule } from "../orchestrator/index.js";
import type { CheckResult, CheckStatus } from "./checkCommands.js";
import { piCredentialRecoveryHint, runConfiguredPiAgentCheck, type PiAgentHealthCheck } from "./piConfiguredAgentCheck.js";

const VALIDATION_PROMPT = "Respond in 3 words: which model are you?";
const VALIDATION_TIMEOUT_MS = 120_000;
const VERSION_TIMEOUT_MS = 30_000;
const AGENT_VALIDATION_CONCURRENCY = 1;
const WORKSPACE = "/home/node/workspace";
const PROMPT_FILE = "/home/node/propr-prompt.txt";

// Treated as failure even when the process exits 0 (e.g. an agent that prints
// "Authentication required …" and exits cleanly). This intentionally scans the
// whole response; the validation prompt is constrained enough that accidental
// mentions of words like "quota" should be rare.
const FAILURE_MARKERS =
  /authentication required|please (?:visit|log ?in|sign ?in|authenticate)|not (?:logged ?in|authenticated|signed ?in)|unauthorized|\b401\b|\b403\b|invalid (?:api ?key|credentials|token)|(?:missing|no) api key|api key (?:not|is missing|required)|login required|permission denied|errno 13|command not found|must provide a (?:message|command)|quota|rate limit|no models available/i;

// Container entrypoint / setup chatter to drop from the captured response.
const NOISE_MARKERS =
  /skipping firewall|gh_token|github token|safe\.directory|using legacy|config(?:uration)? (?:directory )?(?:available|not|mounted|found)|ownership|^warning:|operations may fail|contents of|^total \d|^[-d][rwx-]{9}|setting up|executing command|wrapper|operational comment|filtering/i;

// eslint-disable-next-line no-control-regex
const ANSI_RE = /\x1b\[[0-9;]*m/g;

interface ExecResult {
  status: number | null;
  stdout: string;
  stderr: string;
  error?: NodeJS.ErrnoException;
}

/** Async exec with timeout + optional stdin; abort rejects after the child is reaped. */
function execAsync(
  cmd: string,
  args: string[],
  opts: { input?: string; cwd?: string; env?: NodeJS.ProcessEnv; timeoutMs: number; signal?: AbortSignal }
): Promise<ExecResult> {
  opts.signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd: opts.cwd, env: cmd === "docker" ? { ...(opts.env ?? process.env), PATH: localSetupSearchPath(process.platform, (opts.env ?? process.env).PATH) } : opts.env, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let settled = false;
    let aborted = false;
    let killTimer: NodeJS.Timeout | undefined;
    let timeoutError: NodeJS.ErrnoException | undefined;
    const finish = (res: ExecResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      opts.signal?.removeEventListener("abort", abort);
      if (aborted) reject(opts.signal?.reason ?? Object.assign(new Error("aborted"), { name: "AbortError" }));
      else resolve(res);
    };
    const abort = (): void => {
      if (settled || aborted) return;
      aborted = true;
      child.kill("SIGTERM");
      killTimer = setTimeout(() => child.kill("SIGKILL"), 100);
      killTimer.unref();
    };
    const timer = setTimeout(() => {
      timeoutError = Object.assign(new Error("timed out"), { code: "ETIMEDOUT" });
      child.kill("SIGKILL");
    }, opts.timeoutMs);
    child.stdout.on("data", (d) => { stdout += d.toString(); });
    child.stderr.on("data", (d) => { stderr += d.toString(); });
    child.on("error", (error) => finish({ status: null, stdout, stderr, error }));
    child.on("close", (code) => finish({ status: code, stdout, stderr, error: timeoutError }));
    child.stdin.on("error", () => { /* ignore EPIPE if the child never reads stdin */ });
    if (opts.input != null) child.stdin.write(opts.input);
    child.stdin.end();
    opts.signal?.addEventListener("abort", abort, { once: true });
    if (opts.signal?.aborted) abort();
  });
}

function responseSummary(stdout: string, stderr: string): string {
  const meaningful = (text: string): string[] =>
    text
      .replace(ANSI_RE, "")
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l.length > 0 && !NOISE_MARKERS.test(l));
  const lines = meaningful(stdout);
  const last = lines.length ? lines[lines.length - 1] : meaningful(stderr).pop();
  // Strip opencode's TUI status prefix (e.g. "> build · <model>") so the reply
  // reads like the others.
  return (last ?? "")
    .replace(/^>\s*\w+\s*[·•∙]\s*/u, "")
    .replace(/^>\s*/u, "")
    .trim();
}

function truncateDetail(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, Math.max(0, max - 1))}…` : text;
}

function shellArg(arg: string): string {
  return /^[A-Za-z0-9_./:=@+-]+$/.test(arg) ? arg : `"${arg.replace(/["\\$`]/g, "\\$&")}"`;
}

function hostDebugCommand(d: AgentValidationDescriptor, piProvider: string, piStore?: string): string {
  if (!d.hostBin || !d.hostInvocation) return d.type;
  const { args, env } = d.hostInvocation({ prompt: "test", promptFileHost: "test", piProvider, piStore });
  const assignments = Object.entries(env ?? {}).map(([key, value]) => `${key}=${shellArg(value)}`);
  return [...assignments, ...[d.hostBin, ...args].map(shellArg)].join(" ");
}

/** Classify a finished run as ok/fail with a concise human detail. */
function evaluateRun(run: ExecResult): { ok: boolean; detail: string } {
  if (run.error?.code === "ETIMEDOUT") {
    return { ok: false, detail: `timed out after ${VALIDATION_TIMEOUT_MS / 1000}s` };
  }
  if (run.status !== 0) {
    const reason = (run.stderr || run.stdout || run.error?.message || "failed")
      .replace(ANSI_RE, "")
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean)
      .pop();
    return { ok: false, detail: `exit ${run.status ?? "?"}: ${truncateDetail(reason || "failed", 160)}` };
  }
  const combined = `${run.stdout}\n${run.stderr}`;
  if (FAILURE_MARKERS.test(combined)) {
    const line = combined
      .replace(ANSI_RE, "")
      .split("\n")
      .map((l) => l.trim())
      .find((l) => FAILURE_MARKERS.test(l));
    return { ok: false, detail: truncateDetail(line || "authentication/availability error", 160) };
  }
  const response = responseSummary(run.stdout, run.stderr);
  return { ok: true, detail: response ? truncateDetail(response, 200) : "(responded, no text captured)" };
}

function parseVersion(text: string): string | undefined {
  const match = text.replace(ANSI_RE, "").match(/\b(\d+\.\d+\.\d+(?:[-.][0-9A-Za-z.]+)?)\b/);
  return match?.[1];
}

/** Numeric-segment compare; returns sign of (a - b). */
function compareVersions(a: string, b: string): number {
  const pa = a.split(/[-.]/).map((n) => parseInt(n, 10) || 0);
  const pb = b.split(/[-.]/).map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i += 1) {
    const x = pa[i] ?? 0;
    const y = pb[i] ?? 0;
    if (x > y) return 1;
    if (x < y) return -1;
  }
  return 0;
}

interface ImageContext {
  image: string;
  hostDir: string;
  workspaceDir: string;
  promptFileHost: string;
  cfg: OrchestratorConfig;
  /** Provider Pi's auth check covers (see resolvePiValidationProvider). */
  piProvider: string;
}

interface AgentValidationDescriptor {
  type: string;
  imageKey: string;
  hostDirKey: keyof OrchestratorConfig;
  envKey: string;
  defaultHostDir: string;
  /** Host CLI binary name, or undefined when no host invocation is known. */
  hostBin?: string;
  /** `env` is added to the host environment, e.g. the Pi store both checks open. */
  hostInvocation?: (ctx: { prompt: string; promptFileHost: string; piProvider: string; piStore?: string }) => { args: string[]; stdin?: string; env?: Record<string, string> };
  imageInvocation: (ctx: ImageContext) => { args: string[]; stdin?: string };
  /** Args (after the image) that print the CLI version inside the container. */
  versionArgs: string[];
  /** Where the host credential dir mounts inside the container. */
  containerConfigPath: string;
  /** Interactive login command (after the image), or undefined if none exists. */
  loginArgs?: string[];
  /** Extra docker args (env / mounts) the login needs beyond the credential mount. */
  loginExtraArgs?: (cfg: OrchestratorConfig) => string[];
  /** The login signs in to one provider (Pi): loginArgs get `<provider> --no-browser|--api-key`. */
  providerLogin?: boolean;
  /** Reads a host/image run's result; defaults to {@link evaluateRun} (a prompt reply). */
  evaluate?: (run: ExecResult, ctx: { piProvider: string }) => { ok: boolean; detail: string };
}

/** Provider a Pi login uses when none is given: that of Pi's first default model. */
export const DEFAULT_PI_LOGIN_PROVIDER = getPiLoginProviders(AGENT_DEFAULTS.pi.defaultModels)[0] ?? "anthropic";

/** Pi's validation: the health check's non-refreshing credential check for one provider. */
export function piAuthCheckArgs(provider: string): string[] {
  return ["auth", "check", "--provider", provider, "--json", "--no-refresh"];
}

/** The models of a configured Pi agent (from the stack's agent configuration). */
export interface PiAgentModels {
  /** The stack's agent id, so its image check can run through the stack's health check. */
  id?: string;
  defaultModel?: string;
  supportedModels?: readonly string[];
  /** Host credential dir the agent mounts, to pick the agent validated with HOST_PI_DIR. */
  configPath?: string;
}

/**
 * The provider Pi validation checks: an explicit one (`--provider`, e.g. for a
 * standalone host-directory check), else that of the configured Pi agent's
 * default model (the agent using `hostDir` when several are configured), else
 * {@link DEFAULT_PI_LOGIN_PROVIDER}.
 */
export function resolvePiValidationProvider(
  explicit: string | undefined,
  agents: readonly PiAgentModels[] = [],
  hostDir?: string
): string {
  const chosen = explicit?.trim().toLowerCase();
  if (chosen) {
    if (!isValidAgentLoginProvider(chosen)) {
      throw new Error(`invalid Pi provider '${explicit}': use lowercase letters, digits, '.', '_' or '-'`);
    }
    return chosen;
  }
  const agent = selectPiValidationAgent(agents, hostDir);
  return (agent && getPiLoginProviders(agent.supportedModels ?? [], agent.defaultModel)[0]) ?? DEFAULT_PI_LOGIN_PROVIDER;
}

/** The configured Pi agent validation checks: the one using `hostDir`, else the first. */
export function selectPiValidationAgent<T extends PiAgentModels>(agents: readonly T[], hostDir?: string): T | undefined {
  return agents.find((candidate) => hostDir !== undefined && candidate.configPath === hostDir) ?? agents[0];
}

/**
 * The host directory a configured Pi agent's `configPath` names, resolved as
 * the runtime resolves it: a ProPR-managed login below the stack's managed
 * credential root, Pi's portable default through HOST_PI_DIR, `~` against HOME.
 */
export function resolvePiAgentStore(
  configPath: string,
  cfg: Pick<OrchestratorConfig, "hostPiDir" | "managedCredentialsDir">,
  home: string = homedir()
): string {
  const managed = getManagedAgentConfigRelativePath(configPath);
  if (managed) return join(cfg.managedCredentialsDir ?? join(home, ".propr", "agent-credentials"), managed);
  if (configPath === AGENT_DEFAULTS.pi.configPath) return cfg.hostPiDir ?? join(home, ".pi", "agent");
  if (configPath.startsWith("~")) return join(home, configPath.slice(1));
  return configPath;
}

/**
 * The enabled Pi agents of the local stack, read from its API. Best effort:
 * a stack that is not running (a standalone host-directory check) has none.
 */
export async function loadConfiguredPiAgents(cfg: Pick<OrchestratorConfig, "apiPort">): Promise<PiAgentModels[]> {
  try {
    const [{ createApiClient }, { listAgents }, { localhostServiceUrl }] = await Promise.all([
      import("../api/client.js"),
      import("../api/agents.js"),
      import("../utils/dockerPort.js"),
    ]);
    const client = await createApiClient({ baseUrl: localhostServiceUrl(cfg.apiPort), defaultTimeout: 5_000 });
    return (await listAgents(client)).agents
      .filter((agent) => agent.type === "pi" && agent.enabled)
      .map((agent) => ({ id: agent.id, defaultModel: agent.defaultModel, supportedModels: agent.supportedModels, configPath: agent.configPath }));
  } catch {
    return [];
  }
}

/** The stack's health check of one configured agent, through its local API. */
export async function checkStackAgentHealth(
  cfg: Pick<OrchestratorConfig, "apiPort">,
  agentId: string,
  signal?: AbortSignal
): ReturnType<PiAgentHealthCheck> {
  const [{ createApiClient }, { checkAgentHealth }, { localhostServiceUrl }] = await Promise.all([
    import("../api/client.js"),
    import("../api/agents.js"),
    import("../utils/dockerPort.js"),
  ]);
  const client = await createApiClient({ baseUrl: localhostServiceUrl(cfg.apiPort) });
  return checkAgentHealth(agentId, client, { timeoutMs: VALIDATION_TIMEOUT_MS, signal });
}

/**
 * Reads `pi auth check --json` through the shared result contract (the same
 * one the stack's health check uses, `parsePiAuthCheckResult` and
 * `interpretPiAuthCheckResult` in @propr/shared). Pi's exit codes overlap the
 * entrypoint's own `set -e` failures, so a run without its result line is a
 * failure whatever its exit code.
 */
function evaluatePiAuthCheck(run: ExecResult, { piProvider }: { piProvider: string }): { ok: boolean; detail: string } {
  const parsed = parsePiAuthCheckResult(run.stdout);
  if (!parsed) {
    const ev = evaluateRun(run);
    return { ok: false, detail: ev.ok ? "pi auth check printed no result" : ev.detail };
  }
  const provider = parsed.provider ?? piProvider;
  const result = interpretPiAuthCheckResult({ ...parsed, provider }, run.stderr);
  if (result.refusal) {
    return { ok: false, detail: `${provider} credentials invalid (${result.reason}): ${describePiAuthStoreRefusal(result.refusal, provider)}` };
  }
  return {
    ok: result.status === "ready",
    detail: `${provider} credentials ${result.status}${result.reason ? ` (${result.reason})` : ""}`,
  };
}

// Never let an image entrypoint chown the operator's HOST_CLAUDE_DIR.
// Starting unprivileged also protects users of older agent images.
const CLAUDE_HOST_CONFIG_USER = ["--user", "1000:1000", "-e", "HOME=/home/node", "-e", "PROPR_HOST_CLAUDE_CLI=1",
  ...Object.entries(claudeCodeConnectorEnvironment("claude")).flatMap(([name, value]) => ["-e", `${name}=${value}`])];

/** Shared `docker run` prefix (ends with the image). */
function baseArgs(
  image: string,
  hostDir: string,
  containerConfigPath: string,
  workspaceDir: string,
  opts: { agentType?: string; env?: string[]; extra?: string[]; configMode?: "ro" | "rw" } = {}
): string[] {
  return [
    "run", "--rm", "-i",
    "--security-opt", "no-new-privileges",
    ...(opts.agentType === "claude" ? ["--cap-drop", "CHOWN"] : ["--cap-add", "CHOWN"]),
    "--network", "bridge",
    // Start as root so the image entrypoints can chown the mounts and drop to
    // the node user — matching how @propr/core actually runs these images.
    // Running as the host user breaks sudo/chown/mkdir inside the containers.
    ...(opts.agentType === "claude" ? CLAUDE_HOST_CONFIG_USER : ["--user", "0:0"]),
    "-v", `${workspaceDir}:${WORKSPACE}:rw`,
    "-v", `${hostDir}:${containerConfigPath}:${opts.configMode ?? "rw"}`,
    "-e", "GH_TOKEN",
    ...(opts.agentType ? ["-e", `PROPR_AGENT_TYPE=${opts.agentType}`] : []),
    ...(opts.env ?? []),
    ...(opts.extra ?? []),
    "-w", WORKSPACE,
    image,
  ];
}

const home = homedir();

const DESCRIPTORS: AgentValidationDescriptor[] = [
  {
    type: "claude",
    imageKey: "agent",
    hostDirKey: "hostClaudeDir",
    envKey: "HOST_CLAUDE_DIR",
    defaultHostDir: join(home, ".claude"),
    hostBin: "claude",
    hostInvocation: ({ prompt }) => ({ args: [...CLAUDE_CODE_CONNECTOR_SETTINGS_ARGS, "-p", prompt, "--output-format", "text"],
      env: claudeCodeConnectorEnvironment("claude") }),
    imageInvocation: ({ image, hostDir, workspaceDir }) => ({
      args: [
        // Claude prunes ~/.claude/backups to five files on each config save;
        // keep this run's backups private so the host login's survive.
        ...baseArgs(image, hostDir, "/home/node/.claude", workspaceDir, {
          agentType: "claude",
          extra: ["--tmpfs", "/home/node/.claude/backups:rw,nosuid,nodev,noexec,size=16m"],
        }),
        "claude", ...CLAUDE_CODE_CONNECTOR_SETTINGS_ARGS, "-p", "-", "--output-format", "text", "--dangerously-skip-permissions",
      ],
      stdin: VALIDATION_PROMPT,
    }),
    versionArgs: ["claude", "--version"],
    containerConfigPath: AGENT_LOGIN_DESCRIPTORS.claude.containerConfigPath,
    loginArgs: [...AGENT_LOGIN_DESCRIPTORS.claude.command],
  },
  {
    type: "codex",
    imageKey: "agent",
    hostDirKey: "hostCodexDir",
    envKey: "HOST_CODEX_DIR",
    defaultHostDir: join(home, ".codex"),
    hostBin: "codex",
    hostInvocation: ({ prompt }) => ({ args: ["exec", "--skip-git-repo-check", prompt] }),
    imageInvocation: ({ image, hostDir, workspaceDir }) => ({
      args: [
        ...baseArgs(image, hostDir, "/home/node/.codex", workspaceDir, {
          agentType: "codex",
          extra: ["--security-opt", "seccomp=unconfined", "--security-opt", "apparmor=unconfined"],
        }),
        "codex", "exec", "--dangerously-bypass-approvals-and-sandbox", "--skip-git-repo-check", "--cd", WORKSPACE, "-",
      ],
      stdin: VALIDATION_PROMPT,
    }),
    versionArgs: ["codex", "--version"],
    containerConfigPath: AGENT_LOGIN_DESCRIPTORS.codex.containerConfigPath,
    loginArgs: [...AGENT_LOGIN_DESCRIPTORS.codex.command],
  },
  {
    type: "antigravity",
    imageKey: "agent",
    hostDirKey: "hostAntigravityDir",
    envKey: "HOST_ANTIGRAVITY_DIR",
    defaultHostDir: join(home, ".gemini"),
    hostBin: "agy",
    hostInvocation: ({ prompt }) => ({ args: ["-p", prompt] }),
    imageInvocation: ({ image, hostDir, workspaceDir }) => ({
      args: [
        ...baseArgs(image, hostDir, "/home/node/.gemini", workspaceDir, {
          agentType: "antigravity",
          env: ["-e", "ANTIGRAVITY_CLI=1", "-e", "ANTIGRAVITY_CLI_TRUST_WORKSPACE=true"],
        }),
        "/bin/bash", "-lc", 'set -e\nexec agy --dangerously-skip-permissions "$@"', "propr-antigravity",
      ],
      stdin: VALIDATION_PROMPT,
    }),
    versionArgs: ["agy", "--version"],
    containerConfigPath: AGENT_LOGIN_DESCRIPTORS.antigravity.containerConfigPath,
    // `agy` (installed via the antigravity script, not an npm global) isn't on
    // sudo's PATH when the entrypoint drops to the node user, so run it through a
    // login shell — matching the validation invocation.
    loginArgs: [...AGENT_LOGIN_DESCRIPTORS.antigravity.command],
    loginExtraArgs: () => Object.entries(AGENT_LOGIN_DESCRIPTORS.antigravity.environment)
      .flatMap(([key, value]) => ["-e", `${key}=${value}`]),
  },
  {
    type: "opencode",
    imageKey: "agent",
    hostDirKey: "hostOpencodeXdgDir",
    envKey: "HOST_OPENCODE_XDG_DIR",
    defaultHostDir: join(home, ".config", "opencode"),
    hostBin: "opencode",
    hostInvocation: ({ prompt }) => ({ args: ["run", prompt] }),
    imageInvocation: ({ image, hostDir, workspaceDir, cfg }) => {
      const opencodeDataDir = resolveOpenCodeDataDir(hostDir, cfg);
      const extra = opencodeDataDir
        ? ["-v", `${opencodeDataDir}:/home/node/.local/share/opencode:rw`, "-e", "XDG_DATA_HOME=/home/node/.local/share"]
        : [];
      return {
        args: [
          ...baseArgs(image, hostDir, "/home/node/.config/opencode", workspaceDir, { agentType: "opencode", extra }),
          "opencode", "run", VALIDATION_PROMPT,
        ],
      };
    },
    versionArgs: ["opencode", "--version"],
    containerConfigPath: AGENT_LOGIN_DESCRIPTORS.opencode.containerConfigPath,
    loginArgs: [...AGENT_LOGIN_DESCRIPTORS.opencode.command],
    loginExtraArgs: (cfg) =>
      cfg.hostOpencodeDataDir ? ["-v", `${cfg.hostOpencodeDataDir}:/home/node/.local/share/opencode:rw`] : [],
  },
  {
    type: "vibe",
    imageKey: "agent",
    hostDirKey: "hostVibeDir",
    envKey: "HOST_VIBE_DIR",
    defaultHostDir: join(home, ".vibe"),
    hostBin: "vibe",
    // Host vibe (newer CLI) uses -p; the image's vibe build uses --prompt-file.
    hostInvocation: ({ prompt }) => ({ args: ["-p", prompt] }),
    imageInvocation: ({ image, hostDir, workspaceDir, promptFileHost, cfg }) => ({
      args: [
        ...baseArgs(image, hostDir, "/home/node/.vibe", workspaceDir, {
          agentType: "vibe",
          configMode: "ro",
          env: [
            ...(cfg.mistralApiKey ? ["-e", "MISTRAL_API_KEY"] : []),
            "-e", "VIBE_SOURCE_HOME=/home/node/.vibe",
            "-e", "HOME=/tmp/propr-vibe-home",
            "-e", "VIBE_RUNTIME_HOME=/tmp/propr-vibe-home",
            "-e", "XDG_CACHE_HOME=/tmp/propr-vibe-cache",
            "-e", "XDG_CONFIG_HOME=/tmp/propr-vibe-config",
            "-e", "XDG_DATA_HOME=/tmp/propr-vibe-data",
            "-e", "XDG_STATE_HOME=/tmp/propr-vibe-state",
            "-e", "VIBE_READ_ONLY_CONFIG=1",
          ],
          extra: ["-v", `${promptFileHost}:${PROMPT_FILE}:ro`],
        }),
        "--prompt-file", PROMPT_FILE,
      ],
    }),
    versionArgs: ["--version"],
    containerConfigPath: "/home/node/.vibe",
    // Vibe has no interactive login flow here — it uses MISTRAL_API_KEY or a
    // pre-populated ~/.vibe — so loginArgs is intentionally omitted.
  },
  {
    type: "grok",
    imageKey: "agent",
    hostDirKey: "hostGrokDir",
    envKey: "HOST_GROK_DIR",
    defaultHostDir: join(home, ".grok"),
    hostBin: "grok",
    hostInvocation: ({ prompt }) => ({ args: ["-p", prompt] }),
    imageInvocation: ({ image, hostDir, workspaceDir }) => ({
      args: [...baseArgs(image, hostDir, "/home/node/.grok", workspaceDir, { agentType: "grok" }), "grok", "-p", VALIDATION_PROMPT],
    }),
    versionArgs: ["grok", "--version"],
    containerConfigPath: AGENT_LOGIN_DESCRIPTORS.grok.containerConfigPath,
    loginArgs: [...AGENT_LOGIN_DESCRIPTORS.grok.command],
  },
  {
    type: "pi",
    imageKey: "agent",
    hostDirKey: "hostPiDir",
    envKey: "HOST_PI_DIR",
    defaultHostDir: join(home, ".pi", "agent"),
    hostBin: "pi",
    // No prompt: a prompt could refresh an OAuth token, and a refresh made in
    // the container's disposable copy cannot reach the read-only source, so
    // the host login would keep a consumed refresh token. Both checks run the
    // health check's `pi auth check --no-refresh` instead: no token rotation
    // and no model tokens spent. (The version cell covers `pi --version`.)
    // The host check opens the store the image check mounts, not the shell's default.
    hostInvocation: ({ piProvider, piStore }) => ({ args: piAuthCheckArgs(piProvider), ...(piStore ? { env: { PI_CODING_AGENT_DIR: piStore } } : {}) }),
    imageInvocation: ({ image, hostDir, workspaceDir, piProvider }) => ({
      args: [
        // Read-only, as for the health check: nothing is refreshed, so the
        // entrypoint's write-back has nothing to write.
        ...baseArgs(image, hostDir, AGENT_LOGIN_DESCRIPTORS.pi.containerConfigPath, workspaceDir, {
          agentType: "pi",
          configMode: "ro",
          env: ["-e", `PROPR_PI_SOURCE_DIR=${AGENT_LOGIN_DESCRIPTORS.pi.containerConfigPath}`],
        }),
        "pi", ...piAuthCheckArgs(piProvider),
      ],
    }),
    evaluate: evaluatePiAuthCheck,
    versionArgs: ["pi", "--version"],
    containerConfigPath: AGENT_LOGIN_DESCRIPTORS.pi.containerConfigPath,
    loginArgs: [...AGENT_LOGIN_DESCRIPTORS.pi.command],
    providerLogin: true,
    // Login mode writes auth.json straight into the mounted dir (no disposable copy).
    loginExtraArgs: () => Object.entries(AGENT_LOGIN_DESCRIPTORS.pi.environment)
      .flatMap(([key, value]) => ["-e", `${key}=${value}`]),
  },
];

// Configured images may be digest-pinned (`propr/agent:<sha>@sha256:…`).
// `docker images -q <ref>` only filters by repository/tag and never matches that
// combined reference, so presence is decided by `docker image inspect`, which
// resolves the exact configured reference. Only a successful inspect that
// reports an image ID counts; a nonzero exit, spawn error or timeout is absent.
function imageInspectArgs(image: string): string[] {
  return ["image", "inspect", "--format", "{{.Id}}", image];
}

function inspectFoundImage(result: { status: number | null; stdout?: string | null }): boolean {
  return result.status === 0 && (result.stdout ?? "").trim().length > 0;
}

/** Whether the exact configured image reference (tagged or digest-pinned) is present locally. */
export function localImagePresent(orch: Pick<OrchestratorModule, "docker">, image: string): boolean {
  return inspectFoundImage(orch.docker(imageInspectArgs(image), { capture: true }));
}

async function imagePresent(orch: OrchestratorModule, tag: string, signal?: AbortSignal): Promise<boolean> {
  return inspectFoundImage(await orch.dockerAsync(imageInspectArgs(tag), { timeout: VERSION_TIMEOUT_MS, signal }));
}

function commandExists(bin: string): boolean {
  return spawnSync("which", [bin], { encoding: "utf-8" }).status === 0;
}

function validateBindPath(name: string, value?: string): string | null {
  if (!value || !isAbsolute(value) || value.includes("~") || /[\0\r\n]/.test(value)) {
    return `${name} must be an absolute path without '~' or control characters (requires Linux host paths)`;
  }
  if (value.includes(":")) {
    return `${name} cannot contain ':' because it is used in a Docker bind mount (requires Linux — Windows-style paths like C:\\... are not supported)`;
  }
  return null;
}

function inferOpenCodeDataDir(configDir: string): string | undefined {
  const normalized = configDir.replace(/\/+$/, "");
  if (!normalized.endsWith("/.config/opencode")) return undefined;
  return `${normalized.slice(0, -"/.config/opencode".length)}/.local/share/opencode`;
}

function resolveOpenCodeDataDir(configDir: string, cfg: OrchestratorConfig): string | undefined {
  if (cfg.hostOpencodeDataDir) return cfg.hostOpencodeDataDir;
  const inferred = inferOpenCodeDataDir(configDir);
  return inferred && existsSync(inferred) ? inferred : undefined;
}

export interface AgentCell {
  status: CheckStatus;
  detail: string;
  fix?: string;
}

/** Streamed per-cell result, emitted as each check resolves. */
export type AgentCellUpdate =
  | { field: "version"; hostVersion?: string; imageVersion?: string; drift?: "older" | "newer" }
  | { field: "host"; cell: AgentCell }
  | { field: "image"; cell: AgentCell };

export interface ValidateAgentsOptions {
  /** Restrict validation to these agent types (defaults to configured stack agents). */
  agents?: string[];
  /** Progress callback fired once before the parallel run (plain renderer). */
  onProgress?: (message: string) => void;
  /** Fired as each agent cell (version/host/image) resolves, for live rendering. */
  onUpdate?: (agent: string, update: AgentCellUpdate) => void;
  /** Skip the billable host invocation; setup uses the worker image as truth. */
  skipHost?: boolean;
  /** Cancel and reap live host and image checks. */
  signal?: AbortSignal;
  /** Pi provider to check (`--provider`); overrides the configured default model's. */
  piProvider?: string;
  /** Configured Pi agents, whose default model picks the provider to check. */
  loadPiAgents?: () => Promise<readonly PiAgentModels[]>;
  /**
   * The stack's health check of a configured agent. With it, the image check of
   * a configured Pi agent (no --provider) runs there, with the credentials its
   * tasks use, including provider API keys from its Settings env vars.
   */
  checkPiAgentHealth?: PiAgentHealthCheck;
}

/** The agent types that would be validated for the given filter (for seeding a live view). */
export function agentTypesFor(filter?: string[], cfg?: OrchestratorConfig): string[] {
  const normalized = normalizeAgentFilter(filter);
  const selected = normalized.length ? DESCRIPTORS.filter((d) => normalized.includes(d.type)) : configuredDescriptors(cfg);
  return selected.map((d) => d.type);
}

function normalizeAgentFilter(filter?: string[]): string[] {
  return Array.from(new Set((filter ?? []).map((agent) => agent.trim().toLowerCase()).filter(Boolean)));
}

export function validateAgentFilter(filter?: string[]): { agents: string[]; unknown: string[] } {
  const known = new Set(DESCRIPTORS.map((d) => d.type));
  const agents = normalizeAgentFilter(filter);
  return { agents, unknown: agents.filter((agent) => !known.has(agent)) };
}

export function validAgentTypes(): string[] {
  return DESCRIPTORS.map((d) => d.type);
}

function configuredDescriptors(cfg?: OrchestratorConfig): AgentValidationDescriptor[] {
  if (!cfg) return DESCRIPTORS;
  return DESCRIPTORS.filter((d) => {
    const hasImage = Boolean(cfg.images[d.imageKey]);
    const hasCredentialMount = Boolean(cfg[d.hostDirKey]);
    const hasApiOnlyCredential = d.type === "vibe" && Boolean(cfg.mistralApiKey);
    return hasImage && (hasCredentialMount || hasApiOnlyCredential);
  });
}

async function mapWithConcurrency<T, R>(items: T[], limit: number, mapper: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next;
      next += 1;
      results[index] = await mapper(items[index]);
    }
  });
  await Promise.all(workers);
  return results;
}

/** Preserve Promise.all's first rejection, but do not return until every started operation settles. */
async function settleAllPreservingFailure<T extends readonly unknown[] | []>(
  values: T
): Promise<{ -readonly [P in keyof T]: Awaited<T[P]> }> {
  try {
    return await Promise.all(values);
  } catch (error) {
    await Promise.allSettled(values);
    throw error;
  }
}

export interface AgentValidationRow {
  type: string;
  hostVersion?: string;
  imageVersion?: string;
  drift?: "older" | "newer"; // image relative to host (only when both known and differ)
  host?: AgentCell; // undefined when the agent has no known host invocation
  image: AgentCell;
}

async function versionInfo(
  d: AgentValidationDescriptor,
  image: string | undefined,
  orch: OrchestratorModule,
  signal?: AbortSignal
): Promise<{ host?: string; image?: string; drift?: "older" | "newer" }> {
  const hostPromise = d.hostBin && commandExists(d.hostBin)
    ? execAsync(d.hostBin, ["--version"], { timeoutMs: VERSION_TIMEOUT_MS, signal }).then((r) => parseVersion(`${r.stdout}\n${r.stderr}`))
    : Promise.resolve(undefined);
  const imagePromise = image
    ? imagePresent(orch, image, signal).then(present => present
      ? execAsync("docker", ["run", "--rm", "--network=none", "-e", `PROPR_AGENT_TYPE=${d.type}`, image, ...d.versionArgs], { timeoutMs: VERSION_TIMEOUT_MS, signal })
        .then((r) => parseVersion(`${r.stdout}\n${r.stderr}`))
      : undefined)
    : Promise.resolve(undefined);
  const [host, img] = await settleAllPreservingFailure([hostPromise, imagePromise]);
  const drift = host && img && host !== img ? (compareVersions(img, host) < 0 ? "older" : "newer") : undefined;
  return { host, image: img, drift };
}

function versionText(row: AgentValidationRow): string {
  const parts: string[] = [];
  if (row.hostVersion) parts.push(`host ${row.hostVersion}`);
  if (row.imageVersion) parts.push(`image ${row.imageVersion}`);
  if (parts.length === 0) return "version not detected";
  return `${parts.join(" / ")}${row.drift ? ` (image ${row.drift})` : ""}`;
}

/** Flatten structured rows into CheckResults (for --json and exit-code logic). */
export function agentRowsToChecks(rows: AgentValidationRow[]): CheckResult[] {
  const out: CheckResult[] = [];
  for (const row of rows) {
    const versionDetected = Boolean(row.hostVersion || row.imageVersion);
    out.push({ name: `Version: ${row.type}`, status: versionDetected ? "ok" : "warn", detail: versionText(row), group: "Agents" });
    if (row.host) out.push({ name: `Host: ${row.type}`, status: row.host.status, detail: row.host.detail, group: "Agents", ...(row.host.fix ? { fix: row.host.fix } : {}) });
    out.push({ name: `Image: ${row.type}`, status: row.image.status, detail: row.image.detail, group: "Agents", ...(row.image.fix ? { fix: row.image.fix } : {}) });
  }
  return out;
}

/**
 * Validate configured agents by default — version (host vs image), host CLI
 * call, image call. Explicit --agents can still request any known agent.
 */
/**
 * Whether the Antigravity file token exists under `hostDir`. A permission
 * error is `inaccessible`, not `absent`: an `antigravity-cli` directory owned
 * by another user (mode 0700) can still hold a token the root-started
 * container reads. Checks presence only; the token is never read.
 */
export function probeAntigravityToken(hostDir: string): "present" | "absent" | "inaccessible" {
  try {
    return statSync(join(hostDir, ANTIGRAVITY_TOKEN_FILE)).isFile() ? "present" : "absent";
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ENOENT" || code === "ENOTDIR" ? "absent" : "inaccessible";
  }
}

export async function validateAgents(
  orch: OrchestratorModule,
  cfg: OrchestratorConfig,
  options: ValidateAgentsOptions = {}
): Promise<AgentValidationRow[]> {
  options.signal?.throwIfAborted();
  const { agents, unknown } = validateAgentFilter(options.agents);
  if (unknown.length > 0) {
    throw new Error(`unknown agent type${unknown.length === 1 ? "" : "s"} '${unknown.join(", ")}'. Valid agents: ${validAgentTypes().join(", ")}`);
  }
  const selected = agents.length
    ? DESCRIPTORS.filter((d) => agents.includes(d.type))
    : configuredDescriptors(cfg);
  // Both Pi checks cover the same provider and open the same store: the
  // operator's provider with HOST_PI_DIR, else the configured agent's default
  // model's provider with that agent's own store, else the default login
  // provider with HOST_PI_DIR.
  let piProvider = DEFAULT_PI_LOGIN_PROVIDER;
  let piStore = cfg.hostPiDir;
  let piAgentId: string | undefined;
  if (selected.some((d) => d.type === "pi")) {
    if (options.piProvider?.trim()) {
      piProvider = resolvePiValidationProvider(options.piProvider);
    } else {
      const agents = (await options.loadPiAgents?.().catch(() => []) ?? [])
        .map((agent) => ({ ...agent, configPath: agent.configPath ? resolvePiAgentStore(agent.configPath, cfg) : undefined }));
      piProvider = resolvePiValidationProvider(undefined, agents, cfg.hostPiDir);
      const piAgent = selectPiValidationAgent(agents, cfg.hostPiDir);
      piStore = piAgent?.configPath ?? piStore;
      piAgentId = piAgent?.id;
    }
  }
  // `propr agent login pi` writes the host Pi dir; it repairs the checked
  // store only when that is the store (a managed agent dir is not).
  const piLoginDir = cfg.hostPiDir ?? join(home, ".pi", "agent");
  const piHostLoginTargetsStore = piStore !== undefined && resolve(piStore) === resolve(piLoginDir);
  options.signal?.throwIfAborted();

  const tmp = mkdtempSync(join(tmpdir(), "propr-validate-"));
  const workspaceDir = join(tmp, "workspace");
  mkdirSync(workspaceDir, { recursive: true });
  const promptFileHost = join(tmp, "prompt.txt");
  writeFileSync(promptFileHost, `${VALIDATION_PROMPT}\n`);

  const runHost = async (d: AgentValidationDescriptor): Promise<AgentCell | undefined> => {
    if (options.skipHost) return undefined;
    if (!d.hostInvocation || !d.hostBin) return undefined;
    if (!commandExists(d.hostBin)) {
      return { status: "warn", detail: `${d.hostBin} not installed on host — skipped` };
    }
    const { args, stdin, env } = d.hostInvocation({ prompt: VALIDATION_PROMPT, promptFileHost, piProvider, piStore });
    const run = await execAsync(d.hostBin, args, {
      input: stdin,
      cwd: workspaceDir,
      ...(env ? { env: { ...process.env, ...env } } : {}),
      timeoutMs: VALIDATION_TIMEOUT_MS,
      signal: options.signal,
    });
    const ev = (d.evaluate ?? evaluateRun)(run, { piProvider });
    return { status: ev.ok ? "ok" : "fail", detail: ev.detail, ...(ev.ok ? {} : { fix: `Run \`${hostDebugCommand(d, piProvider, piStore)}\` on the host to debug ${d.type} auth.` }) };
  };

  const runImage = async (d: AgentValidationDescriptor, image: string | undefined, hostDir: string | undefined): Promise<AgentCell> => {
    if (!image || !await imagePresent(orch, image, options.signal)) {
      return { status: "warn", detail: `image ${image ?? d.imageKey} not present — skipped` };
    }
    if (!hostDir) {
      return {
        status: "warn",
        detail: `${d.envKey} is not set — image validation skipped because the stack will not mount ${d.defaultHostDir}`,
        fix: `Set ${d.envKey} in .env or run \`propr check --fix\` to add a detected credential directory.`,
      };
    }
    const invalidHostDir = validateBindPath(d.envKey, hostDir);
    if (invalidHostDir) {
      return { status: "warn", detail: `${invalidHostDir} — image validation skipped` };
    }
    if (!existsSync(hostDir)) {
      return { status: "warn", detail: `credentials dir ${hostDir} not found — skipped` };
    }
    if (d.type === "opencode" && !resolveOpenCodeDataDir(hostDir, cfg)) {
      return {
        status: "warn",
        detail: `OpenCode config is mounted but auth data dir was not found for ${hostDir}`,
        fix: "Set HOST_OPENCODE_DATA_DIR to the host OpenCode data path (usually ~/.local/share/opencode).",
      };
    }
    // agy keeps desktop logins in the OS keyring; without the file token the
    // container cannot sign in, so skip the billable run and name the fix.
    const antigravityKeyringLogin = d.type === "antigravity" && existsSync(join(home, ANTIGRAVITY_KEYRING_MARKER_FILE));
    if (d.type === "antigravity" && probeAntigravityToken(hostDir) === "absent") {
      return {
        status: "fail",
        detail: `${join(hostDir, ANTIGRAVITY_TOKEN_FILE)} not found — the container has no Antigravity login`,
        fix: antigravityMissingLoginReason({ keyringMarkerDetected: antigravityKeyringLogin }),
      };
    }
    const { args, stdin } = d.imageInvocation({ image, hostDir, workspaceDir, promptFileHost, cfg, piProvider });
    const run = await execAsync("docker", args, {
      input: stdin,
      env: d.type === "vibe" && cfg.mistralApiKey ? { ...process.env, MISTRAL_API_KEY: cfg.mistralApiKey } : undefined,
      timeoutMs: VALIDATION_TIMEOUT_MS,
      signal: options.signal,
    });
    const ev = (d.evaluate ?? evaluateRun)(run, { piProvider });
    const loginHint = d.type === "pi"
      ? ` ${piCredentialRecoveryHint(piProvider, piAgentId, piHostLoginTargetsStore)}`
      : d.loginArgs ? ` Re-authenticate with: propr agent login ${d.type}.` : "";
    const loginFailure = d.type === "antigravity" && !ev.ok
      ? antigravityLoginFailureReason(`${run.stdout}\n${run.stderr}`, { keyringMarkerDetected: antigravityKeyringLogin })
      : undefined;
    if (loginFailure) return { status: "fail", detail: ev.detail, fix: loginFailure };
    return {
      status: ev.ok ? "ok" : "fail",
      detail: ev.detail,
      ...(ev.ok ? {} : { fix: `Check ${d.type} auth/mounts (creds: ${hostDir}).${loginHint} If "Host: ${d.type}" passed but this failed, it's a credential mount/config issue.` }),
    };
  };

  try {
    if (selected.length === 0) {
      options.onProgress?.("no configured agents found; set agent credential mounts in .env or pass --agents to validate a specific agent");
      return [];
    }
    options.onProgress?.(`running checks for ${selected.length} configured agent${selected.length === 1 ? "" : "s"} (one agent at a time)…`);
    return await mapWithConcurrency(selected, AGENT_VALIDATION_CONCURRENCY, async (d) => {
        const image = cfg.images[d.imageKey];
        let hostDir = d.type === "pi" ? piStore : cfg[d.hostDirKey] as string | undefined;
        if (d.type === "vibe" && !hostDir && cfg.mistralApiKey) {
          hostDir = join(tmp, "vibe-config");
          mkdirSync(hostDir, { recursive: true, mode: 0o700 });
        }
        // Emit each cell as it resolves so a live view can fill the table in.
        options.signal?.throwIfAborted();
        const versionP = versionInfo(d, image, orch, options.signal).then((v) => {
          options.onUpdate?.(d.type, { field: "version", hostVersion: v.host, imageVersion: v.image, drift: v.drift });
          return v;
        });
        const hostP = runHost(d).then((h) => {
          options.onUpdate?.(d.type, { field: "host", cell: h ?? { status: "warn", detail: "no host CLI invocation" } });
          return h;
        });
        // A configured Pi agent is checked by the stack with its tasks' credentials;
        // a standalone host-directory check (or --provider) mounts the dir here.
        const imageCheck = d.type === "pi" && piAgentId && options.checkPiAgentHealth
          ? runConfiguredPiAgentCheck(options.checkPiAgentHealth, piAgentId, piProvider, options.signal, piHostLoginTargetsStore)
          : runImage(d, image, hostDir);
        const imageP = imageCheck.then((i) => {
          options.onUpdate?.(d.type, { field: "image", cell: i });
          return i;
        });
        const [version, host, imageResult] = await settleAllPreservingFailure([versionP, hostP, imageP]);
        return { type: d.type, hostVersion: version.host, imageVersion: version.image, drift: version.drift, host, image: imageResult };
      });
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

export interface AgentLoginPlan {
  image: string;
  hostDir: string;
  dockerArgs: string[];
}

/** Agent types that support an interactive login through their image. */
export function loginableAgents(): string[] {
  return [...LOGINABLE_AGENT_TYPES];
}

/**
 * Build the interactive `docker run` invocation that logs the user into an agent
 * through its image, writing credentials to the mounted host directory. The
 * caller runs the returned dockerArgs with inherited stdio (-it).
 */
export function planAgentLogin(
  type: string,
  cfg: OrchestratorConfig,
  workspaceDir: string,
  validateDockerBindPath: (name: string, value?: string, opts?: { containerPath?: boolean }) => string | null = validateBindPath,
  loginOptions: AgentLoginOptions = {}
): { plan?: AgentLoginPlan; error?: string } {
  const d = DESCRIPTORS.find((x) => x.type === type);
  if (!d) return { error: `unknown agent '${type}'` };
  if (!d.loginArgs) {
    return { error: `${type} has no interactive login — authenticate via its API key (e.g. MISTRAL_API_KEY) or a pre-populated ${d.defaultHostDir}` };
  }
  let loginArgs: string[];
  if (d.providerLogin) {
    try {
      loginArgs = buildAgentLoginCommand(AGENT_LOGIN_DESCRIPTORS.pi, {
        provider: loginOptions.provider?.trim() || DEFAULT_PI_LOGIN_PROVIDER,
        apiKey: loginOptions.apiKey,
      });
    } catch (error) {
      return { error: (error as Error).message };
    }
  } else if (loginOptions.provider || loginOptions.apiKey) {
    return { error: `${type} login does not take --provider or --api-key` };
  } else {
    loginArgs = d.loginArgs;
  }
  const image = cfg.images[d.imageKey];
  if (!image) return { error: `no image configured for ${type}` };
  const hostDir = (cfg[d.hostDirKey] as string | undefined) ?? d.defaultHostDir;
  const invalidHostDir = validateDockerBindPath(d.envKey, hostDir);
  if (invalidHostDir) return { error: invalidHostDir };
  const invalidWorkspaceDir = validateDockerBindPath("workspace", workspaceDir);
  if (invalidWorkspaceDir) return { error: invalidWorkspaceDir };

  const dockerArgs = [
    "run", "--rm", "-it",
    "--security-opt", "no-new-privileges",
    ...(d.type === "claude" ? ["--cap-drop", "CHOWN"] : ["--cap-add", "CHOWN"]),
    "--network", "bridge",
    ...(d.type === "claude" ? CLAUDE_HOST_CONFIG_USER : ["--user", "0:0"]),
    "-v", `${workspaceDir}:${WORKSPACE}:rw`,
    "-v", `${hostDir}:${d.containerConfigPath}:rw`,
    "-e", "GH_TOKEN",
    "-e", `PROPR_AGENT_TYPE=${d.type}`,
    ...(d.loginExtraArgs?.(cfg) ?? []),
    "-w", WORKSPACE,
    image,
    ...loginArgs,
  ];
  return { plan: { image, hostDir, dockerArgs } };
}

// ---------------------------------------------------------------------------
// Agent Tank — subscription usage (optional, external `agent-tank` CLI)
// ---------------------------------------------------------------------------

export interface AgentTankUsage {
  installed: boolean;
  version?: string;
  /** Unvalidated JSON emitted by the external Agent Tank process. */
  usage?: unknown;
  error?: string;
}

/**
 * Read subscription usage from the external `agent-tank` CLI (if installed),
 * via `agent-tank --once --json`. Tracks Claude/Codex/Antigravity plan limits;
 * never throws. Slow (it runs each CLI's /usage), so callers run it concurrently.
 */
export async function getAgentTankUsage(): Promise<AgentTankUsage> {
  if (!commandExists("agent-tank")) return { installed: false };

  const ver = await execAsync("agent-tank", ["--version"], { timeoutMs: 10_000 });
  const version = parseVersion(`${ver.stdout}\n${ver.stderr}`);

  const res = await execAsync("agent-tank", ["--once", "--json"], { timeoutMs: 90_000 });
  if (res.error?.code === "ETIMEDOUT") return { installed: true, version, error: "timed out reading usage" };
  try {
    const data: unknown = JSON.parse(res.stdout.trim());
    return { installed: true, version, usage: data };
  } catch {
    const reason = (res.stderr || res.stdout || "could not parse agent-tank output").trim().split("\n").pop();
    return { installed: true, version, error: (reason || "could not parse agent-tank output").slice(0, 160) };
  }
}
