import { PluginDeliveryError, slackRepositoryGrantUsers, type PluginContext, type PluginSettingValues } from '@propr/shared';
import { classifyLinkedCommand, LINKED_WORK_HELP, runLinkedWorkCommand, type LinkedWorkGrants, type LinkedWorkResult } from '../_shared/linkedWorkCommands.js';
import { SlackApiError, deliveryFailure, postMessage } from './api.js';
import { deleteMention, reserveMention, writeMention } from './mentionRecords.js';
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

/** The work has a separate durable source receipt. Claim its provider reply once, even across concurrent deliveries. */
export async function acknowledgeContext(ctx: PluginContext, delivery: { message: string; repository: string; channel: string; thread: string }, response: LinkedWorkResult): Promise<'sent' | 'duplicate'> {
  const { message, repository, channel, thread } = delivery;
  const notice = await reserveMention(ctx, message, repository);
  if (notice === 'duplicate') return 'duplicate';
  if (notice === 'full') throw new PluginDeliveryError('Too many recent mentions to acknowledge this reply now', { retryAfterMs: 600_000 });
  try {
    await postMessage(ctx, channel, { text: response.text }, thread);
  } catch (error) {
    // Only an explicit rate refusal proves Slack didn't accept this post and a replay can safely send it.
    if (error instanceof SlackApiError && ['ratelimited', 'rate_limited'].includes(error.code)) {
      await deleteMention(ctx, message);
      throw deliveryFailure(error, 'the contextual reply');
    }
    throw new PluginDeliveryError('Slack did not confirm the contextual reply. It will not be sent again; request status with a new mention.', { permanent: true });
  }
  await writeMention(ctx, { m: message, s: 'replied' });
  return 'sent';
}
