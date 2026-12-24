import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { DISCORD_THREAD_FLOOR, discordDeliveryId, discordThreadKey, type PluginWebhookInput } from '@propr/shared';
import { pluginHandlerFixture } from './helpers/pluginHandlerFixture.js';
import { PluginWebhookReceiver } from '../src/plugins/pluginWebhookReceiver.js';
import { PluginWebhookRunner } from '../src/plugins/pluginWebhookRunner.js';
import { pluginWebhookEndpoints } from '../src/plugins/pluginWebhooks.js';
import { PluginCommandRunner } from '../src/plugins/pluginCommandDeliveries.js';

import { pluginStateStore } from '../src/plugins/pluginStateStore.js';
import { createTestPluginContext } from '../../plugins/testing/index.js';
import { handleDiscordCommand } from '../../plugins/discord/commands.js';
import { makeRoomForThread } from '../../plugins/discord/threads.js';

const app = '123456789012345678', guild = '223456789012345678', parent = '323456789012345678', thread = '423456789012345678', actor = '523456789012345678';
const repo = 'owner/allowed', now = 1762992000000;
const settings = { discordCommands: true, discordAppId: app, discordGuildId: guild, discordRepositoryChannels: { [repo]: parent }, discordStartUsers: { [repo]: actor }, discordStatusUsers: { [repo]: actor }, discordFollowupUsers: { [repo]: actor } };
function incoming(action = 'status', offset = 0) {
  return {
    version: 1, type: 2, app_permissions: String((1n<<10n)|(1n<<38n)), application_id: app, guild_id: guild, authorizing_integration_owners: { 0: guild }, context: 0, channel_id: thread, channel: { type: 11, id: thread, parent_id: parent },
    id: (((BigInt(now) - 1420070400000n) << 22n) + BigInt(offset)).toString(), token: 'fixture-transient-token', member: { user: { id: actor, username: 'private profile' } },
    data: { name: 'propr', type: 1, options: [{ type: 1, name: action, ...(action === 'status' ? {} : { options: [{ type: 3, name: 'instructions', value: 'Please add pagination.' }] }) }] }
  };
}
async function fixture(t: TestContext) {
  const keys = generateKeyPairSync('ed25519');
  const pub = keys.publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('hex');
  const f = await pluginHandlerFixture(t, { official: true, pluginId: 'discord', settings, connections: { 'discord-public-key': pub, 'discord-bot': 'Bot a-disposable-token', 'default-webhook': 'https://discord.com/api/webhooks/123456789012345678/empty-test-only' } });
  const runner = new PluginWebhookRunner({ ...f.options, now: () => now }); t.after(() => runner.stop());
  const receiver = new PluginWebhookReceiver({ ...f.options, runner, now: () => now });
  const hooks = await pluginWebhookEndpoints(f.database, 'discord', { manifest: f.manifest, origin: null });
  const key = hooks.webhooks[0].path.split('/')[3];
  async function send(envelope: object, opts: { tamper?: boolean; age?: number ;} = {}) {
    const timestamp = String(now / 1000 - (opts.age ?? 0)); const body = JSON.stringify(envelope);
    const signature = sign(null, Buffer.from(timestamp + body), keys.privateKey).toString('hex');
    return receiver.receive({ name: 'interactions', key, headers: { 'content-type': 'application/json', 'x-signature-timestamp': timestamp, 'x-signature-ed25519': signature }, body: Buffer.from(body + (opts.tamper ? ' ' : '')) });
  }
  async function bind() {
    const value = JSON.stringify({ kind: 'pull_request', repository: repo, number: 12 });
    await f.database('plugin_state').insert({ plugin_id: 'discord', state_key: discordThreadKey(app, guild, parent, thread), value, bytes: value.length, updated_at: now });
  }
  return { ...f, send, bind, rows: () => f.database('plugin_deliveries').where({ plugin_id: 'discord' }) };
}
test('real signed Discord ingress commits one token-free command before ACK and a separate runner can recover it', async t => {
  const f = await fixture(t); await f.bind(); const payload = incoming();
  assert.deepEqual(JSON.parse((await f.send({ type: 1, application_id: app })).body), { type: 1 });
  assert.equal((await f.send(payload, { tamper: true })).status, 401); assert.equal((await f.send(payload, { age: 310 })).status, 401);
  assert.equal((await f.rows()).length, 0);
  const ack=await f.send(payload);assert.match(ack.body,/Received/);assert.ok(ack.afterFlush);
  const standby=new PluginCommandRunner({...f.options,now:()=>now}); assert.equal(await standby.pass(),0,'a committed but unflushed ACK cannot execute');
  await ack.afterFlush(); assert.match((await f.send(payload)).body, /already received/);
  const [record] = await f.rows(); assert.equal(record.delivery_id, discordDeliveryId(payload.id)); assert.equal(record.status, 'pending');
  assert.doesNotMatch(record.command_input, /fixture-transient-token|private profile/);
  const replies: string[] = [];
  const worker = new PluginCommandRunner({
...f.options, now: () => now, lookup: async () => [{ address: '93.184.216.34', family: 4 }], transport: async req => {
      assert.equal(req.url.href, 'https://discord.com/api/v10/channels/' + thread + '/messages');
      assert.equal(req.headers.authorization, 'Bot a-disposable-token'); replies.push(String(req.body));
      return { status: 200, headers: {}, body: Buffer.from('{}') };
    }
  });
  assert.equal(await worker.pass(), 1); const [done] = await f.rows(); assert.equal(done.status, 'succeeded'); assert.equal(done.command_input, null);
  assert.equal(f.calls[0].operation, 'getLinkedWork'); assert.equal(replies.length, 1); assert.match(replies[0], /in progress/);
});
test('guild, application, actor, thread, grant and deadline checks reject without durable work', async t => {
  const f = await fixture(t); const good = incoming('start');
  for (const payload of [{ ...good, app_permissions: 'invalid' }, { ...good, app_permissions: '1024' }, { ...good, guild_id: parent }, { ...good, application_id: thread }, { ...good, context: 1 }, { ...good, member: { user: { id: actor, bot: true } } }, { ...good, member: { user: { id: app } } }, { ...good, channel: { ...good.channel, type: 0 } }, { ...good, channel: { ...good.channel, parent_id: actor } }, incoming('status'), { ...good, authorizing_integration_owners: { '1': actor } }]) assert.match((await f.send(payload)).body, /not authorized/);
  const expired = { ...good, id: ((BigInt(now - 3001) - 1420070400000n) << 22n).toString() }; assert.equal((await f.send(expired)).status, 503); assert.equal((await f.rows()).length, 0);
  const ack=await f.send(good);assert.match(ack.body,/Received/);await ack.afterFlush!(); await f.store.updateSettings('1', 'discord', { ...settings, discordStartUsers: {} });
  let calls = 0; const worker = new PluginCommandRunner({ ...f.options, now: () => now, run: async () => { calls++; throw Error('must not dispatch'); } });
  await worker.pass(); assert.equal(calls, 0); assert.equal((await f.rows())[0].status, 'failed');
});

test('unflushed or late Discord ACKs never authorize work; a sweeper discards their staged payload',async t=>{
  const f=await fixture(t); await f.bind();
  const ack=await f.send(incoming());assert.ok(ack.afterFlush);
  let dispatched=0;const worker=new PluginCommandRunner({...f.options,now:()=>now+5_000,run:async()=>{dispatched++;throw Error('should not dispatch');}});
  await worker.pass();const [record]=await f.rows();assert.equal(record.status,'failed');assert.match(record.error,/acknowledgement/);assert.equal(record.command_input,null);
  await ack.afterFlush();await worker.pass();assert.equal(dispatched,0);
});

test('real signed start and follow-up bind one issue, invoke typed operations under the installed authority, suppress replays and keep routing stable',async t=>{
  const f=await fixture(t);const replies:string[]=[];
  const worker=new PluginCommandRunner({...f.options,now:()=>now,lookup:async()=>[{address:'93.184.216.34',family:4}],transport:async req=>{
    assert.equal(req.url.href,'https://discord.com/api/v10/channels/'+thread+'/messages');
    assert.equal(req.headers.authorization,'Bot a-disposable-token');replies.push(String(req.body));
    return {status:200,headers:{},body:Buffer.from('{}')};
  }});
  for(const [offset,action] of ['start','followup','status'].entries()){
    const request=incoming(action,offset+100);const ack=await f.send(request);assert.ok(ack.afterFlush,'authorized '+action);
    await ack.afterFlush();assert.equal(await worker.pass(),1);
    const record=await f.rows().where({delivery_id:discordDeliveryId(request.id)}).first();assert.equal(record.status,'succeeded',JSON.stringify(record));assert.equal(record.command_input,null);
    const replay=await f.send(request);assert.ok(!replay.afterFlush);assert.equal(await worker.pass(),0);
  }
  assert.deepEqual(f.calls.map(c=>c.operation),['createIssue','followUpLinkedWork','getLinkedWork']);
  assert.deepEqual(f.calls[0].args,[repo,{title:'Please add pagination.',body:'> Please add pagination.\n\n<!-- propr-plugin:discord -->',labels:['propr']}]);
  assert.ok(replies[0].includes("issues/11"));assert.match(replies[1],/Instructions recorded/);assert.match(replies[2],/in progress/);
});
test('full reply capacity refuses fresh mutations at ingress and worker admission',async t=>{
  const f=await fixture(t); await f.bind(); const one=incoming('followup',1000), two=incoming('followup',1001);
  const receipts=Object.fromEntries(Array.from({length:256},(_,i)=>[String(BigInt(one.id)-BigInt(i+1)),'sent']));
  const key=discordThreadKey(app,guild,parent,thread);
  const full=JSON.stringify({kind:'pull_request',repository:repo,number:12,replies:receipts});
  const first=await f.send(one); assert.ok(first.afterFlush);await first.afterFlush(); // already queued before capacity changed
  await f.database('plugin_state').where({plugin_id:'discord',state_key:key}).update({value:full,bytes:full.length});
  const second=await f.send(two);assert.match(second.body,/capacity is full/);assert.ok(!second.afterFlush);
  const worker=new PluginCommandRunner({...f.options,now:()=>now,lookup:async()=>[{address:'93.184.216.34',family:4}],transport:async()=>{throw Error('must not send')}});
  assert.equal(await worker.pass(),1);assert.equal(f.calls.length,0);assert.equal((await f.rows())[0].status,'failed');
});
test('disable and re-enable scrubs pending Discord input without scrubbing unrelated command data',async t=>{
  const f=await fixture(t);await f.bind();const ack=await f.send(incoming('followup'));assert.ok(ack.afterFlush);await ack.afterFlush();
  const old=await f.rows().first();assert.match(old.command_input,/Please add pagination/);
  const unrelated={...old,delivery_id:'unrelated-command',event_type:'command.example',handler:'example',command_input:'ordinary command'};delete unrelated.id;
  await f.database('plugin_deliveries').insert(unrelated);
  await f.store.setEnabled('1','discord',false);await f.store.setEnabled('1','discord',true);
  const done=await f.rows().where({delivery_id:old.delivery_id}).first(); assert.equal(done.status,'failed'); assert.equal(done.command_input,null);
  assert.equal((await f.rows().where({delivery_id:'unrelated-command'}).first()).command_input,'ordinary command');
});

test('two signed starts queued before binding cannot create a fresh issue after a concurrent retirement',async t=>{
  const f=await fixture(t);const first=incoming('start',100),second=incoming('start',101);
  for(const payload of [first,second]){const ack=await f.send(payload);assert.ok(ack.afterFlush);await ack.afterFlush();}
  const worker=new PluginCommandRunner({...f.options,now:()=>now,batchSize:1,lookup:async()=>[{address:'93.184.216.34',family:4}],transport:async()=>({status:200,headers:{},body:Buffer.from('{}')})});
  assert.equal(await worker.pass(),1);assert.equal(f.calls.filter(c=>c.operation==='createIssue').length,1);
  const stores=[pluginStateStore(f.database,'discord'),pluginStateStore(f.database,'discord')];
  const key=discordThreadKey(app,guild,parent,thread);
  for(let i=1;i<200;i++)await stores[1].set(discordThreadKey(app,guild,parent,String(BigInt(thread)+BigInt(i))),{repository:repo,kind:'issue',number:i});
  const kit=createTestPluginContext({settings,pluginId:'discord',repositories:[repo]});
  const other={...kit.ctx,state:stores[1]}; const next=String(BigInt(thread)+201n),newKey=discordThreadKey(app,guild,parent,next);
  let interleaved=false;
  const stale={...stores[0],get:async <T extends import('@propr/shared').PluginJsonValue=import('@propr/shared').PluginJsonValue>(readKey:string)=>{
    const value=await stores[0].get<T>(readKey);
    if(readKey===key&&!interleaved){
      interleaved=true;assert.ok(value);assert.ok(await makeRoomForThread(other,newKey,next));
      assert.equal(await stores[1].get(DISCORD_THREAD_FLOOR),thread);assert.equal(await stores[1].get(key),undefined);
    }
    return value;
  }};
  const delayedWorker=new PluginCommandRunner({...f.options,now:()=>now,run:async(_target,_handler,input)=>{
    try {await handleDiscordCommand(input as PluginWebhookInput,{...kit.ctx,state:stale});return {outcome:'succeeded',durationMs:0,timedOut:false,error:null,logs:[]};}
    catch(error){return {outcome:'failed',durationMs:0,timedOut:false,permanent:true,error:String(error),logs:[]};}
  }});
  assert.equal(await delayedWorker.pass(),1);assert.ok(interleaved);
  assert.equal(kit.calls.filter(c=>c.operation==='createIssue').length,0);
  assert.equal(await stores[0].get(key),undefined,'no pinned fresh reservation on the retired thread');
  assert.equal((await f.rows().where({delivery_id:discordDeliveryId(second.id)}).first()).status,'failed');
});
