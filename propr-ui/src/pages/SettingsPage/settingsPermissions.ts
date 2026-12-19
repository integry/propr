import type { CurrentUser } from '../../api/proprTypes';
import { userHasPermission } from '../../contexts/AuthContext';

/** Instance data (database export, repository cache cleanup). */
export const canManageInstanceStorage = (user: CurrentUser | null): user is CurrentUser =>
  user?.role === 'admin' && userHasPermission(user, 'instance.manage_settings');

/** Follow-up handoffs held for an operator. */
export const canManageHeldFollowups = (user: CurrentUser | null): user is CurrentUser =>
  user?.role === 'admin' && userHasPermission(user, 'instance.manage_runtime');

/** Plugins: a durable administrator who may change instance settings, as the plugin API requires. */
export const canManagePlugins = (user: CurrentUser | null): user is CurrentUser =>
  user?.role === 'admin' && userHasPermission(user, 'instance.manage_settings');

/** The instance's agent runtime resources (Sprites cleanup). */
export const canManageAgentRuntime = (user: CurrentUser | null): user is CurrentUser =>
  user?.role === 'admin' && userHasPermission(user, 'instance.manage_runtime');

/**
 * Runners (Settings > Runners and the agent's runner picker): the status route and its live room
 * require `instance.manage_settings`; listing and every change (add, limit, rate, enable, revoke)
 * require `instance.manage_members`. A user with only one of them would see controls that fail.
 */
export const canManageRunners = (user: CurrentUser | null): user is CurrentUser =>
  userHasPermission(user, 'instance.manage_settings') && userHasPermission(user, 'instance.manage_members');
