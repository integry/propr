import { reservedAccountAlias } from '@propr/shared';
import type { Request, Response } from 'express';
import {
  getRepositoriesIndexingStatus,
  loadAgents,
  loadRoutableAgents,
  isProviderAccountRoute,
  loadMonitoredReposRaw,
  loadSettings,
  loadUltrafixMaxCycles,
  loadUltrafixRatingGoal,
  type AgentConfig,
  type RepoToMonitor,
  type RepositoryIndexingStatus,
} from '@propr/core';
import type {
  InstanceCatalogAgent,
  InstanceCatalogRepository,
  InstanceCatalogResponse,
  SyntheticAgentConfig,
} from '@propr/shared';

interface InstanceCatalogServices {
  loadAgents: () => Promise<AgentConfig[]>;
  loadSyntheticAgents: () => Promise<SyntheticAgentConfig[]>;
  loadIndexingStatuses: () => Promise<RepositoryIndexingStatus[]>;
  loadRepositories: () => Promise<RepoToMonitor[]>;
  loadSettings: () => Promise<Record<string, unknown>>;
  loadUltrafixDefaults: () => Promise<{ ratingGoal: number; maxCycles: number }>;
}

interface InstanceCatalogRoutesDeps {
  services?: Partial<InstanceCatalogServices>;
}

function catalogAgent(agent: AgentConfig): InstanceCatalogAgent {
  const cliVersion = agent.cliVersionResolved ?? agent.cliVersion;
  return {
    id: agent.id,
    kind: 'direct',
    alias: agent.alias,
    type: agent.type,
    enabled: true,
    supportedModels: [...agent.supportedModels],
    ...(agent.defaultModel ? { defaultModel: agent.defaultModel } : {}),
    ...(cliVersion ? { cliVersion } : {}),
  };
}

function catalogSyntheticAgent(agent: SyntheticAgentConfig): InstanceCatalogAgent {
  return {
    id: agent.id,
    ...(isProviderAccountRoute(agent) ? { kind: 'provider_group' as const, type: agent.providerAccountType } : { kind: 'synthetic' as const }),
    alias: agent.alias,
    enabled: true,
    supportedModels: agent.models.filter(model => model.enabled).map(model => model.id),
    defaultModel: agent.defaultModel,
  };
}

function catalogRepository(repository: RepoToMonitor): InstanceCatalogRepository {
  return {
    name: repository.name,
    enabled: true,
    ...(repository.alias ? { alias: repository.alias } : {}),
    ...(repository.baseBranch ? { baseBranch: repository.baseBranch } : {}),
    notificationsEnabled: repository.notificationsEnabled !== false,
  };
}

function repositoryKey(name: string, branch?: string): string {
  return `${name}\0${branch?.trim() || 'HEAD'}`;
}

function catalogIndexingStatus(status: RepositoryIndexingStatus): RepositoryIndexingStatus {
  return {
    full_name: status.full_name,
    branch: status.branch,
    indexing_status: status.indexing_status,
    last_indexed_at: status.last_indexed_at,
    last_indexed_hash: status.last_indexed_hash,
    last_indexed_commit_message: status.last_indexed_commit_message,
    icon_path: status.icon_path,
    ...(status.progress ? {
      progress: {
        totalFiles: status.progress.totalFiles,
        processedFiles: status.progress.processedFiles,
        percentComplete: status.progress.percentComplete,
        inputTokens: status.progress.inputTokens,
        outputTokens: status.progress.outputTokens,
        phase: status.progress.phase,
        totalDirectories: status.progress.totalDirectories,
        processedDirectories: status.progress.processedDirectories,
      },
    } : {}),
  };
}

export function createInstanceCatalogRoutes({ services: overrides }: InstanceCatalogRoutesDeps = {}) {
  const services: InstanceCatalogServices = {
    loadAgents,
    loadSyntheticAgents: loadRoutableAgents,
    loadIndexingStatuses: getRepositoriesIndexingStatus,
    loadRepositories: loadMonitoredReposRaw,
    loadSettings,
    loadUltrafixDefaults: async () => ({ ratingGoal: await loadUltrafixRatingGoal(), maxCycles: await loadUltrafixMaxCycles() }),
    ...overrides,
  };

  async function sendCatalog(res: Response, includeSyntheticAgents: boolean): Promise<void> {
    try {
      const [agents, syntheticAgents, repositories, settings, ultrafixDefaults] = await Promise.all([
        services.loadAgents(),
        includeSyntheticAgents ? services.loadSyntheticAgents() : Promise.resolve([]),
        services.loadRepositories(),
        services.loadSettings(),
        // Optional: the UI falls back to a placeholder without it.
        services.loadUltrafixDefaults().catch(() => undefined),
      ]);
      const catalogAgents = [
        ...agents.filter(agent => agent.enabled).map(catalogAgent),
        ...syntheticAgents.filter(agent => agent.enabled).map(catalogSyntheticAgent),
      ];
      const defaultAgentAlias = typeof settings.default_agent_alias === 'string'
        ? settings.default_agent_alias.trim()
        : '';
      const plannerGenerationModel = typeof settings.planner_generation_model === 'string'
        ? settings.planner_generation_model.trim()
        : '';
      const response: InstanceCatalogResponse = {
        agents: catalogAgents,
        repositories: repositories.filter(repository => repository.enabled).map(catalogRepository),
        ...(defaultAgentAlias && (reservedAccountAlias(defaultAgentAlias) || catalogAgents.some(agent => agent.alias === defaultAgentAlias))
          ? { defaultAgentAlias }
          : {}),
        // Lets the planner name the model behind its "Default" choice without an admin settings read.
        ...(plannerGenerationModel ? { plannerGenerationModel } : {}),
        // Lets plan and task forms preselect the real ultrafix values instead of saying "default".
        ...(ultrafixDefaults ? { ultrafixDefaults } : {}),
      };
      res.json(response);
    } catch (error) {
      console.error('Failed to load the instance catalog:', error);
      res.status(500).json({ error: 'Failed to load the instance catalog' });
    }
  }

  async function getCatalog(_req: Request, res: Response): Promise<void> {
    await sendCatalog(res, true);
  }

  async function getLegacyCatalog(_req: Request, res: Response): Promise<void> {
    await sendCatalog(res, false);
  }

  async function getRepositoryIndexingStatus(_req: Request, res: Response): Promise<void> {
    try {
      const [repositories, statuses] = await Promise.all([
        services.loadRepositories(),
        services.loadIndexingStatuses(),
      ]);
      const enabledRepositoryKeys = new Set(
        repositories
          .filter(repository => repository.enabled)
          .map(repository => repositoryKey(repository.name, repository.baseBranch))
      );
      res.json({
        repositories: statuses
          .filter(status => enabledRepositoryKeys.has(repositoryKey(status.full_name, status.branch)))
          .map(catalogIndexingStatus),
      });
    } catch (error) {
      console.error('Failed to load repository indexing status:', error);
      res.status(500).json({ error: 'Failed to load repository indexing status' });
    }
  }

  return { getCatalog, getLegacyCatalog, getRepositoryIndexingStatus };
}
