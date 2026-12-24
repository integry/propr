/** Discord signs a guild application command, not an ordinary chat message. Persist only this projection. */
import { z } from 'zod';
import { PLUGIN_REPOSITORY_PATTERN } from './pluginInstallations.js';
import type { PluginSettingValues } from './pluginInstallations.js';

const snowflake = z.string().regex(/^[1-9][0-9]{16,19}$/);
const prose = z.string().trim().min(1).max(2000).refine(s => !s.split(/\r?\n/).some(line => /^\s*\//.test(line)), 'Use ordinary prose, not commands');
const subcommand = z.union([
  z.object({ type: z.literal(1), name: z.literal('status'), options: z.array(z.never()).max(0).optional() }),
  z.object({ type: z.literal(1), name: z.enum(['start', 'followup']), options: z.tuple([z.object({ type: z.literal(3), name: z.literal('instructions'), value: prose })]) }),
]);
const command = z.object({
  type: z.literal(2), id: snowflake, application_id: snowflake, guild_id: snowflake,
  app_permissions: z.string().refine(bits => {
    if (!/^\d{1,20}$/.test(bits)) return false;
    const required = (1n << 10n) | (1n << 38n); // VIEW_CHANNEL and SEND_MESSAGES_IN_THREADS
    return (BigInt(bits) & required) === required || (BigInt(bits) & 8n) !== 0n;
  }),
  context: z.literal(0).optional(), version: z.literal(1), channel_id: snowflake,
  channel: z.object({ id: snowflake, type: z.union([z.literal(11), z.literal(12)]), parent_id: snowflake }),
  authorizing_integration_owners: z.object({ "0": snowflake }),
  member: z.object({ user: z.object({ id: snowflake, bot: z.literal(false).optional(), system: z.literal(false).optional() }) }),
  data: z.object({ type: z.literal(1), name: z.literal('propr'), options: z.tuple([subcommand]) }),
});
const oid = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
export const discordWorkLink = z.object({ repository: z.string().regex(PLUGIN_REPOSITORY_PATTERN), kind: z.enum(['issue', 'pull_request']), number: oid });
export type DiscordWorkLink = z.infer<typeof discordWorkLink>;
export const discordCommandSchema = z.strictObject({
  id: snowflake, app: snowflake, guild: snowflake, channel: snowflake, parent: snowflake, actor: snowflake,
  action: z.enum(['status', 'followup', 'start']), text: z.string().max(2000),
});
export type DiscordCommand = z.infer<typeof discordCommandSchema>;
export const storedDiscordCommand = z.strictObject({
  request: discordCommandSchema, repository: z.string().regex(PLUGIN_REPOSITORY_PATTERN), link: discordWorkLink.nullable(), installedAt: z.number(), updatedAt: z.number(),
});
export type StoredDiscordCommand = z.infer<typeof storedDiscordCommand>;
/** A reply reservation remains protected longer than the 24-hour command job life. */
export function recentDiscordReplies(value:unknown, id:string): Record<string,string> {
  const cutoff=BigInt(id)-(BigInt(48*3_600_000)<<22n);
  return Object.fromEntries(entries(value).filter(([key,v])=>validDiscordId(key)&&BigInt(key)>cutoff&&typeof v==='string')) as Record<string,string>;
}
export function discordReplyCapacity(value:unknown,id:string) {
  const replies=entries(value).find(([key])=>key==='replies')?.[1];
  return Object.keys(recentDiscordReplies(replies,id)).length<256;
}
export const DISCORD_THREAD_FLOOR = 'discord-oldest-retired-thread';
export const discordThreadKey = (app: string, guild: string, parent: string, channel: string) => `discord-thread:${app}:${guild}:${parent}:${channel}`;
export const discordDeliveryId = (id: string) => `discord-interaction:${id}`;
export const validDiscordId = (id: unknown): id is string => snowflake.safeParse(id).success;
export function parseDiscordCommand(body: unknown): DiscordCommand | null {
  const result = command.safeParse(body);
  if (!result.success) return null;
  const { id, application_id: app, guild_id: guild, channel_id: channel, member, data } = result.data;
  if (result.data.authorizing_integration_owners["0"] !== guild || result.data.channel.id !== channel || channel === result.data.channel.parent_id) return null;
  const op = data.options[0];
  return { id, app, guild, channel, parent: result.data.channel.parent_id, actor: member.user.id, action: op.name, text: op.name === 'status' ? '' : op.options[0].value };
}
const entries = (v: unknown): [string, unknown][] => v && typeof v === 'object' && !Array.isArray(v) ? Object.entries(v) : [];
const actions = { status: 'discordStatusUsers', followup: 'discordFollowupUsers', start: 'discordStartUsers' } as const;
/** All three grants deny by default; a selected channel or Discord server role is not a grant. */
export function discordCommandRepository(settings: PluginSettingValues, r: DiscordCommand): string | null {
  if (settings.discordCommands !== true || settings.discordAppId !== r.app || settings.discordGuildId !== r.guild) return null;
  const routes = entries(settings.discordRepositoryChannels);
  const mapped = routes.filter(([, v]) => v === r.parent);
  if (mapped.length !== 1) return null;
  const repo = mapped[0][0].toLowerCase();
  if (!PLUGIN_REPOSITORY_PATTERN.test(repo) || routes.filter(([k]) => k.toLowerCase() === repo).length !== 1) return null;
  const grants = entries(settings[actions[r.action]]).filter(([k]) => k.toLowerCase() === repo);
  if (grants.length !== 1 || typeof grants[0][1] !== 'string') return null;
  const ids = grants[0][1].trim().split(/[\s,]+/);
  return ids.length && ids.every(validDiscordId) && ids.includes(r.actor) ? repo : null;
}
