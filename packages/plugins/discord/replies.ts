import { PluginDeliveryError, parsePluginRetryAfter, type PluginContext, type PluginJsonValue, type StoredDiscordCommand } from '@propr/shared';

type Entry = 'posting' | 'sent';
type Entries = Record<string, Entry>;
const object = (v: PluginJsonValue | undefined): v is Record<string, PluginJsonValue> => !!v && typeof v === 'object' && !Array.isArray(v);
const permanent = (s: string) => new PluginDeliveryError(s, { permanent: true });
/** Keep per-interaction receipts beyond Discord's short nonce dedup window. The host expires jobs after 24 h. */
function recent(value: PluginJsonValue | undefined, id: string): Entries {
  const cutoff = BigInt(id) - (BigInt(48 * 3_600_000) << 22n);
  return Object.fromEntries(Object.entries(object(value) ? value : {}).filter(([k, v]) => /^\d{17,20}$/.test(k) && BigInt(k) > cutoff && (v === 'posting' || v === 'sent'))) as Entries;
}

export async function postThreadResult(ctx: PluginContext, job: StoredDiscordCommand, key: string, content: string) {
  const { channel, id } = job.request;
  let outcome: 'send' | 'sent' | 'uncertain' | 'blocked' = 'blocked';
  await ctx.state.update(key, old => {
    if (!object(old) || old.repository !== job.repository) return undefined;
    const entries = recent(old.replies, id);
    if (entries[id] === 'sent') { outcome = 'sent'; return undefined; }
    if (entries[id] === 'posting') { outcome = 'uncertain'; return undefined; }
    if (Object.keys(entries).length >= 256) return undefined;
    outcome = 'send'; return { ...old, replies: { ...entries, [id]: 'posting' } };
  });
  // The synchronous state callback updates this value inside an atomic transaction.
  switch (outcome as string) {
    case 'sent': return;
    case 'uncertain': throw permanent('The previous reply outcome is uncertain; check the thread before requesting status again');
    case 'send': break;
    default: throw permanent('Thread mapping or reply capacity changed; check the plugin Activity');
  }
  const finish = async (sent: boolean) => ctx.state.update(key, old => {
    if (!object(old) || !object(old.replies) || old.replies[id] !== 'posting') return undefined;
    const entries = { ...old.replies }; if (sent) entries[id] = 'sent'; else delete entries[id];
    return { ...old, replies: entries };
  });
  const result = await ctx.http('discord-bot')(`https://discord.com/api/v10/channels/${channel}/messages`, {
    method: 'POST', json: { content, allowed_mentions: { parse: [] }, nonce: id, enforce_nonce: true },
  });
  if (result.ok) { await finish(true); return; }
  if (result.status === 429) {
    await finish(false);
    throw new PluginDeliveryError('Discord rate limited the thread reply', { retryAfterMs: parsePluginRetryAfter(result.headers['retry-after']) });
  }
  throw permanent('Discord did not confirm the command result. Check the thread before asking again');
}
