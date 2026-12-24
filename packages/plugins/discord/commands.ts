import {
  PluginDeliveryError, discordCommandRepository, discordDeliveryId, discordThreadKey, discordWorkLink, storedDiscordCommand, validDiscordId,
  type PluginContext, type PluginEventInput, type PluginWebhookInput, type StoredDiscordCommand,
} from '@propr/shared';
import { deliverChatNotification } from '../_shared/chatDelivery.js';
import { neutralizeGitHubMentions } from '../_shared/githubMentions.js';
import { classifyLinkedCommand, runLinkedWorkCommand } from '../_shared/linkedWorkCommands.js';
import { makeRoomForThread } from './threads.js';
import { postThreadResult } from './replies.js';
import { DISCORD } from './format.js';

const keyFor = (job: StoredDiscordCommand) => discordThreadKey(job.request.app, job.request.guild, job.request.parent, job.request.channel);

const permanent = (message: string) => new PluginDeliveryError(message, { permanent: true });
function validLink(value: unknown) {
  const parsed = discordWorkLink.safeParse(value);
  return parsed.success ? parsed.data : null;
}
/** Capture only the channel and message ID of a successful outgoing Discord webhook when its URL has wait=true. */
export async function notifyDiscord(input: PluginEventInput, ctx: PluginContext) {
  const { event } = input;
  return deliverChatNotification(DISCORD, input, ctx, async response => {
    const { discordAppId: app, discordGuildId: guild } = ctx.settings;
    if (ctx.settings.discordCommands !== true || !validDiscordId(app) || !validDiscordId(guild) || !event.prNumber || event.type !== 'opened' || event.domain !== 'pull_request') return;
    if (response.status !== 200) return; // Normal outgoing-only Webhooks respond with 204.
    let msg: { channel_id?: unknown; id?: unknown ;}; try { msg = JSON.parse(await response.text()); } catch { return; }
    if (!msg || !validDiscordId(msg.channel_id) || !validDiscordId(msg.id)) return;
    const map = ctx.settings.discordRepositoryChannels;
    const matches = map && typeof map === 'object' && !Array.isArray(map) ? Object.entries(map).filter(([, v]) => v === msg.channel_id) : [];
    if (matches.length !== 1 || matches[0][0].toLowerCase() !== event.repository.toLowerCase()) return;
    const key = discordThreadKey(app, guild, msg.channel_id, msg.id);
    // Discord assigns a thread created from a message that message's ID. Never parse work IDs out of user text.
    try {
      if (!await makeRoomForThread(ctx, key, msg.id)) { ctx.log.warn('Notification delivered without a thread binding: thread capacity reached'); return; }
      await ctx.state.update(key, old => old === undefined ? { repository: event.repository.toLowerCase(), kind: 'pull_request', number: event.prNumber! } : undefined);
    } catch { ctx.log.warn('Notification delivered without a thread binding; check Discord state capacity and permissions'); }
  });
}

async function startWork(ctx: PluginContext, job: StoredDiscordCommand): Promise<string> {
  const { repository, request: r } = job;
  const key = keyFor(job);
  if (classifyLinkedCommand(r.text) !== 'followup') throw permanent('Use plain instructions to start work');
  const label = ctx.settings.discordTriggerLabel ?? 'propr';
  if (typeof label !== 'string' || !label.trim() || label.length > 50) throw permanent('Configure a valid issue intake label');
  if (!await makeRoomForThread(ctx, key, r.channel)) throw permanent('Use a new Discord thread: this one is retired or capacity has been reached');
  // A concurrent second start cannot bind this thread. A stopped/uncertain issue creation is never blindly repeated.
  let reserved = false;
  const existing = await ctx.state.update(key, old => {
    if (old !== undefined) return undefined;
    reserved = true; return { starting: r.id };
  });
  if (!reserved) {
    const linked = validLink(existing);
    if (linked?.repository === repository) return `This thread is linked to ${repository}#${linked.number}. Use /propr followup.`;
    throw permanent('This thread has a pending start; verify the original issue before starting again');
  }
  const safeText = neutralizeGitHubMentions(r.text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const created = await ctx.propr.createIssue(repository, { title: neutralizeGitHubMentions(r.text.split('\n')[0]).slice(0, 200), body: safeText.split('\n').map(line => '> ' + line).join('\n'), labels: [label] });
  if (created.repository.toLowerCase() !== repository || !Number.isSafeInteger(created.number) || created.number <= 0) throw permanent('The issue creation outcome could not be verified');
  const bound = await ctx.state.update(key, old => old && typeof old === 'object' && !Array.isArray(old) && old.starting === r.id ?
    { kind: 'issue', repository, number: created.number } : undefined);
  if (validLink(bound)?.number !== created.number) throw permanent('The issue was created but the thread binding changed');
  return `Created https://github.com/${repository}/issues/${created.number}. Follow up here with /propr followup.`;
}
/** Only the trusted command runner constructs a token-free webhook envelope after durable admission. */
export async function handleDiscordCommand(input: PluginWebhookInput, ctx: PluginContext): Promise<{ outcome: string ;}> {
  if (input.kind !== 'webhook' || input.webhook !== 'interactions') return { outcome: 'ignored' };
  let job: StoredDiscordCommand; try { job = storedDiscordCommand.parse(JSON.parse(input.body)); } catch { return { outcome: 'ignored' }; }
  const { request: r, repository, link } = job;
  if (input.deliveryId !== discordDeliveryId(r.id) || discordCommandRepository(ctx.settings, r) !== repository ||
    (ctx.repositories && !ctx.repositories.some(x => x.toLowerCase() === repository))) return { outcome: 'refused' };
  let message: string;
  if (r.action === 'start' && link === null) message = await startWork(ctx, job);
  else {
    const current = validLink(await ctx.state.get(keyFor(job)));
    if (!link || !current || current.repository !== repository || link.repository !== repository || current.kind !== link.kind || current.number !== link.number) return { outcome: 'unlinked' };
    if (r.action === 'start') return { outcome: 'refused' };
    const result = await runLinkedWorkCommand(ctx, current, r.action === 'status' ? 'status' : r.text,
      `discord:${r.app}:${r.guild}:${r.id}`, { allowStatus: r.action === 'status', allowFollowup: r.action === 'followup' });
    message = result.text;
  }
  await postThreadResult(ctx, job, keyFor(job), message);
  return { outcome: 'handled' };
}
