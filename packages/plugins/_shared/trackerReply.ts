import { PluginDeliveryError, type PluginContext, type PluginJsonValue } from '@propr/shared';

/** Successful, pending, sending or unconfirmed provider acknowledgement, independent
 * of the task receipt. A pending action can be retried against the idempotent backend.
 * Only an explicit provider rate-limit response is safe to replay after sending. */
type Phase = 'ready' | 'sending' | 'done' | 'unknown';
type Receipt = { at: number; phase: Phase };
const TTL = 32 * 60_000;
const uncertain = () => new PluginDeliveryError('The provider may have received the acknowledgment. Check the linked ticket; it will not be posted again.', { permanent: true });
function records(current: unknown, now: number): Record<string, Receipt> {
  const values = !current || typeof current !== 'object' || Array.isArray(current) ? {} : current;
  return Object.fromEntries(Object.entries(values).flatMap(([key, value]) => {
    const receipt = value as Receipt | null;
    return receipt && Number.isFinite(receipt.at) && receipt.at > now - TTL ? [[key, receipt]] : [];
  }));
}
type Action = 'admit' | 'take' | 'done' | 'release' | 'unknown';
async function advance(ctx: PluginContext, key: string, action: Action): Promise<boolean> {
  let proceed = false;
  await ctx.state.update('ticket-command-replies', current => {
    proceed = false;
    const now = Date.now();
    const existing = records(current, now);
    const previous = existing[key];
    if (action === 'admit' || action === 'take') {
      if (previous?.phase === 'done') return undefined;
      if (previous?.phase === 'unknown') throw uncertain();
      if (previous?.phase === 'sending') {
        if (now - previous.at > 60_000) throw uncertain();
        throw new PluginDeliveryError('Another delivery is posting the ticket acknowledgment.', { retryAfterMs: 2000 });
      }
      proceed = true;
      if (action === 'admit' && previous) return undefined;
    }
    const phase: Phase = action === 'admit' || action === 'release' ? 'ready' : action === 'take' ? 'sending' : action;
    const next = { ...existing, [key]: { at: now, phase } };
    // Leave room for every admitted receipt to become 'sending' or 'unknown'.
    const reservedBytes = Buffer.byteLength(JSON.stringify(next)) + Object.values(next).reduce((n, r) => n + (7 - r.phase.length), 0);
    if (reservedBytes > 15 * 1024) throw new PluginDeliveryError('Ticket command receipts are temporarily full. Retry later.', { retryAfterMs: 60_000 });
    return next as unknown as PluginJsonValue;
  });
  return proceed;
}
export const admitReply = (ctx: PluginContext, source: string) => advance(ctx, source, 'admit');
export async function postReply(ctx: PluginContext, request: {
  source: string; send(): Promise<void>; rateLimited(error: unknown): boolean;
}): Promise<void> {
  if (!await advance(ctx, request.source, 'take')) return;
  try { await request.send(); }
  catch (error) {
    if (request.rateLimited(error)) { await advance(ctx, request.source, 'release'); throw error; }
    await advance(ctx, request.source, 'unknown'); throw uncertain();
  }
  await advance(ctx, request.source, 'done');
}
