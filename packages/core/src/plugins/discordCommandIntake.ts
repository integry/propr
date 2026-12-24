import type { Knex } from 'knex';
import { DISCORD_THREAD_FLOOR, PLUGIN_WEBHOOK_LIMITS, validDiscordId, discordCommandRepository, discordReplyCapacity, discordDeliveryId, discordThreadKey, discordWorkLink, parseDiscordCommand, storedDiscordCommand, type PluginWebhookInput, type StoredDiscordCommand } from '@propr/shared';
import { installationRecord, type PluginInstallationRow } from './pluginState.js';
import type { PluginInstallationTarget } from './pluginContext.js';
import type { PluginWebhookReply } from './pluginWebhookReceiver.js';

export const DISCORD_AWAITING_ACK = 'awaitDiscordAck';
/** No interaction token survives the request. Until the ACK is flushed, the worker can only expire this staging record, never execute it. */
function stagedReply(db: Knex, deliveryId: string, deadline: number, now: () => number): PluginWebhookReply {
  return {
    ...ephemeral('Received. Look for the result in this thread; no new work is confirmed yet.'),
    afterFlush: async () => {
      const confirmed = now();
      if (confirmed >= deadline) return;
      await db('plugin_deliveries').where({plugin_id:'discord', delivery_id:deliveryId, status:'pending', handler:DISCORD_AWAITING_ACK})
        .update({handler:'onDiscordCommand',next_attempt_at:confirmed});
    },
  };
}

const response = (status: number, data: unknown): PluginWebhookReply => ({ status, contentType: 'application/json', body: JSON.stringify(data) });
const ephemeral = (content: string) => response(200, { type: 4, data: { content, flags: 64, allowed_mentions: { parse: [] } } });
const refused = () => ephemeral('No work started. This command, thread or account is not authorized here.');
const tooLate = () => response(503, { error: 'Discord interaction was not accepted in time' });
const permission = { status: 'tasks.read', followup: 'tasks.followup', start: 'issues.create' } as const;
const json = (s: unknown): unknown => { try { return typeof s === 'string' ? JSON.parse(s) : null; } catch { return null; } };

export function discordCommandAllowed(target: PluginInstallationTarget, job: StoredDiscordCommand): boolean {
  const { record, manifest } = target;
  const { request, repository } = job;
  const grant = permission[request.action];
  return record.enabled && record.installedAt === job.installedAt && record.updatedAt === job.updatedAt &&
    manifest.permissions.includes(grant) && record.grantedPermissions.includes(grant) &&
    (!record.repositories || record.repositories.some(repo => repo.toLowerCase() === repository)) &&
    discordCommandRepository(record.settings, request) === repository;
}

async function currentLink(trx: Knex.Transaction, r: StoredDiscordCommand['request']) {
  const row = await trx('plugin_state').where({ plugin_id: 'discord', state_key: discordThreadKey(r.app, r.guild, r.parent, r.channel) }).first('value');
  if (!row) return null;
  const value=json(row.value);
  const parsed = discordWorkLink.safeParse(value);
  if(parsed.success && !discordReplyCapacity(value,r.id)) return 'full' as const;
  // An existing reservation/invalid link is occupied and cannot be rebound.
  return parsed.success ? parsed.data : 'occupied' as const;
}

function acceptsLink(link: Awaited<ReturnType<typeof currentLink>>, r: StoredDiscordCommand['request'], repository: string) {
  return link !== 'occupied' && link !== 'full' && (r.action === 'start' ? link === null : link?.repository === repository);
}

async function retiredStart(trx: Knex.Transaction, channel: string) {
  const cursor = await trx('plugin_state').where({ plugin_id: 'discord', state_key: DISCORD_THREAD_FLOOR }).first('value');
  if (!cursor) return false;
  const floor = json(cursor.value);
  return !validDiscordId(floor) || BigInt(channel) <= BigInt(floor);
}

/** Signed body already verified. Discord tokens, message history and member profiles never enter the stored command. */
export async function receiveDiscordCommand(db: Knex, target: PluginInstallationTarget, body: Buffer, clock: { received: number; now: () => number ;}): Promise<PluginWebhookReply> {
  const { received, now } = clock;
  const envelope = json(body.toString('utf8'));
  if (!envelope || typeof envelope !== 'object' || !('application_id' in envelope) || envelope.application_id !== target.record.settings.discordAppId || target.record.settings.discordCommands !== true) return refused();
  if ('type' in envelope && envelope.type === 1) return response(200, { type: 1 });
  const r = parseDiscordCommand(envelope);
  if (!r) return refused();
  // Discord interaction IDs are snowflakes. If intake is delayed, never dispatch work after the acknowledgement deadline.
  const born = Number(BigInt(r.id) >> 22n) + 1420070400000;
  const deadline = Math.min(received, born) + 2600;
  if (born > received + 3000 || now() >= deadline) return tooLate();
  return db.transaction(async trx => {
    const row = await trx<PluginInstallationRow>('plugin_installations').where({ plugin_id: 'discord', installed_at: target.record.installedAt, updated_at: target.record.updatedAt, enabled: true }).first();
    if (!row) return refused();
    const record = installationRecord(row);
    const repository = discordCommandRepository(record.settings, r);
    if (!repository) return refused();
    if (!await trx('plugin_secrets').where({ plugin_id: 'discord', connection_name: 'discord-bot' }).first('plugin_id')) return refused();
    const link = await currentLink(trx, r);
    if(link==='full')return ephemeral('This thread’s reply capacity is full. No work started; try again later.');
    if (link === 'occupied' || !acceptsLink(link, r, repository)) return refused();
    if (r.action === 'start' && await retiredStart(trx, r.channel)) return refused();
    const job = { request: r, repository, link, installedAt: record.installedAt, updatedAt: record.updatedAt };
    if (!discordCommandAllowed({ ...target, record }, job)) return refused();
    const paused = await trx('plugin_dispatch').where({ plugin_id: 'discord' }).whereNotNull('paused_at').first('plugin_id');
    if (paused) return ephemeral('ProPR deliveries are paused; no work started.');
    const deliveryId = discordDeliveryId(r.id);
    const rows = trx('plugin_deliveries');
    const prior = await rows.clone().where({ plugin_id: 'discord', delivery_id: deliveryId }).first('handler');
    if (prior) return prior.handler === DISCORD_AWAITING_ACK ? stagedReply(db, deliveryId, deadline, now) : ephemeral('This command was already received.');
    const count = await rows.clone().where({ plugin_id: 'discord', kind: 'command' }).whereIn('status', ['pending', 'running', 'retrying']).count({ n: 'id' }).first();
    if (Number(count?.n) >= PLUGIN_WEBHOOK_LIMITS.pending) return response(503, { error: 'Command inbox full' });
    if (now() >= deadline) return tooLate();
    const added = await rows.insert({
      plugin_id: 'discord', delivery_id: deliveryId, kind: 'command', repository, event_seq: link?.number ?? 0,
      event_type: 'discord.interaction', handler: DISCORD_AWAITING_ACK, status: 'pending', attempt: 0, created_at: received, next_attempt_at: deadline + 250,
      command_input: JSON.stringify(job), logs: '[]'
    }).onConflict(['plugin_id', 'delivery_id']).ignore().returning('id');
    if (now() >= deadline) { if (added.length) await trx('plugin_deliveries').where({ plugin_id: 'discord', delivery_id: deliveryId }).delete(); return tooLate(); }
    return stagedReply(db, deliveryId, deadline, now);
  });
}

interface Queued { plugin_id: string; delivery_id: string; event_type: string | null; handler: string | null; repository: string; command_input?: string | null; created_at: number | string; }
export function prepareDiscordAttempt(row: Queued, target: PluginInstallationTarget, attempt: number): PluginWebhookInput | null {
  const parsed = storedDiscordCommand.safeParse(json(row.command_input));
  if (!parsed.success || row.plugin_id !== 'discord' || row.event_type !== 'discord.interaction' || row.handler !== 'onDiscordCommand' ||
    !target.manifest.contributes.webhooks.some(w => w.name === 'interactions' && w.handler === row.handler && w.verification.scheme === 'discord-ed25519')) return null;
  const job = parsed.data;
  if (row.repository !== job.repository || discordDeliveryId(job.request.id) !== row.delivery_id || !discordCommandAllowed(target, job)) return null;
  return { kind: 'webhook', webhook: 'interactions', deliveryId: row.delivery_id, attempt, headers: {}, receivedAt: Number(row.created_at), body: JSON.stringify(job) };
}
