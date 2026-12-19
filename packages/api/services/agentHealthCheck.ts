import type { DotPendingWork } from './dotPendingWork.js';
import type { DotSetupChecklist, DotSetupChecks, DotWorkerSetup } from './dotSetupChecklist.js';
import type { Agent, AgentConfig, AgentCredentialCheckResult, DotWorkerSetupStatus, RemoteRuntimeReadiness } from '@propr/core';
import { checkStoredPiCredentials, effectiveAgentBaseImage, redactSecrets } from '@propr/core';
import { AGENT_MODELS, getAntigravityCompatibilityRoute } from '@propr/shared';

// Prefer inexpensive, quick models already offered by this configuration.
// Codex login accounts may not offer API-only nano models, so prefer Luna.
const PROBE_MODELS: Record<Exclude<AgentConfig['type'], 'pi' | 'dot'>, string[]> = {
  claude: ['claude-haiku-5-5', 'claude-haiku-4-5-20251001', ...AGENT_MODELS.claude.map(model => model.id).filter(id => id.includes('sonnet'))],
  grok: ['grok-4.7'],
  codex: ['gpt-6-luna', 'gpt-5.6-luna', 'gpt-5.3-codex-spark', 'gpt-5.4-mini', 'gpt-5.4-nano', 'gpt-5-nano', 'gpt-5-mini', 'gpt-6.1-sol', 'gpt-6-sol', 'gpt-5.6-sol'],
  antigravity: ['antigravity-gemini-4-hydrogen', 'antigravity-gemini-4-neon', 'antigravity-gemini-4-carbon'],
  opencode: ['opencode-deepseek-v4.1-flash-free', 'opencode-nemotron-3.5-lightning-free', 'opencode-big-pickle', ...AGENT_MODELS.opencode.map(model => model.id)],
  vibe: ['mistral-medium-3.5'],
};

export function agentHealthModel(config: AgentConfig): string | undefined {
  // Pi checks credentials for one provider without invoking a model.
  if (config.type === 'pi' || config.type === 'dot') return config.defaultModel || config.supportedModels[0];
  const current = (id: string) => config.type === 'antigravity'
    ? getAntigravityCompatibilityRoute(id)?.model ?? id
    : id;
  const models = config.supportedModels.map(current);
  const preferred = config.defaultModel && current(config.defaultModel);
  return PROBE_MODELS[config.type].find(model => models.includes(model))
    ?? (preferred && models.includes(preferred) ? preferred : undefined)
    ?? models[0];
}

export interface AgentHealthResult {
  agentId: string;
  accountIdentifier?: string;
  status: 'ready' | 'error' | 'disabled' | 'preparing';
  model?: string;
  error?: string;
  errorCode?: 'auth_required' | 'rate_limit' | 'unknown' | 'preparation_failed' | 'runtime_unavailable';
  /** Registration prerequisites only; `configured` does not mean a worker is connected. */
  dotSetupStatus?: DotWorkerSetupStatus;
  /** Last authenticated poll evidence is recent, not a persistent connection check. */
  dotSetupChecks?: DotSetupChecks;
  dotWorkerSetup?: DotWorkerSetup;
  dotPendingWork?: DotPendingWork;
  /** The remote runtime the agent runs on (`sprites`, `fly-machines`); absent for Docker. */
  runtime?: string;
  /** What a remote run would use, e.g. "Sprites, claude CLI 2.1.330". */
  detail?: string;
  /**
   * Pi's provider credential status from its store or CLI check,
   * kept typed so callers can tell a missing
   * login (`not_ready`) from an unusable one (`invalid`) without parsing
   * `error`. Absent for agents checked with a prompt.
   */
  credentials?: AgentHealthCredentials;
}

export interface AgentHealthCredentials {
  status: AgentCredentialCheckResult['status'];
  provider?: string;
  checkedProvider?: string;
  /** Provider-reported reason code, e.g. `credentials_not_configured`. */
  reason?: string;
  providerStatuses?: AgentCredentialCheckResult['providerStatuses'];
}

function dotHealthResult(agentId: string, dotSetupStatus: DotWorkerSetupStatus): AgentHealthResult {
  if (dotSetupStatus === 'configured') {
    return { agentId, dotSetupStatus, status: 'ready', detail: 'Dot worker registration is configured. ProPR has not verified a live worker connection.' };
  }
  const descriptions = {
    worker_not_configured: 'Authorize a Dot worker from a compatible MCP client, or configure PROPR_DOT_WORKERS for a trusted bearer worker.',
    repository_not_configured: 'Enable a repository monitored by this instance and authorized for the Dot worker.',
    unavailable: 'Could not check the repository configuration for Dot. Check the ProPR instance and try again.',
  };
  return { agentId, dotSetupStatus, status: 'error', errorCode: 'runtime_unavailable', error: descriptions[dotSetupStatus] };
}

function healthCredentials(credentials: AgentCredentialCheckResult): AgentHealthCredentials {
  return {
    status: credentials.status,
    ...(credentials.provider ? { provider: credentials.provider } : {}),
    ...(credentials.checkedProvider ? { checkedProvider: credentials.checkedProvider } : {}),
    ...(credentials.reason ? { reason: credentials.reason } : {}),
    ...(credentials.providerStatuses ? { providerStatuses: credentials.providerStatuses } : {}),
  };
}

/** How long a remote runtime readiness answer is reused by non-fresh checks. */
const REMOTE_READINESS_TTL_MS = 30_000;

function healthErrorCode(error: unknown): NonNullable<AgentHealthResult['errorCode']> {
  const details = error as { code?: unknown; status?: unknown; statusCode?: unknown; message?: unknown } | undefined;
  const rawText = [details?.code, details?.status, details?.statusCode, details?.message, error].join(' ');
  // Strip benign container startup diagnostics that contain the word "authentication".
  const text = rawText.replace(/antigravity authentication-related configuration found/gi, '');
  // Quota failures can also suggest signing in; rate limits take precedence.
  if (/\b429\b|rate[\s_-]*limit|resource[\s_-]*exhausted|too many requests|quota|usage limit/i.test(text)) return 'rate_limit';
  if (/invalid model selection|is not recognized as a known model/i.test(text)) return 'unknown';
  if (/\b401\b|unauthenticated|unauthorized|authentication|not logged in|log[ -]?in|sign[ -]?in|session.{0,30}expired|expired.{0,30}(?:session|token|credentials)/i.test(text)) return 'auth_required';
  return 'unknown';
}

function credentialCheckResult(agentId: string, model: string, credentials: AgentCredentialCheckResult): AgentHealthResult {
  if (credentials.status === 'ready') return { agentId, model, status: 'ready', credentials: healthCredentials(credentials) };
  return {
    agentId, model, status: 'error', credentials: healthCredentials(credentials),
    errorCode: credentials.reason === 'provider_not_found' ? 'unknown' : 'auth_required',
    error: redactSecrets(credentials.message || `Credentials are ${credentials.status === 'invalid' ? 'invalid' : 'not configured'}.`).slice(0, 2000),
  };
}

export function createAgentHealthCheck(dependencies: {
  loadAgents: () => Promise<AgentConfig[]>;
  readAccountIdentifier?: (config: AgentConfig, localImage?: string) => Promise<string | undefined>;
  readDotWorkerSetupStatus?: () => Promise<DotWorkerSetupStatus>;
  readDotSetup?: (includePending: boolean) => Promise<DotSetupChecklist>;
  createAgent: (config: AgentConfig) => Pick<Agent, 'analyze' | 'checkCredentials' | 'credentialProblem'>;
  imageExists?: (image: string) => Promise<boolean>;
  prepareImage?: (image: string) => Promise<void>;

  // Saved configs name the base bundle tag; probes must run on the image the
  // registry resolved, so a missing image is reported instead of pulled.
  resolveExecutionImage?: (config: AgentConfig) => Promise<{ image?: string; error?: string }>;

  // Agents on Sprites or Fly Machines: report the runtime's readiness and never touch a local
  // Docker image. Undefined for Docker agents, which keep the image checks and the model probe.
  remoteReadiness?: (config: AgentConfig) => Promise<RemoteRuntimeReadiness | undefined>;
  /** Why the agent's credential store cannot authenticate a remote run, or undefined when it has credentials. */
  remoteCredentialProblem?: (config: AgentConfig) => Promise<string | undefined> | string | undefined;
  now?: () => number;
}) {
  const now = dependencies.now ?? Date.now;
  const remoteAnswers = new Map<string, { at: number; value: RemoteRuntimeReadiness | undefined }>();

  async function remoteReadiness(config: AgentConfig, fresh: boolean): Promise<RemoteRuntimeReadiness | undefined> {
    if (!dependencies.remoteReadiness) return undefined;
    const key = JSON.stringify(config);
    const cached = remoteAnswers.get(key);
    if (!fresh && cached && now() - cached.at < REMOTE_READINESS_TTL_MS) return cached.value;
    const value = await dependencies.remoteReadiness(config);
    remoteAnswers.set(key, { at: now(), value });
    return value;
  }

  /** The health of an agent on a remote runtime, or undefined for a Docker agent. */
  async function remoteCheck(config: AgentConfig, fresh: boolean): Promise<AgentHealthResult | undefined> {
    let readiness: RemoteRuntimeReadiness | undefined;
    try {
      readiness = await remoteReadiness(config, fresh);
    } catch (error) {
      return { agentId: config.id, status: 'error', errorCode: 'runtime_unavailable',
        error: redactSecrets(error instanceof Error ? error.message : 'Could not check the agent runtime.').slice(0, 2000) };
    }
    return readiness && await remoteResult(config, readiness, fresh);
  }

  async function remoteResult(config: AgentConfig, readiness: RemoteRuntimeReadiness, fresh: boolean): Promise<AgentHealthResult> {
    const base = { agentId: config.id, runtime: readiness.runtime };
    if (!readiness.ready) {
      return { ...base, status: 'error', errorCode: 'runtime_unavailable', error: redactSecrets(readiness.error || 'The agent runtime is unavailable.').slice(0, 2000) };
    }
    const detail = readiness.detail ? { detail: readiness.detail } : {};
    const model = agentHealthModel(config);
    if (config.type === 'pi') {
      if (!model) return { ...base, ...detail, status: 'error', errorCode: 'unknown', error: 'No models configured. Edit this agent to add a model.' };
      try {
        // A provider runner has no machine to ask without starting one: the stored login is checked instead.
        const credentials = fresh && readiness.runtime !== 'plugin'
          ? await dependencies.createAgent({ ...config, runtime: readiness.runtime }).checkCredentials!(model)
          : checkStoredPiCredentials(config, model);
        return { ...base, ...detail, ...credentialCheckResult(config.id, model, credentials) };
      } catch (error) {
        return { ...base, ...detail, model, status: 'error', errorCode: healthErrorCode(error),
          error: redactSecrets(error instanceof Error ? error.message : 'Agent check failed.').slice(0, 2000) };
      }
    }
    const credentialProblem = await dependencies.remoteCredentialProblem?.({ ...config, runtime: readiness.runtime });
    if (credentialProblem) return { ...base, ...detail, status: 'error', errorCode: 'auth_required', error: credentialProblem };
    return { ...base, ...detail, status: 'ready', ...(model ? { model } : {}) };
  }

  // Share worker requests across providers using the same exact image.
  const preparations = new Map<string, { failed: boolean; pending: boolean }>();
  const inFlight = new Map<string, Promise<AgentHealthResult>>();

  async function loadEffectiveAgents(): Promise<AgentConfig[]> {
    const agents = await dependencies.loadAgents();
    // Match registry resolution: saved tags can outlive bundle/version changes,
    // even a sibling provider's CLI version changes the shared image, and a
    // Desktop runtime's managed pin replaces the bundle for a matching matrix.
    const image = effectiveAgentBaseImage(agents);
    return agents.map(agent => ({ ...agent, dockerImage: image }));
  }

  function pruneUnusedPreparations(agents: AgentConfig[]): void {
    for (const [image, state] of preparations) {
      if (!state.pending && !agents.some(agent => agent.enabled && agent.dockerImage === image)) preparations.delete(image);
    }
  }

  async function currentRemoteResult(config: AgentConfig, fresh: boolean, result: AgentHealthResult) {
    if (config.type === 'pi' && fresh) {
      const current = (await loadEffectiveAgents()).find(agent => agent.id === config.id);
      if (JSON.stringify(current) !== JSON.stringify(config)) return check(config.id);
    }
    return result;
  }

  async function check(agentId: string, fresh = false): Promise<AgentHealthResult | undefined> {
    const agents = await loadEffectiveAgents();
    pruneUnusedPreparations(agents);
    const config = agents.find(agent => agent.id === agentId);
    if (!config) return undefined;
    if (config.type === 'dot' && dependencies.readDotSetup) {
      const { dotSetupStatus, dotSetupChecks, dotWorkerSetup, dotPendingWork } = await dependencies.readDotSetup(fresh && config.enabled).catch(() => ({
        dotPendingWork: { status: 'unavailable' as const },
        dotSetupStatus: 'unavailable' as const, dotWorkerSetup: { oauthAuthorization: 'unknown' as const }, dotSetupChecks: { mcpHttps: 'unknown', workerRegistration: 'unknown', workerPolling: 'unknown' } as const,
      }));
      if (!config.enabled) return { agentId, status: 'disabled', dotSetupChecks, ...(dotWorkerSetup && { dotWorkerSetup }) };
      return { ...dotHealthResult(agentId, dotSetupStatus), dotSetupChecks, ...(dotWorkerSetup && { dotWorkerSetup }),
        ...(fresh && dotPendingWork && { dotPendingWork }),
        ...(dotSetupChecks.workerPolling === 'verified' ? { detail: 'Recent authenticated Dot worker activity verified.' } : {}) };
    }
    if (!config.enabled) return { agentId, status: 'disabled' };
    if (config.type === 'dot') {
      const setup = await (dependencies.readDotWorkerSetupStatus ?? (await import('@propr/core')).getDotWorkerSetupStatus)();
      return dotHealthResult(agentId, setup);
    }
    return checkLocalOrRemote(agentId, config, fresh);
  }

  async function withAccount(config: AgentConfig, result: AgentHealthResult, localImage?: string): Promise<AgentHealthResult> {
    const accountIdentifier = await dependencies.readAccountIdentifier?.(config, localImage);
    return accountIdentifier ? { ...result, accountIdentifier } : result;
  }

  async function checkLocalOrRemote(agentId: string, config: AgentConfig, fresh: boolean): Promise<AgentHealthResult | undefined> {
    const remote = await remoteCheck(config, fresh);
    if (remote) return currentRemoteResult(config, fresh, await withAccount(config, remote));
    const key = JSON.stringify(config);
    let preparationResult: AgentHealthResult | undefined;
    if (dependencies.imageExists && dependencies.prepareImage) {
      const image = config.dockerImage;
      try {
        const exists = await dependencies.imageExists(image);
        const current = (await loadEffectiveAgents()).find(agent => agent.id === agentId);
        if (JSON.stringify(current) !== key) return check(agentId, fresh);
        if (!exists) {
          let preparation = preparations.get(image);
          if (fresh && preparation?.failed) {
            preparations.delete(image);
            preparation = undefined;
          }
          if (!preparation) {
            preparation = { failed: false, pending: true };
            preparations.set(image, preparation);
            const state = preparation;
            void dependencies.prepareImage(image).then(async () => {
              // Completion is evidence for this target only. A later check
              // resolves a newer bundle independently if configuration changed.
              state.failed = !await dependencies.imageExists!(image);
            }).catch(() => { state.failed = true; }).finally(() => { state.pending = false; });
          }
          preparationResult = preparation.failed
            ? { agentId, status: 'error', errorCode: 'preparation_failed',
                error: 'Agent image preparation failed. Check the worker status and available disk space, then check again.' }
            : { agentId, status: 'preparing' };
          // A retained runtime can still serve while its base is rebuilt.
          // Without registry resolution, the missing base is the execution image.
          if (!dependencies.resolveExecutionImage) return preparationResult;
        } else {
          // A verified image can recover even after an earlier worker failure.
          preparations.delete(image);
        }
      } catch {
        return { agentId, status: 'error', errorCode: 'preparation_failed',
          error: 'Could not verify the agent image. Check that Docker and the worker are running, then check again.' };
      }
    }
    const existing = inFlight.get(key);
    if (existing) {
      if (!fresh) {
        const result = await existing;
        const current = (await loadEffectiveAgents()).find(agent => agent.id === agentId);
        return JSON.stringify(current) === key ? result : check(agentId);
      }
      // Login changes credentials without changing config. A refresh must wait
      // for the old probe, then reload config and create a new agent instance.
      await existing;
      return check(agentId);
    }
    let localImage: string | undefined;
    const probe = async (): Promise<AgentHealthResult> => {
      const model = agentHealthModel(config);
      if (!model) return { agentId, status: 'error', errorCode: 'unknown', error: 'No models configured. Edit this agent to add a model.' };
      try {
        const resolved = dependencies.resolveExecutionImage ? await dependencies.resolveExecutionImage(config) : { image: config.dockerImage };
        if (!resolved.image || (dependencies.resolveExecutionImage && dependencies.imageExists && !await dependencies.imageExists(resolved.image))) {
          return preparationResult ?? { agentId, model, status: 'error', errorCode: 'unknown', error: redactSecrets(resolved.error || 'Agent image is unavailable.').slice(0, 2000) };
        }
        localImage = resolved.image;
        const agent = dependencies.createAgent({ ...config, dockerImage: resolved.image });
        // A login the container cannot read fails every run: name the fix
        // from a local file check instead of spending a provider call.
        const credentialProblem = agent.credentialProblem?.();
        if (credentialProblem) return { agentId, model, status: 'error', errorCode: 'auth_required', error: redactSecrets(credentialProblem).slice(0, 2000) };
        if (agent.checkCredentials) {
          // A credential check (Pi: `pi auth check --no-refresh`) answers
          // without spending tokens or refreshing a login.
          return credentialCheckResult(agentId, model, await agent.checkCredentials(model));
        }
        const result = await agent.analyze('Reply with only OK. Do not use tools.', {
          model,
          timeoutMs: 30_000,
          executionType: 'agent-health-check',
          suppressLlmLog: true,
          skipUsageTracking: true,
        });
        if (!result.success || !result.response?.trim()) {
          return { agentId, model, status: 'error', errorCode: healthErrorCode(result.error), error: redactSecrets(result.error || 'Agent returned no response.').slice(0, 2000) };
        }
        return { agentId, model, status: 'ready' };
      } catch (error) {
        return { agentId, model, status: 'error', errorCode: healthErrorCode(error), error: redactSecrets(error instanceof Error ? error.message : 'Agent check failed.').slice(0, 2000) };
      }
    };
    const promise = probe().then(result => withAccount(config, result, localImage)).finally(() => {
      if (inFlight.get(key) === promise) inFlight.delete(key);
    });
    inFlight.set(key, promise);
    const result = await promise;
    const current = (await loadEffectiveAgents()).find(agent => agent.id === agentId);
    return JSON.stringify(current) === key ? result : check(agentId);
  }

  return check;
}
