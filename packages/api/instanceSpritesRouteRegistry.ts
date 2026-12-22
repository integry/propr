import type { createInstanceSpritesRoutes } from './routes/instanceSpritesRoutes.js';
import { requireManageRuntime } from './permissionGuards.js';
import type { RouteEntry } from './routeRegistry.js';

/** Instance-admin listing and removal of this instance's Sprites (issue #3827 follow-up). */
export function createInstanceSpritesRouteEntries(routes: ReturnType<typeof createInstanceSpritesRoutes>): RouteEntry[] {
  return [
    ['get', '/api/admin/sprites', requireManageRuntime, routes.getSprites],
    ['put', '/api/admin/sprites/token', requireManageRuntime, routes.updateToken],
    ['put', '/api/admin/sprites/version', requireManageRuntime, routes.updateVersion],
    ['put', '/api/admin/sprites/capacity', requireManageRuntime, routes.updateCapacity],
    ['post', '/api/admin/sprites/remove', requireManageRuntime, routes.removeSprites],
  ];
}
