import test from 'node:test';
import assert from 'node:assert/strict';
import { DISCORD_THREAD_FLOOR, parsePluginManifest, discordDeliveryId, discordThreadKey, type StoredDiscordCommand } from '@propr/shared';
import { getOfficialPlugin } from '../src/index.js';
import { createTestPluginContext } from '../testing/index.js';
import { makeRoomForThread } from '../discord/threads.js';
import { notifyDiscord, handleDiscordCommand } from '../discord/commands.js';
import { CHAT_FIXTURE_EVENTS, eventInput } from './fixtures/chatEvents.js';

const app = '123456789012345678', guild = '223456789012345678', parent = '323456789012345678', channel = '423456789012345678', actor = '523456789012345678', id = '623456789012345678', repository = 'acme/api';
const secretURL = 'https://discord.com/api/webhooks/1111/fixture-only?wait=true', url = 'https://discord.com/api/v10/channels/' + channel + '/messages';
const route = discordThreadKey(app, guild, parent, channel);
const settings = { discordCommands: true, discordAppId: app, discordGuildId: guild, events: ['pull_request.opened'], discordRepositoryChannels: { [repository]: parent }, discordStartUsers: { [repository]: actor }, discordFollowupUsers: { [repository]: actor }, discordStatusUsers: { [repository]: actor } };
const link = { kind: 'pull_request', repository, number: 12 } as const;
function kit() {
  const { manifest } = getOfficialPlugin('discord', { includeDevelopment: false })!;
  const k = createTestPluginContext({
settings, pluginId: 'discord', repositories: [repository], grantedPermissions: manifest.permissions, outboundHosts: manifest.outboundHosts, connectionDefinitions: manifest.connections,
    secrets: { 'default-webhook': secretURL }, propr: { getLinkedWork: () => ({ state: 'active' }), followUpLinkedWork: () => ({ state: 'queued' }), createIssue: () => ({ repository, number: 31, url: 'https://github.com/acme/api/issues/31' }) }
  });
  k.respond(secretURL, { status: 200, json: { id: channel, channel_id: parent } }); k.respond(url, { status: 200, json: { id } });
  return k;
}
const call = (action: StoredDiscordCommand['request']['action'], bound: StoredDiscordCommand['link'] = link, who = actor, requestId=id, text = action === 'status' ? '' : 'Please improve pagination.') => {
  const job: StoredDiscordCommand = { request: { id:requestId, app, guild, channel, parent, actor: who, action, text }, repository, link: bound, installedAt: 1, updatedAt: 2 };
  return { kind: 'webhook' as const, webhook: 'interactions', deliveryId: discordDeliveryId(requestId), attempt: 1, headers: {}, receivedAt: 1, body: JSON.stringify(job) };
};
test('thread from our actual PR notification needs no task ID and grants do not leak to other users', async () => {
  const k = kit(); const notify = eventInput(CHAT_FIXTURE_EVENTS['pull_request.opened']);
  await notifyDiscord(notify, k.ctx); assert.deepEqual(k.state.get(route), link);
  assert.equal((await handleDiscordCommand(call('status'), k.ctx)).outcome, 'handled');
  assert.equal((await handleDiscordCommand(call('followup',link,actor,String(BigInt(id)+1n)), k.ctx)).outcome, 'handled');
  assert.deepEqual(k.calls.map(c => c.operation), ['getLinkedWork', 'followUpLinkedWork']);
  assert.deepEqual(k.calls[1].args, [repository, 'pull_request', 12, 'Please improve pagination.', 'discord:' + app + ':' + guild + ':' + String(BigInt(id)+1n)]);
  const count = k.requests.length; assert.equal((await handleDiscordCommand(call('followup', link, parent), k.ctx)).outcome, 'refused');
  assert.equal(k.requests.length, count);
  for (const r of k.requests.filter(r => r.url === url)) assert.deepEqual((r.init.json as { allowed_mentions: unknown ;}).allowed_mentions, { parse: [] });
});
test('start reserves once, including retries; an ordinary message never creates work', async () => {
  const k = kit(); const start = call('start', null);
  const completed = await Promise.allSettled([handleDiscordCommand(start, k.ctx), handleDiscordCommand(start, k.ctx)]);
  assert.ok(completed.some(r => r.status === 'fulfilled'));
  await handleDiscordCommand(start, k.ctx); assert.equal(k.calls.filter(c => c.operation === 'createIssue').length, 1);
  assert.deepEqual(k.state.get(route), { kind: 'issue', repository, number: 31, replies: { [id]: 'sent' } });
  assert.equal((await handleDiscordCommand({ ...start, webhook: 'messages' }, k.ctx)).outcome, 'ignored');
});
test('start preserves its short first line and full escaped instructions', async () => {
  const k = kit();
  const text = 'Fix the @team checkout 🙂 <button> & retry\nKeep pagination.';
  assert.equal((await handleDiscordCommand(call('start', null, actor, id, text), k.ctx)).outcome, 'handled');
  const created = k.calls.filter(c => c.operation === 'createIssue');
  assert.equal(created.length, 1);
  assert.deepEqual(created[0].args, [repository, {
    title: 'Fix the @\u2060team checkout 🙂 <button> & retry',
    body: '> Fix the @\u2060team checkout 🙂 &lt;button&gt; &amp; retry\n> Keep pagination.',
    labels: ['propr'],
  }]);
});

test('start caps GitHub issue titles in UTF-16 units without splitting supplementary characters', async () => {
  const reportedPrefix = 'Fix the checkout button ' + 'x'.repeat(175);
  assert.equal(reportedPrefix.length, 199);
  const cases = [
    { line: reportedPrefix + '🙂 on mobile', title: reportedPrefix + '…' },
    { line: 'x'.repeat(198) + '🙂 more', title: 'x'.repeat(198) + '…' },
    { line: 'x'.repeat(197) + '🙂 more', title: 'x'.repeat(197) + '🙂…' },
    { line: 'x'.repeat(198) + '🙂', title: 'x'.repeat(198) + '🙂' },
    { line: 'x'.repeat(200), title: 'x'.repeat(200) },
    { line: 'x'.repeat(201), title: 'x'.repeat(199) + '…' },
    { line: 'x'.repeat(2000), title: 'x'.repeat(199) + '…' },
  ];
  for (const { line, title } of cases) {
    const k = kit();
    assert.equal((await handleDiscordCommand(call('start', null, actor, id, line), k.ctx)).outcome, 'handled');
    const created = k.calls.filter(c => c.operation === 'createIssue');
    assert.equal(created.length, 1);
    const issue = created[0].args[1] as { title: string; body: string; labels: string[] };
    assert.equal(issue.title, title);
    assert.ok(issue.title.length <= 200);
    assert.equal(Buffer.from(issue.title, 'utf8').toString('utf8'), issue.title, 'the title remains lossless UTF-8');
    assert.equal(issue.body, '> ' + line);
    assert.deepEqual(issue.labels, ['propr']);
  }
});

test('start counts the mention-neutralized title against the same cap', async () => {
  const k = kit();
  const text = '@' + 'a'.repeat(199);
  assert.equal((await handleDiscordCommand(call('start', null, actor, id, text), k.ctx)).outcome, 'handled');
  assert.deepEqual(k.calls.filter(c => c.operation === 'createIssue')[0].args, [repository, {
    title: '@\u2060' + 'a'.repeat(197) + '…', body: '> @\u2060' + 'a'.repeat(199), labels: ['propr'],
  }]);
});

test('start still ignores command instructions beyond the existing input cap', async () => {
  const k = kit();
  assert.equal((await handleDiscordCommand(call('start', null, actor, id, 'x'.repeat(2001)), k.ctx)).outcome, 'ignored');
  assert.equal(k.calls.length, 0);
  assert.equal(k.requests.length, 0);
});

test('ordinary outbound notifications still deliver without a binding if Discord returns no message or a different channel', async () => {
  for (const response of [{ status: 204 }, { status: 200, json: { id: channel, channel_id: actor } }]) {
    const k = kit(); k.respond(secretURL, response); await notifyDiscord(eventInput(CHAT_FIXTURE_EVENTS['pull_request.opened']), k.ctx);
    assert.equal(k.requests.length, 1); assert.equal(k.state.size, 0);
    assert.equal((await handleDiscordCommand(call('status'), k.ctx)).outcome, 'unlinked');
  }
});

test('uncertain bot replies are not replayed; a known 429 refusal permits another reply attempt', async () => {
  for (const status of [429, 503]) {
    const k = kit(); k.state.set(route, link); k.respond(url, { status });
    await assert.rejects(handleDiscordCommand(call('status'), k.ctx));
    k.respond(url, { status: 200, json: { id } });
    if (status === 429) await handleDiscordCommand(call('status'), k.ctx); else await assert.rejects(handleDiscordCommand(call('status'), k.ctx), /uncertain/);
    assert.equal(k.requests.length, status === 429 ? 2 : 1);
    assert.equal(k.calls.length,1,'no repeat of work after a definite or uncertain response failure');
  }
});
test('retiring old links leaves a floor preventing those threads from becoming start targets', async () => {
  const k = kit(); const first = BigInt(channel);
  for (let i = 0; i < 200; i++)k.state.set(discordThreadKey(app, guild, parent, String(first + BigInt(i))), link);
  const next = String(first + 201n); assert.ok(await makeRoomForThread(k.ctx, discordThreadKey(app, guild, parent, next), next));
  assert.equal(k.state.get(DISCORD_THREAD_FLOOR), channel); assert.ok(!k.state.has(route));
  assert.equal(await makeRoomForThread(k.ctx, route, channel), false);
});

test('Discord interaction credentials and acknowledgement path cannot be exposed to a generic webhook handler', () => {
  const {manifest}=getOfficialPlugin('discord',{includeDevelopment:false})!;
  const webhook=manifest.contributes.webhooks[0];
  for(const other of [{...manifest,id:'generic-plugin'}, {...manifest,contributes:{...manifest.contributes,webhooks:[{...webhook,handler:'genericHandler'}]}}]) {
    const result=parsePluginManifest(other);assert.equal(result.ok,false);if(!result.ok) assert.match(result.errors.join(' '),/reserved for the official Discord/);
  }
});

test('bounded retirement searches beyond uncertain starts and never evicts for a rejected older thread',async()=>{
  const k=kit(); const first=BigInt(channel);
  for(let i=0;i<200;i++)k.state.set(discordThreadKey(app,guild,parent,String(first+BigInt(i))),i<32?{starting:id}:link);
  const next=String(first+201n);assert.ok(await makeRoomForThread(k.ctx,discordThreadKey(app,guild,parent,next),next));
  const retired=String(first+32n);assert.equal(k.state.get(DISCORD_THREAD_FLOOR),retired);
  const older=String(first-1n),before=structuredClone(k.state);
  assert.equal(await makeRoomForThread(k.ctx,discordThreadKey(app,guild,parent,older),older),false);
  assert.deepEqual(k.state,before);
});
test('a follow-up with a reserved reply is not applied twice on known rate limiting',async()=>{
  const k=kit();k.state.set(route,link);k.respond(url,{status:429});
  await assert.rejects(handleDiscordCommand(call('followup'),k.ctx));k.respond(url,{status:200,json:{id}});
  await handleDiscordCommand(call('followup'),k.ctx);assert.equal(k.calls.filter(c=>c.operation==='followUpLinkedWork').length,1);
  assert.equal(k.requests.length,2);
});

test('concurrent fresh commands contend for the last reply slot before work',async()=>{
  const k=kit();const previous=Object.fromEntries(Array.from({length:255},(_,i)=>[String(BigInt(id)-BigInt(i+1)),'sent']));
  k.state.set(route,{...link,replies:previous});
  const result=await Promise.allSettled([handleDiscordCommand(call('followup'),k.ctx),handleDiscordCommand(call('followup',link,actor,String(BigInt(id)+1n)),k.ctx)]);
  assert.equal(result.filter(r=>r.status==='fulfilled').length,1);assert.equal(k.calls.length,1);assert.equal(k.requests.length,1);
});
test('start reply retries a definite rejection without opening another issue',async()=>{
  const k=kit();k.respond(url,{status:429});const start=call('start',null);
  await assert.rejects(handleDiscordCommand(start,k.ctx));k.respond(url,{status:200,json:{id}});
  await handleDiscordCommand(start,k.ctx);assert.equal(k.calls.filter(c=>c.operation==='createIssue').length,1);
  assert.ok(JSON.stringify(k.requests[1].init.json).includes('issues/31'));
});
test('retirement skips live command reservations and definite retryable replies',async()=>{
  const k=kit();const first=BigInt(channel);
  const recent=((BigInt(Date.now())-1420070400000n)<<22n).toString();
  for(let i=0;i<200;i++)k.state.set(discordThreadKey(app,guild,parent,String(first+BigInt(i))),{...link,...(i<2?{replies:{[recent]:i===0?'executing: ':'ready:Pending reply'}}:{})});
  const next=String(first+201n);assert.ok(await makeRoomForThread(k.ctx,discordThreadKey(app,guild,parent,next),next));
  assert.ok(k.state.has(route));assert.ok(k.state.has(discordThreadKey(app,guild,parent,String(first+1n))));assert.equal(k.state.get(DISCORD_THREAD_FLOOR),String(first+2n));
});
