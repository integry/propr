import { PluginDeliveryError, slackRepositoryGrantUsers, type PluginContext, type PluginSettingValues } from '@propr/shared';
import { classifyLinkedCommand, LINKED_WORK_HELP, runLinkedWorkCommand, type LinkedWorkGrants, type LinkedWorkResult } from '../_shared/linkedWorkCommands.js';
import { SlackApiError, deliveryFailure, postMessage } from './api.js';
import { beginCommand, COMMAND_LEASE_MS, moveCommand } from './mentionRecords.js';
import { linkedThreadTarget } from './threads.js';

export function linkedGrants(settings: PluginSettingValues, repo: string, user: string): LinkedWorkGrants {
  return { allowStatus: slackRepositoryGrantUsers(settings, 'repositoryStatusUsers', repo).includes(user), allowFollowup: slackRepositoryGrantUsers(settings, 'repositoryFollowupUsers', repo).includes(user) };
}

async function execute(ctx: PluginContext, input: { repository: string; channel: string; user: string; ts: string; thread: string | null; team: string; plain: string }): Promise<LinkedWorkResult> {
  const { repository, channel, user, ts, thread, team, plain } = input;
  if (thread === null) {
    // Top-level prose retains legacy issue creation. Only a query or explicit command syntax belongs here.
    return { outcome: 'help', text: `${LINKED_WORK_HELP} To start new work, describe it in a new channel message.` };
  }
  const grants = linkedGrants(ctx.settings, repository, user);
  if (!grants.allowStatus && !grants.allowFollowup) return { outcome: 'refused', text: 'You do not have permission to request work or status here.' };
  const target = await linkedThreadTarget(ctx, repository, channel, thread);
  if (!target) return { outcome: 'refused', text: 'This thread does not identify one linked item. Use its ProPR thread or start a new channel message.' };
  return runLinkedWorkCommand(ctx, target, plain, `slack:${team}:${channel}:${ts}`, grants);
}

// A bare executable name also occurs in ordinary bug reports. Reserve only
// recognizable syntax after it; this table does not dispatch or parse CLI arguments.
const CLI_SUBCOMMANDS = new Set([
  'task list', 'task inspect', 'task get', 'task stop', 'task delete', 'task followup', 'task import', 'task revert',
  'pr readiness', 'repo list', 'repo add', 'repo remove', 'repo toggle', 'repo index', 'repo status',
  'goal capabilities', 'goal create', 'goal list', 'goal attention', 'goal inspect', 'goal input', 'goal continue',
  'goal inputs', 'goal wait', 'goal model', 'goal pause', 'goal resume', 'goal cancel',
  'runner list', 'runner add', 'runner token', 'runner set', 'runner limit', 'runner rate', 'runner enable',
  'runner disable', 'runner revoke', 'runner release', 'runner run', 'runner join', 'runner status', 'runner install',
  'config list', 'config get', 'config profile', 'config use', 'config set', 'deploy fly',
]);

function explicitProprCommand(plain: string): boolean {
  const [name, family, action] = plain.trim().split(/\s+/);
  if (name !== 'propr') return false;
  if (!family || /^-{1,2}[a-z]/i.test(family)) return true;
  if (family === 'help') return !action || [...CLI_SUBCOMMANDS].some(command => command.startsWith(`${action} `));
  return (!action && family === 'status') || CLI_SUBCOMMANDS.has(`${family} ${action}`);
}

/** A new channel message is not a linked-work command prompt. Keep exact
 * help/status queries and explicit command syntax out of issue creation, but
 * don't reserve bare words such as "deploy" or "task" that commonly begin issue titles.
 */
function isTopLevelCommand(plain: string): boolean {
  const firstLine = plain.split('\n', 1)[0].trim();
  const command = classifyLinkedCommand(plain);
  return command === 'help' || command === 'status'
    || /^\//.test(firstLine) || /^propr-cli(?:\s|$)/i.test(firstLine)
    || explicitProprCommand(plain);
}

/** Claim before reading or mutating: a simultaneous replay must not reply with an
 * uncertain result before the original delivery can post its confirmed outcome. */
export async function contextualMention(ctx: PluginContext, input: Parameters<typeof execute>[1]): Promise<LinkedWorkResult | null> {
  const { channel, ts, repository, thread, plain } = input;
  if (thread === null && (!plain || !isTopLevelCommand(plain))) return null;
  const message = channel + ':' + ts, owner = globalThis.crypto.randomUUID();
  const notice = await beginCommand(ctx, message, repository, owner);
  const duplicate: LinkedWorkResult = { outcome: 'duplicate', text: '' };
  if (notice === 'duplicate') return duplicate;
  if (notice !== 'acquired') throw new PluginDeliveryError('This mention is waiting for its processing slot', { retryAfterMs: notice === 'busy' ? COMMAND_LEASE_MS : 600_000 });
  let response: LinkedWorkResult;
  try {
    response = await execute(ctx, input);
  } catch (error) {
    await moveCommand(ctx, message, owner, 'executing', 'release');
    throw error;
  }
  if (!(await moveCommand(ctx, message, owner, 'executing', 'posting'))) return duplicate;
  try {
    await postMessage(ctx, channel, { text: response.text }, thread ?? ts);
  } catch (error) {
    if (error instanceof SlackApiError && ['ratelimited', 'rate_limited'].includes(error.code)) {
      await moveCommand(ctx, message, owner, 'posting', 'release');
      throw deliveryFailure(error, 'the contextual reply');
    }
    throw new PluginDeliveryError('Slack did not confirm the contextual reply. It will not be sent again; request status with a new mention.', { permanent: true });
  }
  await moveCommand(ctx, message, owner, 'posting', 'replied');
  return response;
}
