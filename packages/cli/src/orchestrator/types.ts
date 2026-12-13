/**
 * Type definitions for the shared stack orchestrator
 * (docker/launcher/orchestrator.mjs).
 *
 * The orchestrator core is a dependency-free `.mjs` module shared with the
 * production launcher image. The CLI imports it at runtime via `loadOrchestrator`
 * (see ./index.ts) and types it with the `OrchestratorModule` interface below.
 * Keep this in sync with orchestrator.mjs's exports.
 */

import type { ChildProcess } from "node:child_process";

/** A resolved, frozen stack configuration. */
export interface OrchestratorConfig {
  readonly stack: string;
  readonly network: string;
  readonly envFileLocal: string;
  readonly envFileHost?: string;
  /** Explicit NODE_ENV read from the stack env file, if present. */
  readonly nodeEnv?: string;
  readonly validateHostPaths: boolean;
  readonly hostData?: string;
  readonly hostLogs?: string;
  readonly hostRepos?: string;
  readonly managedCredentialsDir?: string;
  readonly apiPort: string;
  readonly uiPort: string;
  readonly docsPort: string;
  readonly redisExternalPort: string;
  readonly docsEnabled: boolean;
  readonly apiRateLimitMax: string;
  readonly apiRateLimitWindowMs: string;
  readonly authRateLimitMax: string;
  readonly authRateLimitWindowMs: string;
  readonly webhookRateLimitMax: string;
  readonly webhookRateLimitWindowMs: string;
  readonly webPushVapidSubject?: string;
  readonly webPushVapidPublicKey?: string;
  /** Secret server-side half of the VAPID pair; never render this value. */
  readonly webPushVapidPrivateKey?: string;
  readonly hostClaudeDir?: string;
  /** Host `.claude.json` mounted read-only to seed agent containers (HOST_CLAUDE_JSON or the file next to hostClaudeDir). */
  readonly hostClaudeJson?: string;
  /** True when hostClaudeJson came from an explicit HOST_CLAUDE_JSON. */
  readonly hostClaudeJsonExplicit?: boolean;
  readonly hostCodexDir?: string;
  readonly hostAntigravityDir?: string;
  readonly hostOpencodeXdgDir?: string;
  readonly hostOpencodeDataDir?: string;
  readonly hostVibeDir?: string;
  readonly vibePromptCacheDir: string;
  readonly hostVibePromptCacheDir?: string;
  /** Host Pi agent dir (HOST_PI_DIR, usually ~/.pi/agent), mounted writable for OAuth refresh write-back. */
  readonly hostPiDir?: string;
  readonly hostGrokDir?: string;
  readonly hostGhPrivateKey?: string;
  readonly uiTunnelEnabled: boolean;
  readonly uiTunnelToken?: string;
  readonly proprInstanceId?: string;
  /** Whether envFileLocal may be read as Docker reads it (false for pre-parsed env values). */
  readonly envFileDockerLiteral: boolean;
  readonly uiPublicApiUrl?: string;
  readonly cloudflaredImage: string;
  /** Immediate socket peers whose forwarded client/protocol headers the API trusts. */
  readonly trustedProxyPeers?: string;
  /** Public origin injected into the running API container. */
  readonly apiPublicUrl: string;
  /**
   * Hosted UI origin allowed by CORS/redirects. Always resolves to a value:
   * an explicit FRONTEND_URL, the hosted origin in tunnel mode, or the
   * localhost UI default for local development.
   */
  readonly frontendUrl: string;
  readonly ghOauthCallbackUrl: string;
  /**
   * Stack profile: `full` (default, one container per component plus the UI
   * container) or `minimal` (redis + one all-in-one app container whose API
   * serves the UI). Unknown values are rejected by validateEnv.
   */
  readonly profile: string;
  /** All-in-one indexing placement: `inline` (default), `separate`, or `off`. */
  readonly indexingMode: string;
  readonly mistralApiKey?: string;
  readonly vibeConfigPath?: string;
  readonly piConfigPath?: string;
  readonly manifest: { version: string; images: Record<string, string> } & Record<string, unknown>;
  readonly images: Record<string, string>;
  readonly manifestPath: string;
  /** CLI-only provenance: an embedding host, not the stack root, selected this manifest. */
  readonly usesConfiguredManifest?: boolean;
  /** Published digest-pinned managed agent image bound by a Desktop runtime manifest. */
  readonly managedAgent?: { readonly image: string; readonly sourceRevision: string };
  /** Pin that replaces the legacy generated AGENT_DOCKER_IMAGE default inside app containers. */
  readonly agentDockerImageOverride?: string;
}

/** State of a single service container, derived from `docker ps`. */
export interface ServiceState {
  name: string;
  service: string;
  exists: boolean;
  running: boolean;
  state: string;
  status: string;
  ports: string;
}

/** Full-stack status snapshot. */
export interface StackStatus {
  stack: string;
  network: string;
  running: boolean;
  services: ServiceState[];
}

/** Hosted UI tunnel diagnostics surfaced by `propr status`. */
export interface TunnelStatus {
  /** Tunnel turned on by resolved config (token present or explicit flag). */
  enabled: boolean;
  /** A tunnel token is present. */
  configured: boolean;
  /** The cloudflared sidecar container is running. */
  running: boolean;
  /** Expected public proxy URL, or null when it cannot be derived. */
  publicApiUrl: string | null;
  /** Best-effort <publicApiUrl>/api/status probe; null when there is no URL to probe. */
  reachable: boolean | null;
}

/** Result of validating host paths / vibe / pi settings. */
export interface ValidationResult {
  ok: boolean;
  errors: string[];
  warnings: string[];
}

export type ImageFreshnessResult =
  | { status: "missing"; tag: string }
  | { status: "current"; tag: string; localDigests: string[]; remoteDigest: string; remoteDigests?: string[] }
  | { status: "stale"; tag: string; localDigests: string[]; remoteDigest: string; remoteDigests?: string[] }
  | { status: "unknown"; tag: string; localDigests?: string[]; error: string; localOnly?: boolean; skipped?: boolean };

export interface DockerCommandOptions {
  capture?: boolean;
  timeout?: number;
  env?: NodeJS.ProcessEnv;
  maxBuffer?: number;
}

export interface DockerCommandResult {
  status: number | null;
  stdout: string;
  stderr: string;
  error?: Error & { code?: string };
  signal?: NodeJS.Signals | null;
}

export interface StackStatusInspection {
  result: DockerCommandResult;
  status?: StackStatus;
}

export interface ResolveHostConfigOptions {
  rootDir?: string;
  env?: NodeJS.ProcessEnv;
  manifestPath?: string;
  cliOverrides?: Record<string, unknown>;
}

export interface ResolveConfigOverrides extends Partial<OrchestratorConfig> {
  envFileValues?: Readonly<Record<string, string>>;
}

export interface OnLogOption {
  onLog?: (line: string) => void;
  pull?: boolean;
  freshnessCache?: Map<string, ImageFreshnessResult>;
  signal?: AbortSignal;
}

/** Public surface of orchestrator.mjs consumed by the CLI. */
export interface OrchestratorModule {
  resolveConfig(env?: NodeJS.ProcessEnv, overrides?: ResolveConfigOverrides): OrchestratorConfig;
  resolveHostConfig(opts?: ResolveHostConfigOptions): OrchestratorConfig;
  readEnvFile(envFilePath: string): Record<string, string>;
  parseEnvFileContents(contents: string): Record<string, string>;
  validateEnv(cfg: OrchestratorConfig): ValidationResult;
  validateDockerBindPath(name: string, value?: string, opts?: { containerPath?: boolean }): string | null;

  dockerAvailable(): boolean;
  inspectImageFreshness(tag: string, opts?: { skipRemoteCheck?: boolean }): ImageFreshnessResult;
  inspectImageFreshnessAsync(tag: string, opts?: { skipRemoteCheck?: boolean; signal?: AbortSignal }): Promise<ImageFreshnessResult>;
  managedAgentImageOverride(agent: OrchestratorConfig["managedAgent"], envImage?: string): string | undefined;
  tagAgentLatest(key: string, imageTag: string): void;
  ensureNetwork(cfg: OrchestratorConfig, onLog?: (line: string) => void): void;
  ensureNetworkAsync(cfg: OrchestratorConfig, onLog?: (line: string) => void, signal?: AbortSignal): Promise<void>;
  ensureServiceImage(
    cfg: OrchestratorConfig,
    service: string,
    onLog?: (line: string) => void,
    opts?: { freshnessCache?: Map<string, ImageFreshnessResult> }
  ): void;
  pullImages(
    cfg: OrchestratorConfig,
    opts?: { onLog?: (line: string) => void; env?: NodeJS.ProcessEnv }
  ): { failedAgentImages: string[]; strictAgentPull: boolean };

  readonly SERVICES: readonly string[];
  readonly CORE_SERVICES: readonly string[];
  readonly TOGGLE_SERVICES: readonly string[];
  readonly ALL_IN_ONE_SERVICE: string;
  readonly STACK_PROFILES: readonly string[];
  /** Services a stack start brings up for cfg.profile, in dependency order. */
  stackServicesToStart(
    cfg: OrchestratorConfig,
    opts?: { ui?: boolean; docs?: boolean; tunnel?: boolean }
  ): string[];

  isStackRunning(cfg: OrchestratorConfig): boolean;
  isStackRunningAsync(cfg: OrchestratorConfig, signal?: AbortSignal): Promise<boolean>;
  isStackReplacementPending(cfg: OrchestratorConfig): boolean;
  replaceStackContainersAsync(
    cfg: OrchestratorConfig,
    opts?: { onLog?: (line: string) => void; signal?: AbortSignal }
  ): Promise<void>;

  startService(cfg: OrchestratorConfig, service: string, opts?: OnLogOption): ServiceState | undefined;
  startServiceAsync(cfg: OrchestratorConfig, service: string, opts?: OnLogOption): Promise<ServiceState | undefined>;
  runMigrationPhase(
    cfg: OrchestratorConfig,
    opts?: { onLog?: (line: string) => void; freshnessCache?: Map<string, ImageFreshnessResult> }
  ): void;
  runMigrationPhaseAsync(
    cfg: OrchestratorConfig,
    opts?: { onLog?: (line: string) => void; freshnessCache?: Map<string, ImageFreshnessResult>; signal?: AbortSignal }
  ): Promise<void>;
  stopService(cfg: OrchestratorConfig, service: string, opts?: { remove?: boolean; onLog?: (line: string) => void }): void;
  startStack(
    cfg: OrchestratorConfig,
    opts?: { ui?: boolean; docs?: boolean; tunnel?: boolean; onLog?: (line: string) => void }
  ): StackStatus;
  startStackAsync(
    cfg: OrchestratorConfig,
    opts?: { ui?: boolean; docs?: boolean; tunnel?: boolean; onLog?: (line: string) => void; signal?: AbortSignal }
  ): Promise<StackStatus>;
  stopStack(
    cfg: OrchestratorConfig,
    opts?: { remove?: boolean; removeNetwork?: boolean; onLog?: (line: string) => void }
  ): { failed: string[] };

  getStackStatus(cfg: OrchestratorConfig, opts?: { timeout?: number }): StackStatus;
  inspectStackStatus(
    cfg: OrchestratorConfig,
    opts?: { timeout?: number; env?: NodeJS.ProcessEnv }
  ): StackStatusInspection;
  getStackStatusAsync(cfg: OrchestratorConfig, signal?: AbortSignal): Promise<StackStatus>;
  /** Pure parse of `docker ps` tab-separated output into per-service state. */
  parseStackStatus(cfg: OrchestratorConfig, stdout: string): StackStatus;
  getTunnelStatus(cfg: OrchestratorConfig, stackStatus?: StackStatus): Promise<TunnelStatus>;
  getServiceState(cfg: OrchestratorConfig, service: string, opts?: { timeout?: number }): ServiceState | undefined;
  getServiceLogs(
    cfg: OrchestratorConfig,
    service: string,
    opts?: { follow?: boolean; tail?: number | string; stdio?: unknown }
  ): ChildProcess;

  containerExists(cfg: OrchestratorConfig, name: string): boolean;
  docker(args: string[], opts?: DockerCommandOptions): DockerCommandResult;
  dockerAsync(args: string[], opts?: { timeout?: number; signal?: AbortSignal; env?: NodeJS.ProcessEnv }): Promise<DockerCommandResult>;
}
