import { Router, Request, Response } from 'express';
import { execFile } from 'child_process';
import os from 'os';
import path from 'path';
import { promisify } from 'util';
import {
  getAgentRegistry,
  AgentConfigPathUnavailableError,
  OpenCodeModelProbeError,
  agentDockerImageExists,
  checkRemoteRuntimeReadiness,
  effectiveAgentRuntimeName,
  enqueueAgentImagePreparation,
  loadAgents,
  resolveConfigPath,
  toProprOpenCodeExternalModelId,
  toProprOpenCodeModelId,
  type Agent,
  type AgentConfig,
  type AgentRegistry,
  SyntheticAgent,
} from '@propr/core';
import { AGENT_DEFAULTS, DOT_PLAYGROUND_REFUSAL, isManagedAgentConfigPath } from '@propr/shared';
import { refuseDemoViewer, requireManageAgents } from '../permissionGuards.js';
import { createAgentHealthCheck } from '../services/agentHealthCheck.js';
import { readDotSetupChecklist } from '../services/dotSetupChecklist.js';
import type { DotPollRedis } from '../mcp/dotWorkerPolling.js';
import { readStoredAccountIdentifier, remoteCredentialProblem } from '../services/agentCredentialStore.js';
import { createOpenCodeModelDiscovery } from '../services/openCodeModelDiscovery.js';
import { registerPiModelDiscoveryRoutes } from './piModelDiscoveryRoutes.js';

const execFileAsync = promisify(execFile);

interface AgentChatQuery {
  agentId: string;
  syntheticConfigId?: string;
  model?: string;
}

interface AgentChatRequest {
  queries: AgentChatQuery[];
  prompt: string;
  context?: string;
}

interface AgentChatResult {
  agentId: string;
  agentAlias?: string;
  model: string;
  response?: string;
  error?: string;
  durationMs: number;
  syntheticConfigId?: string;
  virtualAgentAlias?: string;
  virtualModel?: string;
  physicalAgentAlias?: string;
  physicalModel?: string;
  attemptNumber?: number;
}

interface ChatRoutingMetadata {
  virtualAgentAlias?: string;
  virtualModel?: string;
  physicalAgentAlias?: string;
  physicalModel?: string;
  attemptNumber?: number;
}

function chatRoutingFields(metadata: Record<string, unknown> | undefined): ChatRoutingMetadata {
  if (!metadata) return {};
  return {
    virtualAgentAlias: typeof metadata.virtualAgentAlias === 'string' ? metadata.virtualAgentAlias : undefined,
    virtualModel: typeof metadata.virtualModel === 'string' ? metadata.virtualModel : undefined,
    physicalAgentAlias: typeof metadata.physicalAgentAlias === 'string' ? metadata.physicalAgentAlias : undefined,
    physicalModel: typeof metadata.physicalModel === 'string' ? metadata.physicalModel : undefined,
    attemptNumber: typeof metadata.attemptNumber === 'number' ? metadata.attemptNumber : undefined,
  };
}

function resolveHostPath(configPath: string): string {
  if (configPath === '~') return os.homedir();
  if (configPath.startsWith('~/')) return path.join(os.homedir(), configPath.slice(2));
  return path.resolve(configPath);
}

function inferOpenCodeDataPath(configPath: string, managedCredentials = false): string {
  if (!managedCredentials && process.env.HOST_OPENCODE_DATA_DIR) {
    return resolveHostPath(process.env.HOST_OPENCODE_DATA_DIR);
  }
  if (!managedCredentials && process.env.OPENCODE_DATA_PATH) {
    return resolveHostPath(process.env.OPENCODE_DATA_PATH);
  }
  const normalized = path.normalize(configPath);
  if (normalized.endsWith(path.join('.config', 'opencode'))) {
    return path.join(path.dirname(path.dirname(normalized)), '.local', 'share', 'opencode');
  }
  return path.join(os.homedir(), '.local', 'share', 'opencode');
}

async function discoverLocalOpenCodeModels(savedAgent?: AgentConfig): Promise<string[]> {
  const managedCredentials = Boolean(
    savedAgent && isManagedAgentConfigPath(savedAgent.configPath),
  );
  const configuredPath = managedCredentials
    ? savedAgent!.configPath
    : process.env.OPENCODE_CONFIG_PATH || savedAgent?.configPath || AGENT_DEFAULTS.opencode.configPath;
  // Managed paths and the exact provider default share the execution
  // resolver, so discovery binds the same host store the agent runs with.
  const configPath = managedCredentials || configuredPath === AGENT_DEFAULTS.opencode.configPath
    ? resolveConfigPath(configuredPath)
    : resolveHostPath(configuredPath);
  const dataPath = inferOpenCodeDataPath(configPath, managedCredentials);
  const dockerImage = await resolveOpenCodeDiscoveryImage(savedAgent?.dockerImage);

  const args = [
    'run', '--rm', '--user', '0:0',
    '-v', `${configPath}:/home/node/.config/opencode:rw`,
    '-v', `${dataPath}:/home/node/.local/share/opencode:rw`,
    ...(managedCredentials ? ['-e', 'PROPR_MANAGED_CREDENTIALS=1'] : []),
    '-v', '/tmp:/home/node/workspace:ro',
    '-w', '/home/node/workspace',
    dockerImage,
    'opencode', 'models'
  ];
  const { stdout } = await execFileAsync('docker', args, { timeout: 30000, maxBuffer: 1024 * 1024 });
  return stdout
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(line => line && !line.includes(' ') && line.includes('/'))
    .map(toProprOpenCodeExternalModelId);
}

const discoverOpenCodeModels = createOpenCodeModelDiscovery({ localModels: discoverLocalOpenCodeModels });

export async function hasLocalDockerImage(image: string): Promise<boolean> {
  try {
    const { stdout } = await execFileAsync('docker', ['image', 'inspect', image], { timeout: 10000, maxBuffer: 1024 * 1024 });
    return stdout.trim().length > 0;
  } catch {
    return false;
  }
}

async function resolveOpenCodeDiscoveryImage(savedDockerImage?: string): Promise<string> {
  if (process.env.AGENT_DOCKER_IMAGE) return process.env.AGENT_DOCKER_IMAGE;
  const fallbackImage = AGENT_DEFAULTS.opencode.dockerImage;
  if (!savedDockerImage || savedDockerImage === fallbackImage) return fallbackImage;
  return await hasLocalDockerImage(savedDockerImage) ? savedDockerImage : fallbackImage;
}

async function resolveChatAgent(registry: AgentRegistry, agentIdOrAlias: string): Promise<Agent | undefined> {
  const findRegisteredAgent = () =>
    registry.getAgentById(agentIdOrAlias) || registry.getAgentByAlias(agentIdOrAlias);

  let agent = findRegisteredAgent();
  if (agent) return agent;

  await registry.refresh();
  agent = findRegisteredAgent();
  if (agent) return agent;

  const savedAgent = (await loadAgents({ fresh: true })).find(config =>
    config.enabled && (config.id === agentIdOrAlias || config.alias === agentIdOrAlias)
  );
  return savedAgent ? registry.createAgentFromConfig(savedAgent) : undefined;
}

function canonicalChatModel(agent: Agent, model: string | undefined): string {
  const fallbackModel = model || agent.config.defaultModel || 'default';
  return agent.config.type === 'opencode' && fallbackModel !== 'default'
    ? toProprOpenCodeModelId(fallbackModel)
    : fallbackModel;
}

async function executeChatQuery(
  registry: AgentRegistry,
  query: AgentChatQuery,
  prompt: string,
  context: string | undefined,
): Promise<AgentChatResult> {
  const requestedAgentId = query.syntheticConfigId || query.agentId;
  const agent = await resolveChatAgent(registry, requestedAgentId);

  if (!agent) {
    return {
      agentId: requestedAgentId,
      model: query.model || 'default',
      error: 'Agent not found',
      durationMs: 0,
    };
  }

  if (agent.config.type === 'dot') {
    return {
      agentId: requestedAgentId,
      ...(query.syntheticConfigId ? { syntheticConfigId: query.syntheticConfigId } : {}),
      agentAlias: agent.config.alias,
      model: canonicalChatModel(agent, query.model),
      error: DOT_PLAYGROUND_REFUSAL,
      durationMs: 0,
    };
  }

  const start = Date.now();
  const routingSession = agent instanceof SyntheticAgent
    ? agent.beginRoutingSession(query.model, 'playground')
    : undefined;

  try {
    const analysisResult = routingSession
      ? await routingSession.analyze(prompt, { context, model: query.model })
      : await agent.analyze(prompt, { context, model: query.model });
    const routing = chatRoutingFields(routingSession?.routingMetadata);
    return {
      agentId: requestedAgentId,
      ...(query.syntheticConfigId ? { syntheticConfigId: query.syntheticConfigId } : {}),
      agentAlias: agent.config.alias,
      model: routing.virtualModel || canonicalChatModel(agent, analysisResult.modelUsed || query.model),
      ...routing,
      response: analysisResult.response,
      error: analysisResult.success === false ? (analysisResult.error || 'Analysis failed') : undefined,
      durationMs: Date.now() - start,
    };
  } catch (error) {
    const routing = chatRoutingFields(routingSession?.routingMetadata);
    return {
      agentId: requestedAgentId,
      ...(query.syntheticConfigId ? { syntheticConfigId: query.syntheticConfigId } : {}),
      agentAlias: agent.config.alias,
      model: routing.virtualModel || canonicalChatModel(agent, query.model),
      ...routing,
      error: (error as Error).message,
      durationMs: Date.now() - start,
    };
  }
}

export async function resolveHealthCheckImage(
  config: AgentConfig,
  registry = getAgentRegistry(),
  imageAvailable = hasLocalDockerImage,
): Promise<{ image?: string; error?: string }> {
  // Inspect-only discovery must not join a pending worker build.
  if (!registry.isImageRecoveryPending()) await registry.inspectAgentImageAvailability();
  const image = registry.getAgentById(config.id)?.config.dockerImage;
  if (image && await imageAvailable(image)) {
    // Keep an available retained image serving while checking for a pruned base.
    void registry.ensureInitialized().catch(() => {});
    return { image };
  }
  const status = registry.getOperationalStatus().unifiedAgentImage;
  if (image || status.status === 'unavailable' || registry.isImageRecoveryPending()) {
    void registry.recoverImagesAndRefresh().catch(() => {});
    return {
      error: status.status === 'unavailable' && status.operatorActionRequired
        ? `Agent image cannot be prepared: ${status.error}`
        : `Agent image is being prepared by the worker. Check again in a few minutes.${status.status === 'unavailable' ? ` (${status.error})` : ''}`,
    };
  }
  return { error: 'Agent is not registered yet. Check again shortly.' };
}

export function createAgentRoutes(redis?: DotPollRedis) {
  const router = Router();
  const checkAgentHealth = createAgentHealthCheck({
    loadAgents,
    readDotSetup: includePending => readDotSetupChecklist(redis, { includePending }),
    imageExists: agentDockerImageExists,
    prepareImage: enqueueAgentImagePreparation,
    createAgent: config => getAgentRegistry().createAgentFromConfig(config),
    resolveExecutionImage: resolveHealthCheckImage,
    remoteReadiness: async config => checkRemoteRuntimeReadiness(config, await effectiveAgentRuntimeName(config)),
    remoteCredentialProblem,
    readAccountIdentifier: readStoredAccountIdentifier,
  });

  router.post('/:agentId/health', requireManageAgents, async (req: Request, res: Response): Promise<void> => {
    try {
      const result = await checkAgentHealth(String(req.params.agentId), req.query.fresh === 'true');
      if (!result) {
        res.status(404).json({ error: 'Agent not found' });
        return;
      }
      if (result.dotPendingWork || result.accountIdentifier) res.setHeader('Cache-Control', 'no-store');
      res.json(result);
    } catch {
      res.status(500).json({ error: 'Could not check agent health' });
    }
  });

  registerPiModelDiscoveryRoutes(router);

  router.get('/opencode/models', requireManageAgents, refuseDemoViewer, async (req: Request, res: Response): Promise<void> => {
    try {
      const agentId = typeof req.query.agentId === 'string' ? req.query.agentId : undefined;
      const agents = await loadAgents();
      const saved = agents.find(agent => agent.type === 'opencode' && (!agentId || agent.id === agentId));
      const models = await discoverOpenCodeModels(saved, Boolean(agentId));
      res.json({ models });
    } catch (error) {
      if (error instanceof OpenCodeModelProbeError) {
        res.status(error.status).json({ error: error.message, code: 'OPENCODE_MODEL_DISCOVERY_UNAVAILABLE' });
        return;
      }
      if (error instanceof AgentConfigPathUnavailableError) {
        res.status(502).json({ error: 'The OpenCode credential store is not available here. Check the agent credential settings.',
          code: 'OPENCODE_MODEL_DISCOVERY_UNAVAILABLE', details: error.message });
        return;
      }
      res.status(502).json({ error: 'OpenCode could not list models. Check the agent login and runtime, then try again.', code: 'OPENCODE_MODEL_DISCOVERY_UNAVAILABLE' });
    }
  });

  // Chat executes an already-configured agent; it does not mutate installation
  // agent configuration, so authenticated members may use it.
  router.post('/chat', async (req: Request, res: Response): Promise<void> => {
    try {
      const { queries, prompt, context } = req.body as AgentChatRequest;

      // Validate input
      if (!queries || !Array.isArray(queries) || queries.length === 0) {
        res.status(400).json({ error: 'Invalid queries array' });
        return;
      }

      if (!prompt || typeof prompt !== 'string') {
        res.status(400).json({ error: 'prompt is required and must be a string' });
        return;
      }

      // Get agent registry
      const registry = getAgentRegistry();
      await registry.ensureInitialized();

      // Execute sequentially because several CLI agents keep shared session/state
      // files under their auth directory and can fail when multiple containers
      // use the same agent credentials concurrently.
      const results: AgentChatResult[] = [];
      for (const query of queries) {
        results.push(await executeChatQuery(registry, query, prompt, context));
      }

      res.json({ results });
    } catch (error) {
      console.error('Error in /api/agents/chat:', error);
      res.status(500).json({ error: 'Internal server error' });
    }
  });

  return { router };
}
