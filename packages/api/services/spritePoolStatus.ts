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
