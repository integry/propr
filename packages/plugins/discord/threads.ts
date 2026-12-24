import { DISCORD_THREAD_FLOOR, discordWorkLink, validDiscordId, recentDiscordReplies, type PluginContext, type PluginJsonValue } from '@propr/shared';
const THREAD_LIMIT = 200;
const isObject = (value: PluginJsonValue|undefined):value is Record<string,PluginJsonValue>=>!!value&&typeof value==='object'&&!Array.isArray(value);
const idAt = (ms:number)=>((BigInt(ms)-1420070400000n)<<22n).toString();
async function allowed(ctx:PluginContext, thread:string) {
  const floor=await ctx.state.get(DISCORD_THREAD_FLOOR);
  return floor===undefined || validDiscordId(floor)&&BigInt(thread)>BigInt(floor);
}
/** Eviction must not retire an in-flight reply. Mark the candidate atomically before deleting it. */
async function retire(ctx:PluginContext,key:string,id:string,thread:string) {
  if(!await allowed(ctx,thread))return false;
  const nowId=idAt(Date.now());
  let saved:Record<string,PluginJsonValue>|undefined;
  await ctx.state.update(key,old=>{
    if(!isObject(old))return undefined;
    if(old.retired===id){saved=old;return undefined;}
    if(!discordWorkLink.safeParse(old).success)return undefined;
    if(Object.values(recentDiscordReplies(old.replies,nowId)).some(value=>value!=='sent'))return undefined;
    saved=old;
    return {retired:id}; // this cannot accept a command reservation
  });
  if(!saved)return false;
  let admitted=false;
  await ctx.state.update(DISCORD_THREAD_FLOOR,prior=>{
    if(prior!==undefined&&(!validDiscordId(prior)||BigInt(prior)>=BigInt(thread)))return undefined;
    admitted=true;
    return validDiscordId(prior)&&BigInt(prior)>=BigInt(id)?undefined:id;
  });
  if(!admitted) {
    // Another retirement moved the floor past the candidate. Keep the prior valid mapping.
    await ctx.state.update(key,old=>isObject(old)&&old.retired===id?saved:undefined);
    return false;
  }
  await ctx.state.delete(key);
  return true;
}
/** Persist a monotonic floor before losing an old mapping; an old thread can never become a start target again. */
export async function makeRoomForThread(ctx:PluginContext,key:string,thread:string) {
  if(await ctx.state.get(key)!==undefined)return true;
  if(!await allowed(ctx,thread))return false;
  const keys=await ctx.state.keys('discord-thread:');
  if(keys.length<THREAD_LIMIT)return true;
  const ids=keys.map(key=>({key,id:key.substring(key.lastIndexOf(':')+1)})).filter(item=>validDiscordId(item.id)&&BigInt(item.id)<BigInt(thread))
    .sort((a,b)=>a.id.length-b.id.length||a.id.localeCompare(b.id));
  for(const entry of ids) {
    if(await retire(ctx,entry.key,entry.id,thread))return true;
  }
  return false;
}
