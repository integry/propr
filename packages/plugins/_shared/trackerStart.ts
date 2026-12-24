import type { PluginSettingValues } from '@propr/shared';
import { recordOf, trackerActorAllowed } from './trackerCommand.js';

/** The provider's signed event actor, never the ticket reporter, assignee or display name. */
export function labelStartAllowed(settings: PluginSettingValues, repository: string, human: string | null): boolean {
  if (settings.labelStartPolicy === 'project-editors') return true; // explicitly selected or preserved pre-upgrade policy
  return (settings.labelStartPolicy === 'listed-users' || settings.labelStartPolicy === undefined) &&
    human !== null && trackerActorAllowed(settings, 'repositoryStartAuthors', repository, human);
}
export function jiraActor(value: unknown): string | null {
  const user = recordOf(value);
  return user.accountType === 'atlassian' && user.active !== false && typeof user.accountId === 'string' &&
    /^[A-Za-z0-9:-]{1,128}$/.test(user.accountId) ? user.accountId : null;
}
export function linearActor(value: unknown): string | null {
  const user = recordOf(value);
  return user.type === 'user' && typeof user.id === 'string' && /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(user.id) ? user.id : null;
}
