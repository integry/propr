import { randomUUID } from 'node:crypto';
import { PluginDeliveryError, type PluginContext, type PluginJsonValue } from '@propr/shared';
import type { LinkedWorkResult } from './linkedWorkCommands.js';

type Phase = 'dispatch' | 'posting' | 'retry' | 'done' | 'unknown';
type Receipt = { at: number; phase: Phase; owner?: string; scope?: string; reply?: LinkedWorkResult };
type Book = Record<string, Receipt>;
const TTL = 32 * 60_000;
const OWNER_MS = 60_000; // exceeds the official webhook handler timeout
const uncertain = () => new PluginDeliveryError('The provider may have received the acknowledgment. Check the linked ticket; it will not be posted again.', { permanent: true });
const inProgress = () => new PluginDeliveryError('Another delivery is processing this ticket command.', { retryAfterMs: 2000 });

function active(current: unknown, now: number): Book {
  const values = !current || typeof current !== 'object' || Array.isArray(current) ? {} : current;
  return Object.fromEntries(Object.entries(values).flatMap(([key, value]) => {
    const receipt = value as Receipt | null;
    return receipt && Number.isFinite(receipt.at) && receipt.at > now - TTL ? [[key, receipt]] : [];
  }));
}
// Reserve the largest fixed-copy reply + ownership marker at admission. A full
// journal rejects new commands before dispatch and does not evict live entries.
function cost(book: Book): number {
  return Object.entries(book).reduce((sum, [key, r]) => {
    const max = ['done', 'unknown'].includes(r.phase) ? r : { ...r, owner: '0'.repeat(36), phase: 'dispatch', reply: { outcome: 'duplicate', text: 'X'.repeat(256) } };
    return sum + Buffer.byteLength(JSON.stringify(key) + ':' + JSON.stringify(max)) + 1;
  }, 2);
}
interface Request {
  source: string; scope: string; run(): Promise<LinkedWorkResult>;
  checkBeforeWrite: boolean;
  validate(): Promise<boolean>;
  send(text: string): Promise<void>; rateLimited(error: unknown): boolean;
}
async function claim(ctx: PluginContext, request: Request, owner: string): Promise<false | { reply?: LinkedWorkResult }> {
  let claimed: false | { reply?: LinkedWorkResult } = false;
  await ctx.state.update('ticket-command-replies', current => {
    claimed = false;
    const now = Date.now(), book = active(current, now), old = book[request.source];
    if (old?.phase === 'done' || (old?.scope && old.scope !== request.scope)) return undefined;
    if (old?.phase === 'unknown' || (old?.phase === 'posting' && now - old.at >= OWNER_MS)) throw uncertain();
    if (old?.phase === 'posting' || (old?.phase === 'dispatch' && old.owner && now - old.at < OWNER_MS)) throw inProgress();
    claimed = { reply: old?.reply };
    book[request.source] = { phase: 'dispatch', at: now, owner, scope: request.scope, ...(old?.reply && { reply: old.reply }) };
    if (cost(book) > 15 * 1024) throw new PluginDeliveryError('Ticket command receipts are temporarily full. Retry later.', { retryAfterMs: 60_000 });
    return book as unknown as PluginJsonValue;
  });
  return claimed;
}
async function transition(ctx: PluginContext, request: Request, owner: string, phase: Phase, reply?: LinkedWorkResult): Promise<boolean> {
  let committed = false;
  await ctx.state.update('ticket-command-replies', current => {
    committed = false;
    const now = Date.now(), book = active(current, now), old = book[request.source];
    if (old?.owner !== owner) return undefined;
    committed = true;
    book[request.source] = { at: now, phase, scope: request.scope, ...(phase === 'posting' && { owner }),
      ...(reply && (phase === 'retry' || phase === 'posting') && { reply }) };
    return book as unknown as PluginJsonValue;
  });
  return committed;
}
export async function dispatchTrackerReply(ctx: PluginContext, request: Request): Promise<string> {
  const owner = randomUUID();
  const admitted = await claim(ctx, request, owner);
  if (!admitted) return 'duplicate';
  let reply: LinkedWorkResult;
  try {
    if (!admitted.reply && request.checkBeforeWrite && !await request.validate()) {
      await transition(ctx, request, owner, 'done');
      return 'mapping_changed';
    }
    reply = admitted.reply ?? await request.run();
  }
  catch (error) { await transition(ctx, request, owner, 'retry'); throw error; }
  // Recheck the provider ticket's current routing after the backend completes.
  // No response may be written to a ticket which changed audience or mapping.
  let valid: boolean;
  try { valid = await request.validate(); }
  catch (error) { await transition(ctx, request, owner, 'retry', reply); throw error; }
  if (!valid) { await transition(ctx, request, owner, 'done'); return 'mapping_changed'; }
  // An expired dispatch owner cannot publish an acknowledgment after another
  // handler took over. Only fixed-copy command outcomes are stored; never prose.
  if (!await transition(ctx, request, owner, 'posting', reply)) return 'duplicate';
  try { await request.send(reply.text); }
  catch (error) {
    if (request.rateLimited(error)) { await transition(ctx, request, owner, 'retry', reply); throw error; }
    await transition(ctx, request, owner, 'unknown'); throw uncertain();
  }
  await transition(ctx, request, owner, 'done');
  return reply.outcome;
}
