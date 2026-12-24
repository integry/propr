import { DISCORD_THREAD_FLOOR, discordWorkLink, validDiscordId, type PluginContext } from '@propr/shared';
const THREAD_LIMIT = 200;
/** Before evicting an old mapping, persist a monotonic floor: loss of an old link can never turn its thread back into a start target. */
export async function makeRoomForThread(ctx: PluginContext, key: string, thread: string) {
  if (await ctx.state.get(key) !== undefined) return true;
  const keys = await ctx.state.keys('discord-thread:');
  if (keys.length >= THREAD_LIMIT) {
    const ids = keys.map(k => ({ key: k, id: k.substring(k.lastIndexOf(':') + 1) })).filter(item => validDiscordId(item.id))
      .sort((a, b) => a.id.length - b.id.length || a.id.localeCompare(b.id));
    let removed = false;
    for (const entry of ids.slice(0, 32)) {
      if (!discordWorkLink.safeParse(await ctx.state.get(entry.key)).success) continue; // Never evict an uncertain start.
      await ctx.state.update(DISCORD_THREAD_FLOOR, prior => validDiscordId(prior) && BigInt(prior) >= BigInt(entry.id) ? undefined : entry.id);
      await ctx.state.delete(entry.key); removed = true; break;
    }
    if (!removed) return false;
  }
  const floor = await ctx.state.get(DISCORD_THREAD_FLOOR);
  return floor === undefined || validDiscordId(floor) && BigInt(thread) > BigInt(floor);
}
