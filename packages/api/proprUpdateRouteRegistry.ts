import type { createProprUpdateRoutes } from './routes/proprUpdateRoutes.js';
import { requireManageRuntime, requireManageSettings } from './permissionGuards.js';
import type { RouteEntry } from './routeRegistry.js';

/** Settings → About & updates and the Fly one-click update (issue #4118). */
export function createProprUpdateRouteEntries(routes: ReturnType<typeof createProprUpdateRoutes>): RouteEntry[] {
  return [
    ['get', '/api/admin/updates', requireManageSettings, routes.getStatus],
    ['post', '/api/admin/updates/check', requireManageSettings, routes.checkNow],
    // Restarting the instance into another image is a runtime change.
    ['put', '/api/admin/updates/fly/token', requireManageRuntime, routes.putFlyToken],
    ['delete', '/api/admin/updates/fly/token', requireManageRuntime, routes.deleteFlyToken],
    ['post', '/api/admin/updates/fly/prepare', requireManageRuntime, routes.prepareFlyUpdate],
    ['delete', '/api/admin/updates/fly/prepare', requireManageRuntime, routes.cancelFlyUpdate],
    ['post', '/api/admin/updates/fly', requireManageRuntime, routes.startFlyUpdate],
    ['post', '/api/admin/updates/fly/rollback/prepare', requireManageRuntime, routes.prepareFlyRollback],
    ['post', '/api/admin/updates/fly/rollback', requireManageRuntime, routes.rollbackFlyUpdate],
    ['post', '/api/admin/updates/restart-hold', requireManageRuntime, routes.holdRestart],
    ['delete', '/api/admin/updates/restart-hold', requireManageRuntime, routes.releaseRestartHold],
  ];
}
