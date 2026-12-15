import type { Request } from 'express';
import type { Knex } from 'knex';
import { readGitHubTokenScopes } from '@propr/core';

/** A task reader may know this task's repository, but not every private repository in the installation. */
export async function addTaskGitHubGrants(db: Knex, req: Request, taskId: string,
  detail: { history: Record<string, unknown>[]; taskInfo: Record<string, unknown> }): Promise<void> {
  if (!detail.history.some(entry => (entry.metadata as {event?: string} | undefined)?.event === 'github.token_scope')) return;
  const info = detail.taskInfo;
  const visible = req.authorization?.role === 'admin' && req.authorization.permissions.includes('instance.manage_settings')
    ? 'all' : [`${info.repoOwner}/${info.repoName}`];
  info.githubGrants = await readGitHubTokenScopes(db, [taskId], visible, { includeGrantGroups: true });
}
