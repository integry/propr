/**
 * The atomic admission script. KEYS: holders hash, config, parent scopes hash
 * (`scope -> holder token`), runner identities hash (`runner id -> identity`),
 * and optionally the acquiring runner's usage set (`agentAdmissionRunnerUsageKey`:
 * provider resources without a holder, such as Fly build Machines and Machines
 * kept past their run, each scored by its lease deadline). Every usage entry,
 * expired or not, counts against the runner limit beside its holders: an
 * expired one is removed only once the provider confirms its resource gone.
 * ARGV: op, token, lease ms, extra (configuration identity, execution handle,
 * or the runner id to fence), global limit, alias, alias ceiling, parent
 * scope, scope to register, maximum nesting depth, nested executions per
 * parent, runner id, runner limit, runner identity.
 *
 * Records NEVER expire. Expiry permits fencing and the runner's own removal,
 * not reuse. All clock comparisons use Redis TIME. Each reservation has a
 * unique token.
 *
 * Holder record fields: `state` (reserved | running | draining | recovering),
 * `deadline`, `admitted` (Redis TIME of admission), `generation` (enrolled remote only), `id` (the execution handle on its runner: an immutable Docker
 * container ID, a Sprite, a Fly Machine name), `runner` (the runner id the
 * execution runs on), `alias`, and for nesting: `parent` (the parent's token),
 * `depth`, `shared` (charged under the parent's slot of the same alias),
 * `runnerShared` (charged under the parent's slot of the same runner) and
 * `scope` (the scope this holder registered).
 * A revocation matches the enrolled machine via each definition's recorded admission identity.
 * A standalone attached remote holder can be isolated during uncertain cleanup
 * (`unconfirmedIdentity`) or quarantined after permanent revocation (`revokedIdentity`).
 * It stays charged and its physical runner is excluded without blocking unrelated runners.
 * Releasing any attached enrolled remote holder requires confirmed removal (ARGV[4] = 'removed').
 *
 * Acquire with several candidate runners (ARGV[15..] adds one id, limit,
 * identity triple per further candidate, KEYS[6..] their usage sets) admits on
 * the first candidate, in order, whose runner limit has room, in the same
 * atomic step; every reply is then {code, candidate index (1-based)}, the index
 * naming the admitting runner, or the runner whose identity is missing (-2).
 *
 * Acquire replies: -2 runner identity missing, -1 configuration missing,
 * 0 a holder is recovering, 1 admitted, 2 global limit, 3 alias ceiling,
 * 4 admitted as nested, 5 nesting depth exceeded, 6 nested count exceeded,
 * 7 nested cross-alias ceiling refusal, 8 runner limit, 9 nested cross-runner
 * limit refusal, 10 admitted as nested and charged under the parent's slot on
 * the same runner (`runnerShared`: the runner limit was not applied to it, so
 * any provider resource it creates must take its own capacity).
 *
 * Expired replies: {token, handle, runner, ...} for every holder to remove.
 * The 'hard' filter prefixes 'isolated' only when a transient isolated holder
 * is available for a separate, demand-driven probe.
 * Fence replies: 0 unknown holder, 2 finished normally while nested executions
 * run (now draining), otherwise {1, nested token, nested handle, nested
 * runner, ...} listing every nested execution fenced with it. Release replies:
 * 0, 1, or {1, parent token, parent handle, parent alias, parent runner} when
 * the last nested execution hands a finished parent's slot back.
 *
 * Fence-runner (ARGV[4] = runner id) fences every live holder on that runner
 * (with ARGV[5] set, only those admitted at or before that time; a holder
 * recorded without an admission time counts as admitted before it),
 * and every nested execution charged under one of them, as a revoked runner's
 * work must stop: its owners' next renew fails and recovery removes and
 * releases them. Replies with the number of holders it fenced.
 */
export const ADMISSION_SCRIPT = `
local t = redis.call('TIME')
local now = t[1] * 1000 + math.floor(t[2] / 1000)
local op, token = ARGV[1], ARGV[2]
local function records()
  local list = {}
  local all = redis.call('HGETALL', KEYS[1])
  for i=1,#all,2 do table.insert(list, {all[i], cjson.decode(all[i+1])}) end
  return list
end
local function children(list, parent)
  local n = 0
  for _,e in ipairs(list) do if e[2].parent == parent then n = n + 1 end end
  return n
end
-- Only a live holder can carry nested executions or keep its registered scope.
local function live(r) return r.state ~= 'recovering' and r.state ~= 'draining' and r.deadline > now end
local function isolatedIdentity(r, generation)
  -- An unstamped legacy holder is first-generation only: unknown holders of a
  -- subsequent generation must retain the full recovery barrier.
  if (r.generation or 0) == generation then return r.revokedIdentity or r.unconfirmedIdentity end
end
local function enrolledIdentity(r)
  local identity = r.runner and redis.call('HGET', KEYS[4], r.runner)
  if identity and string.sub(identity, 1, 7) == 'remote:' then return identity end
end
local function forgetScope(r, owner)
  if r.scope and redis.call('HGET', KEYS[3], r.scope) == owner then redis.call('HDEL', KEYS[3], r.scope) end
end
if op == 'acquire' then
  local config = redis.call('GET', KEYS[2])
  -- Candidate runners in order of preference: ARGV[12..14] (id, limit, identity),
  -- then one more triple per further candidate, each with its usage set at KEYS[5 + i - 1].
  -- With more than one candidate every reply is {code, candidate index}.
  local candidates = {}
  local slot = 12
  while ARGV[slot] ~= nil and (slot == 12 or ARGV[slot] ~= '') do
    table.insert(candidates, {id=ARGV[slot], limit=tonumber(ARGV[slot + 1] or ''), identity=ARGV[slot + 2] or '', usage=KEYS[5 + #candidates]})
    slot = slot + 3
  end
  local multi = #candidates > 1
  local function reply(code, index)
    if multi then return {code, index or 0} end
    return code
  end
  if not config then return reply(-1) end
  if config ~= ARGV[4] then return redis.error_reply('Agent admission configuration/daemon mismatch; drain before reconfiguration') end
  -- Each runner's own identity (a Docker daemon, a Sprites organization) is
  -- fenced separately, so runners on different daemons share one ledger.
  if #candidates == 0 or candidates[1].id == '' then return redis.error_reply('Agent admission requires a runner id') end
  -- ARGV[6] is the direct agent alias ('' when unattributed) and ARGV[7] its
  -- ceiling ('' when none). Holders without an alias (written before alias
  -- support, or exempt launches) count toward the global limit only.
  local alias, ceiling = ARGV[6] or '', tonumber(ARGV[7] or '')
  local scope, register = ARGV[8] or '', ARGV[9] or ''
  local list = records()
  local parentToken, parent
  if scope ~= '' then
    local candidate = redis.call('HGET', KEYS[3], scope)
    local value = candidate and redis.call('HGET', KEYS[1], candidate)
    if value then
      local r = cjson.decode(value)
      if live(r) then parentToken, parent = candidate, r end
    end
  end
  local generation = cjson.decode(config).generation or 0
  local top, same, onRunner, quarantinedRunner = 0, 0, {}, {}
  for _,e in ipairs(list) do
    local r = e[2]
    -- Recovery remains a global barrier except for isolated standalone
    -- remote holders in their own admission generation. That holder
    -- still counts; all definitions of its physical runner stay unavailable.
    if r.state == 'recovering' then
      local isolated = isolatedIdentity(r, generation)
      if not isolated then return reply(0) end
      quarantinedRunner[isolated] = true
    end
    -- Nested executions are charged under their parent's global slot.
    if not r.parent then top = top + 1 end
    if alias ~= '' and r.alias == alias and not r.shared then same = same + 1 end
    if r.runner and not r.runnerShared then onRunner[r.runner] = (onRunner[r.runner] or 0) + 1 end
  end
  for index,c in ipairs(candidates) do
    local runnerIdentity = redis.call('HGET', KEYS[4], c.id)
    -- Do not try to contact a revoked physical runner to register another alias.
    if not runnerIdentity and not quarantinedRunner[c.identity] then return reply(-2, index) end
    if runnerIdentity and runnerIdentity ~= c.identity then return redis.error_reply('Agent admission runner identity mismatch for runner ' .. c.id .. '; drain that runner before reconfiguration') end
  end
  local function used(c)
    local n = onRunner[c.id] or 0
    if c.usage then n = n + redis.call('ZCARD', c.usage) end
    return n
  end
  local record = {deadline=now+tonumber(ARGV[3]), state='reserved', admitted=now}
  if alias ~= '' then record.alias = alias end
  local result, chosen, quarantinedCandidate = 1, nil, false
  if parent then
    local depth = (parent.depth or 0) + 1
    if depth > tonumber(ARGV[10]) then return reply(5) end
    if children(list, parentToken) >= tonumber(ARGV[11]) then return reply(6) end
    record.parent = parentToken
    record.depth = depth
    -- Same alias: charged under the parent's slot. Another alias: that alias's ceiling applies.
    if alias ~= '' and parent.alias == alias then record.shared = true
    elseif ceiling and same >= ceiling then return reply(7) end
    -- Same runner: charged under the parent's runner slot. Another runner: its limit applies, refused at once.
    for index,c in ipairs(candidates) do
      if not quarantinedRunner[c.identity] then
        if parent.runner == c.id then record.runnerShared = true; result = 10; chosen = index; break end
        if not c.limit or used(c) < c.limit then result = 4; chosen = index; break end
      end
    end
    if not chosen then return reply(9) end
  else
    if top >= tonumber(ARGV[5]) then return reply(2) end
    if ceiling and same >= ceiling then return reply(3) end
    -- The first candidate, in order of preference, with a free slot.
    for index,c in ipairs(candidates) do
      if quarantinedRunner[c.identity] then quarantinedCandidate = true
      elseif not c.limit or used(c) < c.limit then chosen = index; break end
    end
    if not chosen then return reply(quarantinedCandidate and 0 or 8) end
  end
  record.runner = candidates[chosen].id
  if string.sub(candidates[chosen].identity, 1, 7) == 'remote:' then record.generation = generation end
  if register ~= '' then
    local current = redis.call('HGET', KEYS[3], register)
    local holder = current and redis.call('HGET', KEYS[1], current)
    if not holder or not live(cjson.decode(holder)) then
      redis.call('HSET', KEYS[3], register, token)
      record.scope = register
    end
  end
  redis.call('HSET', KEYS[1], token, cjson.encode(record))
  return reply(result, chosen)
end
if op == 'initialize' then
  return redis.call('SET', KEYS[2], ARGV[4], 'NX')
end
if op == 'runner' then
  if ARGV[12] == nil or ARGV[12] == '' then return redis.error_reply('Agent admission requires a runner id') end
  redis.call('HSETNX', KEYS[4], ARGV[12], ARGV[14])
  return 1
end
if op == 'expired' then
  local filter = ARGV[5] or ''
  local config = redis.call('GET', KEYS[2])
  if config and config ~= ARGV[4] then
    local old, next = cjson.decode(config), cjson.decode(ARGV[4])
    -- The daemon field carries the admission protocol. Legacy recovery
    -- (nested-v1, runners-v1) performs this same comparison, so it cannot recover
    -- holders of a newer protocol, even with a higher generation. Protocol changes require a stopped drain.
    -- Runner identities live beside it (KEYS[4]) and never change with a generation.
    if old.daemon ~= next.daemon or (next.generation or 0) <= (old.generation or 0) then
      return redis.error_reply('Agent admission configuration/daemon mismatch; stale generation or unsupported daemon change')
    end
    -- The new operator generation fences every reservation atomically with the
    -- config change. No capacity is reusable until removal is confirmed below.
    local all = redis.call('HGETALL', KEYS[1])
    for i=1,#all,2 do
      local r = cjson.decode(all[i+1]); r.state = 'recovering'
      redis.call('HSET', KEYS[1], all[i], cjson.encode(r))
    end
    redis.call('SET', KEYS[2], ARGV[4])
    config = ARGV[4]
  end
  if not config and redis.call('HLEN', KEYS[1]) > 0 then return redis.error_reply('Agent admission configuration missing; drain before recovery') end
  local generation = config and (cjson.decode(config).generation or 0)
  local list = records()
  local parents, fenced = {}, {}
  for _,e in ipairs(list) do if e[2].parent then parents[e[2].parent] = true end end
  for _,e in ipairs(list) do
    local r = e[2]
    -- A finished parent keeps its slot while its nested executions run.
    if r.state == 'draining' then
      if not parents[e[1]] then fenced[e[1]] = true end
    elseif (r.deadline <= now or r.state == 'recovering') and not r.revokedIdentity then
      fenced[e[1]] = true
    end
  end
  -- A nested execution never outlives the fencing of its parent.
  for _,e in ipairs(list) do if e[2].parent and fenced[e[2].parent] then fenced[e[1]] = true end end
  -- Nested executions first: a parent is released only after them.
  local first, last = {}, {}
  local deferredIsolated = false
  for _,e in ipairs(list) do
    if fenced[e[1]] then
      local r = e[2]
      r.state = 'recovering'
      redis.call('HSET', KEYS[1], e[1], cjson.encode(r))
      local isolated = isolatedIdentity(r, generation)
      if filter == '' or (filter == 'hard' and not isolated) or (filter == 'isolated' and isolated) then
        local target = r.parent and first or last
        table.insert(target, e[1]); table.insert(target, r.id or ''); table.insert(target, r.runner or '')
      elseif filter == 'hard' and isolated and not r.revokedIdentity then
        deferredIsolated = true
      end
    end
  end
  for _,v in ipairs(last) do table.insert(first, v) end
  if deferredIsolated then table.insert(first, 1, 'isolated') end
  return first
end
if op == 'fence-runner' or op == 'fence-enrolment' then
  local runner = ARGV[4] or ''
  if runner == '' then return redis.error_reply('A runner id is required') end
  local cutoff = tonumber(ARGV[5] or '')
  local list = records()
  local fenced, count, parents = {}, 0, {}
  local config = redis.call('GET', KEYS[2])
  local generation = config and (cjson.decode(config).generation or 0)
  local revokedIdentity = op == 'fence-enrolment' and not cutoff and ('remote:' .. runner)
  for _,e in ipairs(list) do if e[2].parent then parents[e[2].parent] = true end end
  for _,e in ipairs(list) do
    local r = e[2]
    -- A session belongs to an enrolled machine, not a definition. Use the
    -- identity pinned at admission, even if an operator has edited the alias.
    -- Only legacy holders without a recorded identity use the direct id.
    local matches = r.runner == runner
    if op == 'fence-enrolment' and r.runner then
      local identity = redis.call('HGET', KEYS[4], r.runner)
      if identity then matches = identity == 'remote:' .. runner end
    end
    if matches and (not cutoff or not r.admitted or r.admitted <= cutoff) then fenced[e[1]] = true end
  end
  -- A nested execution never outlives the fencing of its parent, on any runner.
  local changed = true
  while changed do
    changed = false
    for _,e in ipairs(list) do
      if e[2].parent and fenced[e[2].parent] and not fenced[e[1]] then fenced[e[1]] = true; changed = true end
    end
  end
  for _,e in ipairs(list) do
    local r = e[2]
    if fenced[e[1]] then
      local changed = r.state ~= 'recovering'
      if changed then
        r.state = 'recovering'
        forgetScope(r, e[1])
        count = count + 1
      end
      -- Durable revocation prohibits reconnect, not a still-running container.
      -- Only an independently charged holder can stop blocking healthy runners.
      if revokedIdentity and r.id and r.id ~= '' and r.runner and not r.parent and not parents[e[1]]
        and (r.generation or 0) == generation and enrolledIdentity(r) == revokedIdentity
        and not r.revokedIdentity then
        r.revokedIdentity = revokedIdentity
        changed = true
      end
      if changed then redis.call('HSET', KEYS[1], e[1], cjson.encode(r)) end
    end
  end
  return count
end
local value = redis.call('HGET', KEYS[1], token)
if op == 'recovery-isolated' then
  local config = redis.call('GET', KEYS[2])
  if not config or config ~= ARGV[4] then return 0 end
  -- Another worker may have confirmed removal while this one lost its RPC.
  if not value then return 2 end
  local record = cjson.decode(value)
  local generation = cjson.decode(config).generation or 0
  return (record.state == 'recovering' and isolatedIdentity(record, generation)) and 1 or 0
end
if not value then return 0 end
local r = cjson.decode(value)
if op == 'release' then
  -- A lease estimate is never sufficient even before the revocation fence
  -- arrives: Redis and the runner enrollment database cannot commit together.
  local identity = r.runner and redis.call('HGET', KEYS[4], r.runner)
  local needsProof = r.id and (not identity or string.sub(identity, 1, 7) == 'remote:'
    or r.revokedIdentity or r.unconfirmedIdentity)
  if r.state ~= 'recovering' or (needsProof and ARGV[4] ~= 'removed') then return 0 end
  local list = records()
  -- The parent's reservation outlives every nested execution charged under it.
  if children(list, token) > 0 then return 0 end
  redis.call('HDEL', KEYS[1], token)
  forgetScope(r, token)
  if r.parent then
    local pv = redis.call('HGET', KEYS[1], r.parent)
    if pv then
      local p = cjson.decode(pv)
      -- The last nested execution of a finished parent hands its slot back.
      if p.state == 'draining' and children(list, r.parent) <= 1 then
        p.state = 'recovering'
        redis.call('HSET', KEYS[1], r.parent, cjson.encode(p))
        return {1, r.parent, p.id or '', p.alias or '', p.runner or ''}
      end
    end
  end
  return 1
end
if op == 'fence' then
  local list = records()
  local childCount = children(list, token)
  if ARGV[4] ~= 'unconfirmed' and live(r) and childCount > 0 then
    -- Normal completion with nested executions still running: the slot stays
    -- charged (draining) and no further nested execution can join it.
    r.state = 'draining'
    forgetScope(r, token)
    redis.call('HSET', KEYS[1], token, cjson.encode(r))
    return 2
  end
  r.state = 'recovering'
  if ARGV[4] == 'unconfirmed' and r.id and not r.parent and childCount == 0 then
    local config = redis.call('GET', KEYS[2])
    local generation = config and (cjson.decode(config).generation or 0)
    if (r.generation or 0) == generation then r.unconfirmedIdentity = enrolledIdentity(r) end
  end
  -- Reply {1, nested token, nested handle, nested runner, ...}: the caller
  -- removes (through each one's runner) and releases those nested executions
  -- before its own execution.
  local fenced = {1}
  for _,e in ipairs(list) do
    if e[2].parent == token then
      if e[2].state ~= 'recovering' then
        e[2].state = 'recovering'
        redis.call('HSET', KEYS[1], e[1], cjson.encode(e[2]))
      end
      table.insert(fenced, e[1]); table.insert(fenced, e[2].id or ''); table.insert(fenced, e[2].runner or '')
    end
  end
  r.deadline = now + tonumber(ARGV[3])
  redis.call('HSET', KEYS[1], token, cjson.encode(r))
  return fenced
elseif r.state == 'recovering' or r.state == 'draining' or r.deadline <= now then
  return 0
elseif op == 'attach' then
  if r.id then return 0 end
  r.id = ARGV[4]; r.state = 'running'
elseif op ~= 'renew' then
  return redis.error_reply('Unknown admission operation')
end
r.deadline = now + tonumber(ARGV[3])
redis.call('HSET', KEYS[1], token, cjson.encode(r))
return 1
`;
