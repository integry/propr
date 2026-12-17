import assert from 'node:assert/strict';
import { test } from 'node:test';
import RedisMock from 'ioredis-mock';
import { runnerSessionHolderKey } from '@propr/shared';
import { createRedisRunnerFenceSchedule } from '../src/runners/runnerSessionDirectory.js';
import { admissionConfigurationIdentity } from '../src/agents/agentRunAdmissionConfigState.js';
import { ADMISSION_SCRIPT } from '../src/agents/agentRunAdmissionScript.js';
import { fenceAgentRunnerHolders } from '../src/agents/agentRunAdmissionRunnerFence.js';
import { agentAdmissionKeys, agentAdmissionRunnersKey } from '../src/agents/agentRunAdmissionLedger.js';

// The Redis fence queue's claim and cancel exclude each other, and a claim sees the runner's session record.
test('a claimed fence cannot be cancelled, a cancelled one cannot be claimed, and a recorded session blocks a claim', async () => {
    const redis = new RedisMock();
    await redis.flushall();
    const fences = createRedisRunnerFenceSchedule(redis as never, 'test:fences');

    await fences.schedule('laptop', 1_000);
    assert.equal(await fences.claim('laptop', 999, 60_000), null, 'not yet due');
    await redis.set(runnerSessionHolderKey('laptop'), '{}');
    assert.equal(await fences.claim('laptop', 1_000, 60_000), null, 'a session of the runner is recorded');
    await redis.del(runnerSessionHolderKey('laptop'));

    const claim = await fences.claim('laptop', 1_000, 60_000);
    assert.ok(claim);
    const { token } = claim;
    assert.ok(Math.abs(claim.claimedAt - Date.now()) < 5_000, 'the claim reports its Redis time');
    assert.equal(await fences.claim('laptop', 1_000, 60_000), null, 'claimed once');
    assert.equal(await fences.cancel('laptop'), 'fencing', 'a reconnect cannot cancel a fence being carried out');
    assert.deepEqual(await fences.due(1_000), ['laptop']);

    // A failed fence gives up its claim and stays pending; a reconnect then cancels it, and no sweep can claim it.
    await fences.release('laptop', token);
    assert.equal(await fences.cancel('laptop'), 'cancelled');
    assert.deepEqual(await fences.due(1_000), []);
    assert.equal(await fences.claim('laptop', 1_000, 60_000), null);

    // A fence carried out is removed with its claim; a stale token removes nothing.
    await fences.schedule('laptop', 1_000);
    const second = await fences.claim('laptop', 1_000, 60_000);
    assert.ok(second);
    await fences.finish('laptop', 'stale');
    assert.deepEqual(await fences.due(1_000), ['laptop']);
    await fences.finish('laptop', second.token);
    assert.deepEqual(await fences.due(1_000), []);
    assert.equal(await fences.cancel('laptop'), 'cancelled');
    redis.disconnect();
});

/**
 * The mock's Lua VM has no `cjson`: a stand-in for the flat JSON objects
 * holder records are (string, number and boolean fields), prepended to the
 * admission script so it runs here unchanged.
 */
const CJSON_STAND_IN = `
cjson = {}
function cjson.encode(value)
  local parts = {}
  for k, v in pairs(value) do
    local text
    if type(v) == 'string' then text = '"' .. v .. '"'
    elseif type(v) == 'boolean' then text = tostring(v)
    elseif math.type(v) == 'integer' then text = tostring(v)
    else text = string.format('%.17g', v) end
    table.insert(parts, '"' .. k .. '":' .. text)
  end
  return '{' .. table.concat(parts, ',') .. '}'
end
function cjson.decode(text)
  local value = {}
  for k, v in string.gmatch(text, '"([^"]+)":("?[^,"}]*"?)') do
    if string.sub(v, 1, 1) == '"' then value[k] = string.sub(v, 2, -2)
    elseif v == 'true' then value[k] = true
    elseif v == 'false' then value[k] = false
    else value[k] = tonumber(v) end
  end
  return value
end
`;

// A disconnect fence reaches only the holders admitted by its claim's time: never work admitted once the runner reconnected.
test('a runner fence with an admission cutoff leaves holders admitted after it alone', async () => {
    const redis = new RedisMock();
    await redis.flushall();
    const original = redis.eval.bind(redis) as (...args: unknown[]) => Promise<unknown>;
    const lua = { eval: (script: string, ...args: unknown[]) => original(CJSON_STAND_IN + script, ...args) };
    const config = { instance: 'fence-scope', limit: 4 };
    const [holders, configKey, , parents] = agentAdmissionKeys(config.instance);
    const runners = agentAdmissionRunnersKey(config.instance);
    const identity = admissionConfigurationIdentity(config);
    await redis.set(configKey, identity);
    await redis.hset(runners, 'laptop', 'daemon-a');

    // Admission stamps each holder with its admission time (Redis TIME).
    const acquired = await lua.eval(ADMISSION_SCRIPT, 4, holders, configKey, parents, runners,
        'acquire', 'admitted-now', '60000', identity, '4', '', '', '', '', '3', '2', 'laptop', '', 'daemon-a');
    assert.equal(Number(acquired), 1);
    const stamped = JSON.parse(await redis.hget(holders, 'admitted-now') as string) as { admitted?: number };
    assert.ok(typeof stamped.admitted === 'number' && Math.abs(stamped.admitted - Date.now()) < 5_000);

    const deadline = Date.now() + 60_000;
    const record = (fields: Record<string, unknown>) => JSON.stringify({ deadline, state: 'running', runner: 'laptop', ...fields });
    await redis.hset(holders, 'before', record({ admitted: 1_000 }));
    await redis.hset(holders, 'legacy', record({}));
    await redis.hset(holders, 'nested-later', record({ admitted: 9_000, parent: 'before' }));
    await redis.hset(holders, 'after', record({ admitted: 5_000 }));
    await redis.hset(holders, 'elsewhere', record({ admitted: 1_000, runner: 'desktop' }));

    // The stamped holder was admitted after the cutoff too.
    const count = await fenceAgentRunnerHolders('laptop', { client: lua as never, config, admittedUntil: 2_000 });
    const state = async (token: string) => (JSON.parse(await redis.hget(holders, token) as string) as { state: string }).state;
    assert.equal(count, 3, 'the old holder, the holder recorded without a time, and the nested execution under the old one');
    assert.equal(await state('before'), 'recovering');
    assert.equal(await state('legacy'), 'recovering');
    assert.equal(await state('nested-later'), 'recovering', 'a nested execution never outlives its fenced parent');
    assert.equal(await state('after'), 'running');
    assert.equal(await state('admitted-now'), 'reserved');
    assert.equal(await state('elsewhere'), 'running');

    // Without a cutoff (revocation) every holder on the runner is fenced.
    assert.equal(await fenceAgentRunnerHolders('laptop', { client: lua as never, config }), 2);
    assert.equal(await state('after'), 'recovering');
    redis.disconnect();
});

test('an enrolled-machine fence covers every alias but not a same-named definition for another machine', async () => {
    const redis = new RedisMock();
    await redis.flushall();
    const original = redis.eval.bind(redis) as (...args: unknown[]) => Promise<unknown>;
    const lua = { eval: (script: string, ...args: unknown[]) => original(CJSON_STAND_IN + script, ...args) };
    const config = { instance: 'fence-alias', limit: 6 };
    const [holders, configKey, , parents] = agentAdmissionKeys(config.instance);
    const runners = agentAdmissionRunnersKey(config.instance);
    const identity = admissionConfigurationIdentity(config);
    await redis.set(configKey, identity);
    const state = async (token: string) => (JSON.parse(await redis.hget(holders, token) as string) as { state: string }).state;
    try {
        for (const [definition, machine] of [['gpu', 'mac-1'], ['gpu-backup', 'mac-1'], ['mac-1', 'other'], ['direct', 'direct']]) {
            const runnerIdentity = 'remote:' + machine;
            await redis.hset(runners, definition, runnerIdentity);
            assert.equal(Number(await lua.eval(ADMISSION_SCRIPT, 4, holders, configKey, parents, runners,
                'acquire', definition, '60000', identity, '6', '', '', '', '', '3', '2', definition, '', runnerIdentity)), 1);
        }
        const scope = { client: lua as never, config, enrolled: true };
        assert.equal(await fenceAgentRunnerHolders('mac-1', { ...scope, admittedUntil: 0 }), 0, 'later admissions survive a disconnect');
        assert.equal(await fenceAgentRunnerHolders('mac-1', scope), 2);
        assert.equal(await state('gpu'), 'recovering');
        assert.equal(await state('gpu-backup'), 'recovering');
        assert.equal(await state('mac-1'), 'reserved');
        assert.equal(await state('direct'), 'reserved');
        assert.equal(await fenceAgentRunnerHolders('direct', scope), 1);
        assert.equal(await state('direct'), 'recovering');
    } finally { redis.disconnect(); }
});
