import type { RequestHandler } from 'express';
import { requireHumanBrowserSession, requireManageRuntime } from './permissionGuards.js';
import type { RouteEntry } from './routeRegistry.js';
import type { createRepositoryImageSourceRoutes } from './routes/repositoryImageSourceRoutes.js';

export function repositoryImageSourceRouteEntries(routes: ReturnType<typeof createRepositoryImageSourceRoutes>, limit: RequestHandler): RouteEntry[] {
  const path = '/api/agent-runtime/repository-image-sources/:id';
  return [
    ['get', path, requireManageRuntime, requireHumanBrowserSession, limit, routes.readImageSource],
    ['get', path + '/decision', requireManageRuntime, requireHumanBrowserSession, limit, routes.readImageSourceDecision],
    ['post', path + '/decision', requireManageRuntime, requireHumanBrowserSession, limit, routes.decideImageSource],
    ['get', path + '/build', requireManageRuntime, requireHumanBrowserSession, limit, routes.readBuildRequest],
    ['post', path + '/build', requireManageRuntime, requireHumanBrowserSession, limit, routes.decideBuildRequest],
    ['get', path + '/build/:buildId/receipt', requireManageRuntime, requireHumanBrowserSession, limit, routes.readBuildReceipt],
    ['get', path + '/artifact-decision', requireManageRuntime, requireHumanBrowserSession, limit, routes.readArtifactDecision],
    ['post', path + '/artifact-decision', requireManageRuntime, requireHumanBrowserSession, limit, routes.decideArtifact],
  ];
}
