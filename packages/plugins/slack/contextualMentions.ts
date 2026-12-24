import { slackRepositoryGrantUsers, type PluginContext, type PluginSettingValues } from '@propr/shared';
import { classifyLinkedCommand, LINKED_WORK_HELP, runLinkedWorkCommand, type LinkedWorkGrants, type LinkedWorkResult } from '../_shared/linkedWorkCommands.js';
import { linkedThreadTarget } from './threads.js';

export function linkedGrants(settings: PluginSettingValues, repo: string, user: string): LinkedWorkGrants {
  return { allowStatus: slackRepositoryGrantUsers(settings, 'repositoryStatusUsers', repo).includes(user), allowFollowup: slackRepositoryGrantUsers(settings, 'repositoryFollowupUsers', repo).includes(user) };
}

export async function contextualMention(ctx: PluginContext, input: { repository: string; channel: string; user: string; ts: string; thread: string | null; team: string; plain: string }): Promise<LinkedWorkResult | null> {
  const { repository, channel, user, ts, thread, team, plain } = input;
  if (thread === null) {
    // Top-level prose retains legacy issue creation. Never silently turn a query, typo in a CLI family, or slash command into new work.
    if (!plain || classifyLinkedCommand(plain.split('\n', 1)[0]) === 'followup') return null;
    return { outcome: 'help', text: `${LINKED_WORK_HELP} To start new work, describe it in a new channel message.` };
  }
  const grants = linkedGrants(ctx.settings, repository, user);
  if (!grants.allowStatus && !grants.allowFollowup) return { outcome: 'refused', text: 'You do not have permission to request work or status here.' };
  const target = await linkedThreadTarget(ctx, repository, channel, thread);
  if (!target) return { outcome: 'refused', text: 'This thread does not identify one linked item. Use its ProPR thread or start a new channel message.' };
  return runLinkedWorkCommand(ctx, target, plain, `slack:${team}:${channel}:${ts}`, grants);
}
