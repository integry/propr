import { PluginDeliveryError, type PluginContext, type PluginSettingValues } from '@propr/shared';
import { runLinkedWorkCommand } from './linkedWorkCommands.js';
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

/** An external comment POST can succeed even if its response is lost. Reserve before sending it. */
async function reserveReply(ctx: PluginContext, source: string): Promise<boolean> {
  const now = Date.now();
  let reserved = false;
  await ctx.state.update('ticket-command-replies', current => {
    reserved = false;
    const entries = Object.entries(recordOf(current)).filter(([, expires]) => typeof expires === 'number' && expires > now);
    if (entries.some(([id]) => id === source)) return undefined;
    const updated = { ...Object.fromEntries(entries) as Record<string, number>, [source]: now + WINDOW + 2 * MINUTE };
    if (Buffer.byteLength(JSON.stringify(updated)) > 15 * 1024) throw new PluginDeliveryError('Ticket command replies are temporarily full. Retry later.', { retryAfterMs: MINUTE });
    reserved = true;
    return updated;
  });
  return reserved;
}

export type CommandResult = { outcome: 'command' | 'ignored'; reason: string; ticket: null; repository: null; issue: null };
export const ignoredCommand = (reason: string): CommandResult => ({ outcome: 'ignored', reason, ticket: null, repository: null, issue: null });
export interface TrackerCommand {
  id: string; author: string; text: string; source: string;
  currentRepository(): Promise<string | null>;
  reply(text: string): Promise<void>;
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
  const current = await command.currentRepository();
  if (!current || current.toLowerCase() !== ticket.r.toLowerCase()) return ignoredCommand('mapping_changed');
  const response = await runLinkedWorkCommand(ctx, { repository: ticket.r, kind: 'issue', number: ticket.n! }, command.text, command.source, grants);
  if (response.outcome !== 'duplicate' && await reserveReply(ctx, command.source)) {
    await command.reply(response.text);
  }
  return { outcome: 'command', reason: response.outcome, ticket: null, repository: null, issue: null };
}
