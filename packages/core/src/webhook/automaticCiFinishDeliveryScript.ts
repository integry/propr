/** Inserted after the queue scope and collection helpers in the spool Lua script. */
export const AUTOMATIC_CI_FINISH_DELIVERY_SCRIPT = `
-- At the lease-checked handoff, the queue owns separately bounded originals.
-- This does not consume append slots or re-open admission. An equal or newer
-- collector revision (including a withdrawal) wins over the primary payload.
local function addPrimaryOriginals(start, excluded, retain)
    for i = start, #ARGV, 3 do
        local id = ARGV[i]
        local revision = tonumber(ARGV[i + 1])
        local cutoff = excluded[id]
        if not cutoff or (cutoff ~= 'all' and revision > tonumber(cutoff)) then
            local field = 'r:' .. id
            local stored = tonumber(redis.call('HGET', key, field))
            if not stored or revision > stored then
                redis.call('HSET', key, field, ARGV[i + 1], 'p:' .. id, ARGV[i + 2])
                redis.call('HSET', key, 'expires', retain)
                redis.call('PEXPIREAT', key, retain)
                redis.call('SET', KEYS[3 + (i - start) / 3], primary, 'PXAT', retain, 'NX')
            end
        end
    end
end

if op == 'finish-delivery' then
    local isPrimary = ARGV[2] == primary and ARGV[4] == fallback
    local isFallback = ARGV[2] == fallback and ARGV[4] == primary
    if not isPrimary and not isFallback then return {'wrong-owner'} end
    if redis.call('GET', KEYS[2]) ~= ARGV[3] then return {'lease-lost'} end
    if sealed then
        if executor == ARGV[2] and ARGV[5] == 'withdraw' and (not terminal or cooldownClosed) then settleExecutor() end
        return {'duplicate'}
    end
    if not isPrimary then return {'duplicate'} end
    local retire = ARGV[5] ~= 'handoff'
    local excluded = {}
    local originalStart = 9 + 2 * tonumber(ARGV[7])
    for i = 9, originalStart - 1, 2 do excluded[ARGV[i]] = ARGV[i + 1] end
    if not retire and originalStart <= #ARGV then
        local publishedHead = redis.call('HGET', key, 'publishedHead')
        if publishedHead and publishedHead ~= ARGV[8] then return {'wrong-owner'} end
        if publishedHead then
            local retain = math.max(tonumber(redis.call('HGET', key, 'expires')),
                tonumber(redis.call('HGET', key, 'maxWake')) + tonumber(ARGV[6]))
            addPrimaryOriginals(originalStart, excluded, retain)
        elseif tonumber(redis.call('HGET', key, 'count')) == 0 then
            -- A provisional open hash is not a registration. Retire it
            -- without making the fallback an executor or recording receipts.
            retire = true
        end
        -- A pre-proof deployment may have accepted overlays using the old
        -- writer. Preserve that existing handoff, but never seed originals.
    end
    closeCollection(retire and primary or fallback, retire, excluded)
    return {retire and 'terminal' or 'sealed'}
end
`;
