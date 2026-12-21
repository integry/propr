import type { RedisClientType } from 'redis';
import { spritePoolKey, spritePoolStatus, spriteTaskPoolSizeKey } from '@propr/shared';

// Report a crashed worker's machines as awaiting cleanup as soon as its lease expires,
// even if the next provider sweep is several minutes away.
const snapshot = `
local inventory = redis.call('HGETALL', KEYS[1])
local tokenCap = tonumber(redis.call('HGET', KEYS[1], 'tokenCap'))
local taskCap = tonumber(redis.call('GET', KEYS[2])) or tonumber(redis.call('HGET', KEYS[1], 'cap'))
if taskCap and tokenCap then
    -- Status counts both task and login Sprites, so include both in its cap.
    table.insert(inventory, 'cap')
    table.insert(inventory, tostring(math.min(taskCap + 1, tokenCap)))
end
local runners = redis.call('HGETALL', KEYS[1] .. ':runners')
for _, value in ipairs(runners) do table.insert(inventory, value) end
for i = 1, #inventory, 2 do
    if string.sub(inventory[i], 1, 6) == 'propr-' and
        redis.call('EXISTS', KEYS[1] .. ':lease:' .. inventory[i]) == 0 then
        inventory[i+1] = 'orphan'
    end
end
return inventory`;

export async function readSpritePoolStatus(redis: Pick<RedisClientType, 'eval'>) {
    const key = spritePoolKey(process.env.PROPR_INSTANCE_ID);
    const fields = await redis.eval(snapshot, { keys: [key, spriteTaskPoolSizeKey(key)] }) as string[];
    const inventory: Record<string, string> = {};
    for (let i = 0; i < fields.length; i += 2) inventory[fields[i]] = fields[i + 1];
    return spritePoolStatus(inventory);
}

// A missing runners hash alone does not distinguish an empty pool from lost
// Redis state. Recovery with a different token may only rely on an intact
// snapshot for this deployment, including names with outstanding create RPCs.
const trackedSprites = `
local meta, runners, marker = unpack(KEYS)
if redis.call('EXISTS', meta, runners, marker) == 0 then return {'uninitialized'} end
if redis.call('GET', marker) ~= ARGV[1]
    or not redis.call('HGET', meta, 'generation')
    or redis.call('HEXISTS', meta, 'recoverAfter') == 1
    or redis.call('HEXISTS', meta, 'firstInstall') == 1
    or tonumber(redis.call('HGET', meta, 'size')) ~= redis.call('HLEN', runners)
then return false end
local names = redis.call('HKEYS', runners)
for _, field in ipairs(redis.call('HKEYS', meta)) do
    if string.sub(field, 1, 7) == 'create:' then
        table.insert(names, string.sub(field, 8))
    elseif string.sub(field, 1, 6) == 'propr-' then
        table.insert(names, field)
    end
end
return names`;

export async function readTrackedSprites(redis: Pick<RedisClientType, 'eval'>, key: string, prefix: string): Promise<string[] | null> {
    const names = await redis.eval(trackedSprites, { keys: [key, key + ':runners', key + ':deployment'], arguments: [prefix.slice(6, -1)] });
    if (Array.isArray(names) && names.length === 1 && names[0] === 'uninitialized') return null;
    if (!Array.isArray(names) || names.some(name => typeof name !== 'string' || !name.startsWith(prefix))) throw new Error('Tracked Sprite inventory unavailable');
    return names as string[];
}
