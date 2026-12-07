import type { createRunnerRoutes } from './routes/runnerRoutes.js';
import { withDemoViewerBoundary } from './demoViewerRoutes.js';
import { requireManageMembers } from './permissionGuards.js';
import type { RouteEntry } from './routeRegistry.js';

/**
 * Administrator-only remote runner management. A runner receives repository
 * tokens and provider credentials for its runs, so these share the role check
 * of instance member management, and every change is in the same audit log.
 */
export function createRunnerRouteEntries(routes: ReturnType<typeof createRunnerRoutes>): RouteEntry[] {
  return ([
    ['get', '/api/admin/runners', requireManageMembers, routes.list],
    ['post', '/api/admin/runners', requireManageMembers, routes.create],
    ['post', '/api/admin/runners/:runnerId/enrolment-token', requireManageMembers, routes.rotateEnrolmentToken],
    ['post', '/api/admin/runners/:runnerId/revoke', requireManageMembers, routes.revoke],
    ['delete', '/api/admin/runners/:runnerId', requireManageMembers, routes.remove],
  ] satisfies RouteEntry[]).map(withDemoViewerBoundary);
}
