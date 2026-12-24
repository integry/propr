import { PluginDeliveryError, parsePluginRetryAfter, DISCORD_THREAD_FLOOR, recentDiscordReplies, discordWorkLink, type PluginContext, type PluginJsonValue, type StoredDiscordCommand } from '@propr/shared';

import { aboveDiscordFloor } from './threads.js';

const object = (v: PluginJsonValue | undefined): v is Record<string,PluginJsonValue> => !!v && typeof v === 'object' && !Array.isArray(v);
const permanent = (s: string) => new PluginDeliveryError(s, { permanent: true });
const EXECUTING = 'executing:' + ' '.repeat(512);
type Reservation = { state: 'execute' | 'sent' } | {state:'ready'; message:string};

function matches(old:PluginJsonValue|undefined,job:StoredDiscordCommand) {
  if (!object(old) || old.repository !== job.repository) return false;
  const link=discordWorkLink.safeParse(old);
  if(job.link === null) return job.request.action==='start' && (old.starting===job.request.id || link.success);
  return link.success && job.link.kind===link.data.kind && job.link.number===link.data.number;
}

/** Reserve capacity before effect. A stopped executing attempt has an unknown outcome and cannot be replayed. */
export async function reserveDiscordReply(ctx:PluginContext,job:StoredDiscordCommand,key:string):Promise<Reservation> {
  const {id,action}=job.request;
  let result:Reservation | undefined;
  let uncertain=false;
  await ctx.state.updatePair([DISCORD_THREAD_FLOOR,key],([floor,old])=>{
    result=undefined; uncertain=false;
    const fresh=old===undefined && action==='start' && job.link===null;
    if(fresh && !aboveDiscordFloor(floor,job.request.channel)) return undefined;
    if(!fresh && !matches(old,job)) return undefined;
    const record = fresh ? {starting:id,repository:job.repository} : old as Record<string,PluginJsonValue>;
    const replies=recentDiscordReplies(record.replies,id);
    const previous=replies[id];
    if(previous==='sent') {result={state:'sent'};return undefined;}
    if(previous?.startsWith('ready:')) {result={state:'ready',message:previous.slice(6)};return undefined;}
    if(previous!==undefined || (!fresh && action==='start')) {uncertain=true;return undefined;}
    if(Object.keys(replies).length>=256) return undefined;
    result={state:'execute'};
    // Allocate the maximum possible response up front, including per-key and aggregate state limits.
    return [undefined,{kind:'set',value:{...record,replies:{...replies,[id]:EXECUTING}}}];
  });
  if(!result) throw permanent(uncertain?'The previous command or reply outcome is uncertain; check the thread before requesting again':'Thread mapping or reply capacity changed; no new work started');
  return result;
}

export async function recordDiscordReply(ctx:PluginContext,job:StoredDiscordCommand,key:string,message:string) {
  if(Buffer.byteLength(message)>512) throw permanent('The command result exceeds the reserved reply capacity');
  let recorded=false;
  await ctx.state.update(key,old=>{
    if(!matches(old,job)||!object(old)||!object(old.replies)||old.replies[job.request.id]!==EXECUTING) return undefined;
    recorded=true;return {...old,replies:{...old.replies,[job.request.id]:'ready:'+message}};
  });
  if(!recorded) throw permanent('Command outcome could not be recorded; check the thread and Activity before requesting again');
}

export async function postThreadResult(ctx:PluginContext,job:StoredDiscordCommand,key:string,message:string) {
  const {id,channel}=job.request;
  let reserved=false;
  await ctx.state.update(key,old=>{
    if(!matches(old,job)||!object(old)||!object(old.replies)||old.replies[id]!=='ready:'+message) return undefined;
    reserved=true;return {...old,replies:{...old.replies,[id]:'posting:'+message}};
  });
  if(!reserved) throw permanent('The reply outcome is uncertain; check the thread before requesting again');
  const finish=async(sent:boolean)=>ctx.state.update(key,old=>{
    if(!object(old)||!object(old.replies)||old.replies[id]!=='posting:'+message)return undefined;
    return {...old,replies:{...old.replies,[id]:sent?'sent':'ready:'+message}};
  });
  const result=await ctx.http('discord-bot')(`https://discord.com/api/v10/channels/${channel}/messages`,{
    method:'POST',json:{content:message,allowed_mentions:{parse:[]},nonce:id,enforce_nonce:true},
  });
  if(result.ok){await finish(true);return;}
  if(result.status===429){
    await finish(false);
    throw new PluginDeliveryError('Discord rate limited the thread reply',{retryAfterMs:parsePluginRetryAfter(result.headers['retry-after'])});
  }
  throw permanent('Discord did not confirm the command result. Check the thread before asking again');
}
