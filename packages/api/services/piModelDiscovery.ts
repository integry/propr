import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import type { Agent, AgentConfig, PiDiscoveryEnvKeys } from '@propr/core';
import {
  AgentConfigPathUnavailableError,
  buildPiDiscoveredModelInfo,
  effectiveAgentBaseImage,
  getPiDiscoveryProviderEnvKeys,
  getModelName,
  getModelShortName,
  redactSecrets,
  refreshInstalledCatalog,
  registerPiDiscoveredModels,
  resolveConfigPath,
} from '@propr/core';
import { buildAgentModelLlmLabel, getPiLoginProviders, type ModelInfo, type PiDiscoveredModel } from '@propr/shared';

/** How long a discovery result serves before Pi is asked again. */
export const PI_MODEL_DISCOVERY_TTL_MS = 5 * 60_000;

export interface PiDiscoveredModelEntry extends PiDiscoveredModel {
  /** ProPR model id, `pi-<provider>/<model>`. */
  id: string;
  name: string;
  shortName: string;
  /** Display context window, e.g. `272K`; the catalog's when ProPR lists the model. */
  contextWindowLabel: string;
  /** The GitHub label that routes to this model on this agent. */
  githubLabel: string;
  /** Whether ProPR's installed catalog lists the model. */
  inCatalog: boolean;
}

export interface PiCatalogModelCredentialState {
  id: string;
  provider: string;
  /** False when discovery found no usable model for the provider: it needs a login or key. */
  credentialed: boolean;
}

export interface PiModelDiscoveryResult {
  agentId: string;
  models: PiDiscoveredModelEntry[];
  /** Providers the agent's credentials cover (at least one model listed). */
  providers: string[];
  /** Saved environment key names that listed providers depend on. */
  providerEnvKeys: Record<string, PiDiscoveryEnvKeys>;
  /** ProPR's Pi catalog, and the agent's other configured Pi models, with whether their provider is credentialed. */
  catalog: PiCatalogModelCredentialState[];
  discoveredAt: string;
  expiresAt: string;
  /** True when served from the cache. */
  cached: boolean;
}

export class PiModelDiscoveryError extends Error {
  constructor(message: string, readonly status: 400 | 502 | 503) {
    super(message);
    this.name = 'PiModelDiscoveryError';
  }
}

type Discoverer = Pick<Agent, 'discoverModels'>;

export interface PiModelDiscoveryDependencies {
  loadAgents: () => Promise<AgentConfig[]>;
  loadCatalog?: () => Promise<readonly ModelInfo[]>;
  createAgent: (config: AgentConfig) => Discoverer;
  /** The selected runtime, including the worker's default when the agent has none. */
  resolveRuntime?: (config: AgentConfig) => Promise<string>;
  /** The image the discovery runs on; an error means it cannot run yet. */
  resolveImage?: (config: AgentConfig) => Promise<{ image?: string; error?: string }>;
  /** A fingerprint of the agent's credential state; a change invalidates the cache. */
  credentialState?: (config: AgentConfig) => string;
  now?: () => number;
  ttlMs?: number;
}

function statFingerprint(file: string): string {
  try {
    const stat = fs.statSync(file);
    return `${stat.ino}:${stat.size}:${stat.mtimeMs}`;
  } catch {
    return 'missing';
  }
}

/**
 * The agent's credential state, hashed: its configured key values, its
 * credential dir and the files Pi reads models and logins from. Values are
 * hashed, never kept.
 */
export function piCredentialState(config: AgentConfig): string {
  let configDir = '';
  try {
    configDir = resolveConfigPath(config.configPath);
  } catch (error) {
    if (!(error instanceof AgentConfigPathUnavailableError)) throw error;
  }
  const files = configDir ? ['auth.json', 'models.json', 'settings.json'].map(name => `${name}=${statFingerprint(path.join(configDir, name))}`) : [];
  const env = Object.entries(config.envVars ?? {}).sort(([a], [b]) => a.localeCompare(b));
  return crypto.createHash('sha256').update(JSON.stringify({ configPath: config.configPath, configDir, files, env })).digest('hex');
}

function toEntry(model: PiDiscoveredModel, alias: string, models: ReadonlyMap<string, ModelInfo>): PiDiscoveredModelEntry {
  const info = buildPiDiscoveredModelInfo(model, { shortName: getModelShortName, name: getModelName });
  const catalog = models.get(info.id);
  return {
    ...model,
    id: info.id,
    name: catalog?.name ?? info.name,
    shortName: catalog?.shortName ?? info.shortName,
    contextWindowLabel: catalog?.contextWindow || info.contextWindow,
    githubLabel: buildAgentModelLlmLabel('pi', alias, catalog ?? info),
    inCatalog: Boolean(catalog),
  };
}

function catalogStates(config: AgentConfig, providers: ReadonlySet<string>, models: ReadonlyMap<string, ModelInfo>): PiCatalogModelCredentialState[] {
  const ids = [...new Set([...models.keys(), ...config.supportedModels])];
  return ids.flatMap(id => {
    const provider = getPiLoginProviders([id])[0];
    return provider ? [{ id, provider, credentialed: providers.has(provider) }] : [];
  });
}

/** What a Pi run produced; labels and catalog notices are derived per request from the current config. */
interface PiDiscoveryRun {
  discovered: PiDiscoveredModel[];
  discoveredAt: number;
}

async function toResult(
  config: AgentConfig, run: PiDiscoveryRun, catalog: ReadonlyMap<string, ModelInfo>,
  { ttlMs, cached }: { ttlMs: number; cached: boolean },
): Promise<PiModelDiscoveryResult> {
  const models = run.discovered.map(model => toEntry(model, config.alias, catalog));
  const providers = [...new Set(models.map(model => model.provider))].sort();
  return {
    agentId: config.id,
    models,
    providers,
    providerEnvKeys: await getPiDiscoveryProviderEnvKeys(config, providers),
    catalog: catalogStates(config, new Set(providers), catalog),
    discoveredAt: new Date(run.discoveredAt).toISOString(),
    expiresAt: new Date(run.discoveredAt + ttlMs).toISOString(),
    cached,
  };
}

/**
 * Discovered models per Pi agent, cached per agent and credential state for
 * a short TTL. Only Pi's listing is cached: GitHub labels and catalog notices
 * are rebuilt from the agent's current alias and models on every request, so
 * a rename or model edit never serves stale ones. `refresh` always asks Pi
 * again; concurrent requests for the same state share one run.
 */
export function createPiModelDiscovery(dependencies: PiModelDiscoveryDependencies) {
  const now = dependencies.now ?? Date.now;
  const loadCatalog = dependencies.loadCatalog ?? (async () => (await refreshInstalledCatalog()).agents.pi);
  const ttlMs = dependencies.ttlMs ?? PI_MODEL_DISCOVERY_TTL_MS;
  const credentialState = dependencies.credentialState ?? piCredentialState;
  const cache = new Map<string, { key: string; run: PiDiscoveryRun }>();
  const inFlight = new Map<string, Promise<PiDiscoveryRun>>();

  async function run(config: AgentConfig, key: string, catalog: ReadonlyMap<string, ModelInfo>): Promise<PiDiscoveryRun> {
    let image = config.dockerImage;
    if (dependencies.resolveImage) {
      const resolved = await dependencies.resolveImage(config);
      if (!resolved.image) throw new PiModelDiscoveryError(resolved.error || 'The agent image is not available yet.', 503);
      image = resolved.image;
    }
    const agent = dependencies.createAgent({ ...config, dockerImage: image });
    if (!agent.discoverModels) throw new PiModelDiscoveryError('This agent cannot list its models.', 400);
    let discovered: PiDiscoveredModel[];
    try {
      discovered = await agent.discoverModels();
    } catch (error) {
      throw new PiModelDiscoveryError(redactSecrets(error instanceof Error ? error.message : String(error)).slice(0, 1000), 502);
    }
    registerPiDiscoveredModels(
      discovered.map(model => buildPiDiscoveredModelInfo(model, { shortName: getModelShortName, name: getModelName })),
      id => catalog.has(id),
    );
    const result = { discovered, discoveredAt: now() };
    cache.set(config.id, { key, run: result });
    return result;
  }

  return async function discover(agentId: string, options: { refresh?: boolean } = {}): Promise<PiModelDiscoveryResult | undefined> {
    const agents = await dependencies.loadAgents();
    const saved = agents.find(agent => agent.id === agentId);
    if (!saved) return undefined;
    if (saved.type !== 'pi') throw new PiModelDiscoveryError('Model discovery is available for Pi agents only.', 400);
    // Match the image runs resolve: the bundle tag is shared by every agent.
    const runtime = dependencies.resolveRuntime ? await dependencies.resolveRuntime(saved) : saved.runtime;
    const config = { ...saved, dockerImage: effectiveAgentBaseImage(agents), runtime };
    const key = `${config.id}:${config.dockerImage}:${config.runtime ?? ''}:${config.cliVersionResolved ?? config.cliVersion ?? ''}:${credentialState(config)}`;
    const catalog = new Map((await loadCatalog()).map(model => [model.id, model]));
    const cached = cache.get(agentId);
    if (!options.refresh && cached && cached.key === key && cached.run.discoveredAt + ttlMs > now()) return toResult(config, cached.run, catalog, { ttlMs, cached: true });
    if (cached && cached.key !== key) cache.delete(agentId);
    // A shared run yields only Pi's listing; each caller derives labels from its own config.
    const pending = inFlight.get(key);
    if (pending) return toResult(config, await pending, catalog, { ttlMs, cached: false });
    const started = run(config, key, catalog).finally(() => inFlight.delete(key));
    inFlight.set(key, started);
    return toResult(config, await started, catalog, { ttlMs, cached: false });
  };
}

export type PiModelDiscovery = ReturnType<typeof createPiModelDiscovery>;
