import { createHash } from 'node:crypto';
import type { PluginContext, PluginSettingValues } from '@propr/shared';
import { classifyLinkedCommand, runLinkedWorkCommand } from './linkedWorkCommands.js';
import { dispatchTrackerReply } from './trackerReply.js';
import { readTicket } from './trackerRecords.js';

const MINUTE = 60_000;
// Bound source age and acknowledgement state together. Never evict a live receipt to make room.
const WINDOW = 30 * MINUTE;
export const commandTimeOk = (created: number, received: number, now = Date.now()): boolean =>
  Number.isFinite(created) && Number.isFinite(received) && received - created <= WINDOW && created <= received + MINUTE &&
  now >= received - MINUTE && now - created <= WINDOW;
export const recordOf = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
export const commandBody = (text: unknown): string | null => {
  if (typeof text !== 'string' || text.length > 4200 || /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/u.test(text)) return null;
  const match = /^@ProPR(?:[ \t]+|$)([\s\S]*)$/i.exec(text);
  return match ? match[1].trim() || 'help' : null;
};
export const trackerCommandsEnabled = (settings: PluginSettingValues): boolean =>
  ['repositoryStatusAuthors', 'repositoryFollowupAuthors'].some(key => Object.values(recordOf(settings[key])).some(v => typeof v === 'string' && v.trim()));

export function trackerActorAllowed(settings: PluginSettingValues, permission: string, repository: string, author: string): boolean {
  const values = Object.entries(recordOf(settings[permission]))
    .filter(([key]) => key.toLowerCase() === repository.toLowerCase());
  if (values.length !== 1 || typeof values[0][1] !== 'string') return false;
  return values[0][1].split(',').some(id => id.trim() === author);
}

export type CommandResult = { outcome: 'command' | 'ignored'; reason: string; ticket: null; repository: null; issue: null };
export const ignoredCommand = (reason: string): CommandResult => ({ outcome: 'ignored', reason, ticket: null, repository: null, issue: null });
export interface TrackerCommand {
  id: string; author: string; text: string; source: string;
  currentRoute(): Promise<{ repository: string; audience: string } | null>;
  reply(text: string): Promise<void>;
  rateLimited(error: unknown): boolean;
}

/** Only an administrator-configured actor/repository pair can act on its existing hand-off. */
export async function executeTrackerCommand(ctx: PluginContext, command: TrackerCommand): Promise<CommandResult> {
  const ticket = await readTicket(ctx, command.id);
  if (!ticket || ticket.s !== 'created' || !Number.isSafeInteger(ticket.n) || ticket.n! < 1) return ignoredCommand('not_linked');
  if (ctx.repositories !== null && !ctx.repositories.some(repo => repo.toLowerCase() === ticket.r.toLowerCase())) return ignoredCommand('repository_out_of_scope');
  const grants = {
    allowStatus: trackerActorAllowed(ctx.settings, 'repositoryStatusAuthors', ticket.r, command.author),
    allowFollowup: trackerActorAllowed(ctx.settings, 'repositoryFollowupAuthors', ticket.r, command.author),
  };
  if (!grants.allowStatus && !grants.allowFollowup) return ignoredCommand('not_authorized');
  const current = await command.currentRoute();
  if (!current || current.repository.toLowerCase() !== ticket.r.toLowerCase()) return ignoredCommand('mapping_changed');
  const reason = await dispatchTrackerReply(ctx, { source: command.source,
    // A cached acknowledgment is never sent after the actor's current grant or linked target changed.
    scope: createHash('sha256').update(JSON.stringify([ticket.r, ticket.n, grants.allowStatus, grants.allowFollowup, current.audience])).digest('hex'),
    checkBeforeWrite: grants.allowFollowup && classifyLinkedCommand(command.text) === 'followup',
    run: () => runLinkedWorkCommand(ctx, { repository: ticket.r, kind: 'issue', number: ticket.n! }, command.text, command.source, grants),
    validate: async () => {
      const fresh = await command.currentRoute();
      return fresh?.repository.toLowerCase() === ticket.r.toLowerCase() && fresh.audience === current.audience;
    },
    send: command.reply, rateLimited: command.rateLimited });
  return { outcome: 'command', reason, ticket: null, repository: null, issue: null };
}
