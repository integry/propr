import { DISCORD_THREAD_FLOOR, discordWorkLink, validDiscordId, recentDiscordReplies, type PluginContext, type PluginJsonValue } from '@propr/shared';
const THREAD_LIMIT = 200;
const isObject = (value: PluginJsonValue | undefined): value is Record<string, PluginJsonValue> => !!value && typeof value === 'object' && !Array.isArray(value);
const idAt = (ms: number) => ((BigInt(ms) - 1420070400000n) << 22n).toString();

export const aboveDiscordFloor = (floor: PluginJsonValue | undefined, thread: string) =>
  floor === undefined || validDiscordId(floor) && BigInt(thread) > BigInt(floor);

/** Floor advancement and deletion must commit together, against the currently bound link and reply receipts. */
async function retire(ctx: PluginContext, key: string, id: string, thread: string) {
  const nowId = idAt(Date.now());
  let retired = false;
  await ctx.state.updatePair([DISCORD_THREAD_FLOOR, key], ([floor, old]) => {
    retired = false;
    if (!aboveDiscordFloor(floor, thread) || !isObject(old)) return undefined;
    if (old.retired !== id && (!discordWorkLink.safeParse(old).success ||
      Object.values(recentDiscordReplies(old.replies, nowId)).some(value => value !== 'sent'))) return undefined;
    retired = true;
    const newFloor = validDiscordId(floor) && BigInt(floor) >= BigInt(id) ? undefined : { kind: 'set' as const, value: id };
    return [newFloor, { kind: 'delete' }];
  });
  return retired;
}

/** Persist the monotonic floor when losing an old mapping; an old thread can never become a start target again. */
export async function makeRoomForThread(ctx: PluginContext, key: string, thread: string) {
  if (await ctx.state.get(key) !== undefined) return true;
  if (!aboveDiscordFloor(await ctx.state.get(DISCORD_THREAD_FLOOR), thread)) return false;
  const keys = await ctx.state.keys('discord-thread:');
  if (keys.length < THREAD_LIMIT) return true;
  const ids = keys.map(key => ({ key, id: key.substring(key.lastIndexOf(':') + 1) })).filter(item => validDiscordId(item.id) && BigInt(item.id) < BigInt(thread))
    .sort((a, b) => a.id.length - b.id.length || a.id.localeCompare(b.id));
  for (const entry of ids) {
    if (await retire(ctx, entry.key, entry.id, thread)) return true;
  }
  return false;
}
