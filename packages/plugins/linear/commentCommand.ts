import type { PluginContext } from '@propr/shared';
import { commandBody, commandTimeOk, executeTrackerCommand, ignoredCommand, recordOf, type CommandResult } from '../_shared/trackerCommand.js';
import { LinearApiError, commentOnTicket, deliveryFailure, getCommandTicket } from './api.js';
import { ticketRepository } from './settings.js';

const UUID = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;
const uuid = (v: unknown): string | null => typeof v === 'string' && UUID.test(v) ? v : null;

/** Called after timestamp and webhook-signature checks. Linear actors may also
 * be applications and integrations; only an explicit human author may act. */
export async function linearCommentCommand(body: unknown, received: number, ctx: PluginContext): Promise<CommandResult> {
  const payload = recordOf(body);
  const data = recordOf(payload.data);
  const actor = recordOf(payload.actor);
  const text = commandBody(data.body);
  if (payload.action !== 'create' || data.edited === true || data.archivedAt || text === null) return ignoredCommand('not_a_new_command');
  const issue = uuid(data.issueId);
  const comment = uuid(data.id);
  const org = uuid(payload.organizationId);
  const author = uuid(actor.id);
  if (!org || !issue || !comment) return ignoredCommand('unknown_ticket');
  if (actor.type !== 'user' || !author || data.userId !== author || data.botActor || data.integrationId) return ignoredCommand('not_human_author');
  if (!commandTimeOk(Date.parse(typeof data.createdAt === 'string' ? data.createdAt : ''), received)) return ignoredCommand('stale');
  try {
    return await executeTrackerCommand(ctx, {
      id: issue, author, text, source: `linear:${org}:${issue}:${comment}`,
      currentRepository: async () => {
        const ticket = await getCommandTicket(ctx, issue);
        return ticket?.id !== issue ? null : ticketRepository(ctx.settings, {
          teamId: ticket.team?.id ?? null, teamKey: ticket.team?.key ?? null, projectId: ticket.project?.id ?? null,
        }).repository;
      },
      rateLimited: error => error instanceof LinearApiError && error.code === 'RATELIMITED',
      reply: message => commentOnTicket(ctx, issue, `${message}\n\n_Posted by ProPR._`),
    });
  } catch (error) { throw deliveryFailure(error, 'handling a linked ticket command'); }
}
