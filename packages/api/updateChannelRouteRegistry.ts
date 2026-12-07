import type { createUpdateChannelRoutes } from './routes/updateChannelRoutes.js';
import { requireManageRuntime } from './permissionGuards.js';
import type { RouteEntry } from './routeRegistry.js';

/** Settings → Updates: Stable or Development channel for a Fly deployment (#4119). Admin only. */
export function createUpdateChannelRouteEntries(routes: ReturnType<typeof createUpdateChannelRoutes>): RouteEntry[] {
  return [
    ['get', '/api/admin/updates/channel', requireManageRuntime, routes.getStatus],
    ['post', '/api/admin/updates/channel', requireManageRuntime, routes.applyUpdate],
  ];
}
