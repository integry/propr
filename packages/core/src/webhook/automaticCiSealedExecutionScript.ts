/** Inserted inside the same lease-checked spool Lua transaction. */
export const AUTOMATIC_CI_SEALED_EXECUTION_SCRIPT = `
if op == 'read' or op == 'settle' or op == 'defer' then
    if not sealed then
        if ARGV[2] == primary or ARGV[2] == fallback then return {'not-ready'} end
        return {'wrong-owner'}
    end
    if ARGV[2] ~= executor then return {'wrong-owner'} end
    if terminal and not cooldownClosed then return {'terminal'} end
    if op == 'settle' then
        settleExecutor()
        return {'terminal'}
    end
    -- A refused sealed cooldown is irreversible, even if the worker dies
    -- before recording the terminal task state or acknowledging delivery.
    -- Retain the closed proof for the bounded original verification window.
    if cooldownClosed then return {'closed', redis.call('HGET', key, 'expires')} end
    if op == 'defer' then
        local retryAt = tonumber(ARGV[4])
        local current = tonumber(redis.call('HGET', key, 'resumeAt') or '0')
        if retryAt == current and retryAt > now then return {'duplicate'} end
        local maxWake = tonumber(redis.call('HGET', key, 'maxWake'))
        if retryAt <= now or retryAt < current or retryAt > maxWake then
            local expires = math.max(tonumber(redis.call('HGET', key, 'expires')), maxWake + tonumber(ARGV[5]))
            -- The terminal fence also stops older collector-aware workers
            -- that do not know the pending marker. Keep the payload until
            -- the exact owner actually settles the pending disposition.
            redis.call('HSET', key, 'terminal', '1', 'cooldownClosed', '1', 'expires', expires)
            redis.call('PEXPIREAT', key, expires)
            return {'closed'}
        end
        local expires = math.max(tonumber(redis.call('HGET', key, 'expires')), retryAt + tonumber(ARGV[5]))
        redis.call('HSET', key, 'resumeAt', ARGV[4], 'expires', expires)
        redis.call('PEXPIREAT', key, expires)
        return {'deferred'}
    end
    if now < tonumber(redis.call('HGET', key, 'resumeAt') or '0') then return {'not-ready'} end
    local result = {'sealed'}
    for _, field in ipairs(redis.call('HKEYS', key)) do
        if string.sub(field, 1, 2) == 'h:' then
            local id = string.sub(field, 3)
            table.insert(result, id)
            table.insert(result, redis.call('HGET', key, 'r:' .. id))
            table.insert(result, redis.call('HGET', key, field))
        end
    end
    return result
end
`;
