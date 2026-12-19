import type { createRunnerRoutes } from './routes/runnerRoutes.js';
import { withDemoViewerBoundary } from './demoViewerRoutes.js';
import { requireManageMembers, requireManageSettings } from './permissionGuards.js';
import type { RouteEntry } from './routeRegistry.js';

/**
 * Administrator-only remote runner management. A runner receives repository
 * tokens and provider credentials for its runs, so changes share the role
 * check of instance member management, and enrolment changes are in the same
 * audit log. The runners status (Settings > Runners) is readable by every
 * role that may see instance settings.
 */
export function createRunnerRouteEntries(routes: ReturnType<typeof createRunnerRoutes>): RouteEntry[] {
  return ([
    ['get', '/api/admin/runners', requireManageMembers, routes.list],
    ['get', '/api/admin/runners/status', requireManageSettings, routes.status],
    ['post', '/api/admin/runners/remote', requireManageMembers, routes.addRemote],
    ['post', '/api/admin/runners/provider', requireManageMembers, routes.addProvider],
    ['put', '/api/admin/runners/:runnerId/limit', requireManageMembers, routes.setLimit],
    ['put', '/api/admin/runners/:runnerId/rate', requireManageMembers, routes.setRate],
    ['put', '/api/admin/runners/:runnerId/settings', requireManageMembers, routes.setSettings],
    ['post', '/api/admin/runners/:runnerId/enable', requireManageMembers, routes.enable],
    ['post', '/api/admin/runners/:runnerId/disable', requireManageMembers, routes.disable],
    ['post', '/api/admin/runners/:runnerId/test', requireManageMembers, routes.test],
    ['post', '/api/admin/runners', requireManageMembers, routes.create],
    ['post', '/api/admin/runners/:runnerId/enrolment-token', requireManageMembers, routes.rotateEnrolmentToken],
    ['post', '/api/admin/runners/:runnerId/revoke', requireManageMembers, routes.revoke],
    ['post', '/api/admin/runners/:runnerId/release-runs', requireManageMembers, routes.releaseRuns],
    ['delete', '/api/admin/runners/:runnerId', requireManageMembers, routes.remove],
  ] satisfies RouteEntry[]).map(withDemoViewerBoundary);
}
