import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join as joinPath } from 'node:path';
import knex, { type Knex } from 'knex';
import { parseAgentRunnerDefinitions, parsePluginManifest, type AgentRunnerDefinition, type PluginManifest, type RunnerUpdatePayload } from '@propr/shared';
import { up as runnersMigration } from '../src/db/migrations/20261207000000_create_runners.js';
import { up as connectionMigration } from '../src/db/migrations/20261210000000_add_runner_connection_state.js';
import { up as machinesMigration } from '../src/db/migrations/20261213000000_create_runner_provider_machines.js';
import { up as instanceMembersMigration } from '../src/db/migrations/20260730000000_create_instance_members.js';
import {
    RunnerPressureTracker, RunnerStatusService, enrolledRunnerIdOf, runnerIsFull, runnerJoinInstructions, reportSustainedRunnerPressure, type RunnerStatusDeps,
} from '../src/runners/runnerStatusService.js';
import { forgetRunnerRun, recordRunnerLoadSample, resetRunnerLoad, runnerLoad, setRunnerEventSinks, RUNNER_LOAD_THROTTLE_MS, noteRunnerResources } from '../src/runners/runnerEvents.js';
import { runnerDependentsOf } from '../src/runners/runnerDependents.js';
import { remoteRunnerRuntimeFor } from '../src/agents/runtime/remoteRunnerRuntime.js';
import { formatSpillWait } from '../src/agents/runtime/agentRunnerRecord.js';
import { registeredAgentRuntimes } from '../src/agents/runtime/registry.js';

const NOW = Date.parse('2026-12-13T12:00:00Z');

const manifest = (): PluginManifest => {
    const parsed = parsePluginManifest({
        manifestVersion: 1, id: 'acme-cloud', name: 'Acme Cloud', description: 'Runs ProPR runners on Acme Cloud.', version: '1.0.0',
        category: 'other', homepage: 'https://acme.example.com', icon: 'icon.svg', permissions: ['runners.provision'], outboundHosts: ['api.acme.example.com'],
        contributes: { runnerProviders: [{
            id: 'vm', name: 'Acme VM', mode: 'host',
            settings: { type: 'object', properties: { size: { type: 'string', label: 'Size' }, region: { type: 'string', label: 'Region' } }, required: ['size'] },
            handlers: { provision: 'provision', status: 'status', destroy: 'destroy', list: 'list' },
        }] },
    });
    if (!parsed.ok) throw new Error(parsed.errors.join('\n'));
    return parsed.manifest;
};

const opened: Knex[] = [];
test.after(async () => { await Promise.all(opened.map(db => db.destroy())); });

async function database(): Promise<Knex> {
    const db = knex({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
    opened.push(db);
    await runnersMigration(db);
    await connectionMigration(db);
    await machinesMigration(db);
    await db.schema.alterTable('runners', table => { table.string('ephemeral_run_id', 63).nullable(); });
    return db;
}

interface Harness { service: RunnerStatusService; stored: AgentRunnerDefinition[]; db: Knex; clock: { now: number }; deps: RunnerStatusDeps }

async function harness(overrides: Partial<RunnerStatusDeps> = {}, stored: AgentRunnerDefinition[] = []): Promise<Harness> {
    const db = await database();
    const clock = { now: NOW };
    const state = { stored: [...stored] };
    const deps: RunnerStatusDeps = {
        database: db, environment: {}, now: () => clock.now,
        readDefinitions: async () => state.stored.map(runner => ({ ...runner, settings: { ...runner.settings } })),
        mutateDefinitions: async edit => {
            const draft = structuredClone(state.stored);
            const result = edit(draft);
            if (result.changed) state.stored = draft;
            return result;
        },
        readAgents: async () => [{ alias: 'claude-prod', enabled: true, runtime: ['gpu-box', 'docker'] }, { alias: 'off', enabled: false, runtime: 'cloud' }],
        readAdmission: async () => ({ runners: [] }),
        inferLimit: async runner => ({ limit: runner.id === 'gpu-box' ? 4 : null, source: 'test' }),
        capabilities: async () => ['restrictedNetwork'],
        rate: async runner => runner.rate ? { rate: runner.rate, source: 'operator', hourlyUsd: runner.rate.perHourUsd ?? null } : { rate: null, source: 'none', hourlyUsd: null },
        packages: async () => new Map(),
        pluginManifests: async () => [manifest()],
        connected: async id => id === 'gpu-box',
        ...overrides,
    };
    const service = new RunnerStatusService(deps, new RunnerPressureTracker());
    return { service, get stored() { return state.stored; }, db, clock, deps } as Harness;
}

async function enrol(db: Knex, id: string, extra: Record<string, unknown> = {}) {
    await db('runners').insert({
        id, name: `${id} machine`, kind: 'remote', state: 'active', public_key: 'pem', public_key_fingerprint: 'SHA256:abc', labels: '["gpu"]',
        last_seen_at: new Date(NOW - 60_000).toISOString(), connected_at: new Date(NOW - 60_000).toISOString(),
        reported_capacity: JSON.stringify({ host: { os: 'darwin', arch: 'arm64' }, agentImage: { image: 'img', execution: 'emulated', probedAt: 'x' } }),
        created_at: new Date(NOW).toISOString(), updated_at: new Date(NOW).toISOString(), ...extra,
    });
}

test('lists each runner with its host, connection, limits, counts, rate and dependents', async () => {
    const h = await harness({
        readAdmission: async () => ({ runners: [{
            runner: 'gpu-box', limit: 2, inUse: 2, holders: { reserved: 0, running: 2, draining: 0, recovering: 0, total: 2 },
            nested: { total: 0, chargedUnderParent: 0, countedAgainstLimit: 0 },
            waiting: { total: 3, globalLimit: 1, agentCeiling: 0, runnerLimit: 2, recovering: 0, starting: 0 },
        }] }),
    }, [{ id: 'gpu-box', kind: 'remote', settings: {}, enabled: true, limit: 2, rate: { monthlyUsd: 73 } }]);
    await enrol(h.db, 'gpu-box');
    const runners = await h.service.list();
    assert.deepEqual(runners.map(runner => runner.id), ['docker', 'gpu-box'], 'built-in runners nobody uses are hidden, docker always shows');
    const gpu = runners.find(runner => runner.id === 'gpu-box')!;
    assert.equal(gpu.os, 'darwin');
    assert.equal(gpu.arch, 'arm64');
    assert.equal(gpu.emulated, true);
    assert.equal(gpu.connection, 'connected');
    assert.equal(gpu.name, 'gpu-box machine');
    assert.deepEqual(gpu.limits, { inferred: 4, inferredSource: 'test', operator: 2, effective: 2 });
    assert.equal(gpu.running, 2);
    assert.equal(gpu.waiting, 3);
    assert.deepEqual(gpu.waitReasons, { globalLimit: 1, agentCeiling: 0, runnerLimit: 2, recovering: 0, starting: 0 });
    assert.equal(gpu.rateSource, 'operator');
    assert.deepEqual(gpu.rate, { monthlyUsd: 73 });
    assert.deepEqual(gpu.usedBy, ['claude-prod']);
    assert.deepEqual(gpu.enrolment?.labels, ['gpu']);
    assert.equal(gpu.health, 'ok', 'full, but not yet for the alert window');
    assert.ok(gpu.atLimitSince);
    const docker = runners.find(runner => runner.id === 'docker')!;
    assert.equal(docker.builtIn, true);
    assert.equal(docker.connection, 'not_applicable');
});

test('status and the runtime agree on the machine, even for non-string, empty and padded settings', async () => {
    const ids = ['gpu', 'mac-1', 'true', 'false'];
    for (const value of [true, false, 1, '', ' mac-1 ', 'mac-1', undefined]) {
        const { runners, errors } = parseAgentRunnerDefinitions([{
            id: 'gpu', kind: 'remote', settings: value === undefined ? {} : { PROPR_REMOTE_RUNNER_ID: value },
        }]);
        assert.deepEqual(errors, []);
        const runtime = remoteRunnerRuntimeFor(runners[0], {});
        try {
            const id = enrolledRunnerIdOf(runners[0]);
            assert.equal(await runtime.admission.identity(), 'remote:' + id);
            const h = await harness({}, runners);
            for (const machine of ids) await enrol(h.db, machine);
            assert.equal((await h.service.get('gpu'))?.enrolment?.runnerId, ids.includes(id) ? id : undefined);
        } finally { await runtime.close(); }
    }
});

test('default remote limits follow the enrolled host report without caching missing or stale data', async () => {
    const settings = { PROPR_REMOTE_RUNNER_ID: 'physical', AGENT_CONTAINER_CPU_LIMIT: '2', AGENT_CONTAINER_MEMORY_LIMIT: '2g' };
    const h = await harness({ inferLimit: undefined, connected: async id => id === 'physical' }, [
        { id: 'remote-alias', kind: 'remote', enabled: true, settings, limit: 3 },
        { id: 'bad-resource', kind: 'remote', enabled: true, settings: { ...settings, AGENT_CONTAINER_CPU_LIMIT: 'garbage' }, limit: 6 },
        { id: 'one-shot', kind: 'ephemeral', enabled: true, settings: {} },
        { id: 'off', kind: 'remote', enabled: false, settings: {} },
    ]);
    await enrol(h.db, 'physical', { reported_capacity: 'bad json' });
    await enrol(h.db, 'remote-alias', { reported_capacity: JSON.stringify({ host: { cpus: 48, memoryBytes: 64 * 1024 ** 3 } }) });
    await enrol(h.db, 'one-shot', { kind: 'ephemeral', reported_capacity: JSON.stringify({ limit: 1 }) });
    await enrol(h.db, 'off');
    const remote = async () => (await h.service.get('remote-alias'))!;
    assert.equal((await remote()).limits.inferred, null, 'never takes a report from the alias’s unbound machine');
    assert.equal((await remote()).limits.effective, 3, 'an operator limit still applies without a report');
    await h.db('runners').where({ id: 'physical' }).update({
        reported_capacity: JSON.stringify({ host: { cpus: 8, memoryBytes: 16 * 1024 ** 3 } }),
    });
    assert.equal((await remote()).limits.inferred, 4);
    assert.deepEqual((await h.service.get('bad-resource'))?.limits, {
        inferred: null, inferredSource: 'Runner resource settings are invalid', operator: 6, effective: 6,
    });
    assert.equal((await remote()).limits.effective, 3);
    await h.db('runners').where({ id: 'physical' }).update({
        reported_capacity: JSON.stringify({ host: { cpus: 12, memoryBytes: 4 * 1024 ** 3 } }),
    });
    assert.equal((await remote()).limits.effective, 2, 'uses the new report immediately');
    assert.equal((await h.service.get('one-shot'))?.limits.inferred, 1);
    assert.equal((await h.service.get('off'))?.limits.inferredSource, 'disabled');
    assert.equal((await h.service.testConnection('remote-alias')).ok, true);
    assert.equal((await h.service.testConnection('one-shot')).ok, false);
    assert.match((await h.service.testConnection('off')).detail, /disabled/);
    await h.db('runners').where({ id: 'physical' }).update({ state: 'revoked' });
    assert.equal((await h.service.testConnection('remote-alias')).ok, false, 'a stale session record is not enough after revocation');
});

test('load follows only the enrolled machine, never a colliding or unbound definition', async () => {
    const h = await harness({
        load: id => ({ cpuCores: id === 'mac-1' ? 2 : 9, cpuTotal: 12, memoryBytes: null, memoryTotalBytes: null, sampledAt: new Date(NOW).toISOString() }),
    }, [
        { id: 'gpu', kind: 'remote', enabled: true, settings: { PROPR_REMOTE_RUNNER_ID: 'mac-1' } },
        { id: 'mac-1', kind: 'remote', enabled: true, settings: { PROPR_REMOTE_RUNNER_ID: 'missing' } },
    ]);
    await enrol(h.db, 'mac-1');
    await enrol(h.db, 'gpu');
    const listed = await h.service.list();
    assert.deepEqual(listed.map(row => [row.id, row.enrolment?.runnerId, row.load?.cpuCores]), [
        ['docker', undefined, undefined], ['gpu', 'mac-1', 2], ['mac-1', undefined, undefined],
    ]);
});

test('a runner full for the alert window is at_limit, and the at_limit event is reported once per episode', async () => {
    const admission = { full: true };
    const h = await harness({
        environment: { PROPR_RUNNER_AT_LIMIT_ALERT_SECONDS: '60' },
        readAdmission: async () => ({ runners: admission.full ? [{
            runner: 'gpu-box', limit: 2, inUse: 2, holders: { reserved: 0, running: 2, draining: 0, recovering: 0, total: 2 },
            nested: { total: 0, chargedUnderParent: 0, countedAgainstLimit: 0 },
            waiting: { total: 1, globalLimit: 0, agentCeiling: 0, runnerLimit: 1, recovering: 0, starting: 0 },
        }] : [] }),
    }, [{ id: 'gpu-box', kind: 'remote', settings: {}, enabled: true, limit: 2 }]);
    await enrol(h.db, 'gpu-box');
    assert.equal((await h.service.get('gpu-box'))?.health, 'ok');
    h.clock.now += 61_000;
    const full = await h.service.get('gpu-box');
    assert.equal(full?.health, 'at_limit');
    const tracker = new RunnerPressureTracker();
    tracker.observe('gpu-box', true, NOW);
    const journal = knex({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
    opened.push(journal);
    await journal.schema.createTable('repository_events', table => {
        table.increments('seq'); table.text('repository'); table.text('domain'); table.text('type'); table.text('entity_id');
        table.integer('pr_number'); table.integer('issue_number'); table.text('plan_id'); table.text('head_sha'); table.text('payload'); table.text('dedupe_key'); table.text('occurred_at');
        table.unique(['repository', 'dedupe_key']);
    });
    assert.deepEqual(await reportSustainedRunnerPressure([full!], { tracker, now: h.clock.now, database: journal }), ['gpu-box']);
    assert.deepEqual(await reportSustainedRunnerPressure([full!], { tracker, now: h.clock.now, database: journal }), [], 'once per episode');
    const events = await journal('repository_events').select('*');
    assert.equal(events.length, 1);
    assert.equal(events[0].repository, '_instance/runners');
    assert.equal(events[0].domain, 'runner');
    assert.equal(events[0].type, 'at_limit');
    assert.equal(JSON.parse(events[0].payload).limit, 2);
    admission.full = false;
    assert.equal((await h.service.get('gpu-box'))?.health, 'ok', 'a free slot ends the episode');
    assert.equal(runnerIsFull(2, 2, 0), false, 'a full runner with nothing waiting is not under pressure');
    assert.equal(runnerIsFull(null, 9, 9), false, 'an unbounded runner is never full');
});

test('a disconnected runner reports its health; pending and revoked runners say so', async () => {
    const h = await harness({}, [{ id: 'mac-mini', kind: 'remote', settings: {}, enabled: true }]);
    await enrol(h.db, 'mac-mini');
    await enrol(h.db, 'new-box', { state: 'pending', public_key: null, enrolment_token_hash: 'hash', enrolment_token_expires_at: new Date(NOW + 3600_000).toISOString() });
    const runners = await h.service.list();
    const mac = runners.find(runner => runner.id === 'mac-mini')!;
    assert.equal(mac.connection, 'disconnected');
    assert.equal(mac.health, 'disconnected');
    const pending = runners.find(runner => runner.id === 'new-box')!;
    assert.equal(pending.connection, 'pending', 'an enrolled runner without a definition is listed');
    assert.ok(pending.enrolment?.enrolmentTokenExpiresAt);
});

test('revocation and oldest held slot are independently dated; neither is the last heartbeat', async () => {
    const heldAt = NOW - 3 * 3600_000;
    const h = await harness({ readAdmission: async () => ({ runners: [{
        runner: 'alias', limit: 3, inUse: 2, oldestHeldAt: heldAt,
        holders: { total: 2, recovering: 2, running: 0, reserved: 0, draining: 0 },
        nested: { total: 0, chargedUnderParent: 0, countedAgainstLimit: 0 },
        waiting: { total: 0, globalLimit: 0, agentCeiling: 0, runnerLimit: 0, recovering: 0, starting: 0 },
    }] }) }, [{ id: 'alias', kind: 'remote', settings: { PROPR_REMOTE_RUNNER_ID: 'machine' }, enabled: true }]);
    const revokedAt = '2026-12-13T10:00:00.000Z';
    await enrol(h.db, 'machine', { state: 'revoked', revoked_at: revokedAt });
    await enrol(h.db, 'alias', { state: 'revoked', revoked_at: '2026-12-12T10:00:00.000Z' });
    const read = () => h.service.get('alias');
    assert.equal((await read())?.enrolment?.revokedAt, revokedAt);
    assert.equal((await read())?.oldestHeldSince, new Date(heldAt).toISOString());
    await h.db('runners').where({ id: 'machine' }).update({ state: 'active' });
    assert.equal((await read())?.enrolment?.revokedAt, null);
    assert.equal((await read())?.oldestHeldSince, undefined);
    await h.db('runners').where({ id: 'machine' }).update({ state: 'revoked', revoked_at: null });
    assert.equal((await read())?.enrolment?.revokedAt, null);
});

test('provider-backed runners list their machines with age and cost so far', async () => {
    const h = await harness({}, [{
        id: 'cloud', kind: 'plugin', enabled: true, rate: { perHourUsd: 0.5 },
        settings: { plugin: 'acme-cloud', provider: 'vm', maxMachines: 3, 'provider.size': 'small' },
    }]);
    await h.db('runner_provider_machines').insert([
        { provisioning_id: 'p1', runner: 'cloud', plugin_id: 'acme-cloud', provider_id: 'vm', mode: 'host', state: 'ready', machine_id: 'm-1', runner_id: 'cloud-m1', requested_at: NOW - 2 * 3600_000, joined_at: NOW - 2 * 3600_000 + 60_000, updated_at: NOW },
        { provisioning_id: 'p2', runner: 'cloud', plugin_id: 'acme-cloud', provider_id: 'vm', mode: 'host', state: 'destroyed', machine_id: 'm-0', requested_at: NOW - 5 * 3600_000, destroyed_at: NOW - 4 * 3600_000, updated_at: NOW },
    ]);
    const cloud = await h.service.get('cloud');
    assert.equal(cloud?.provider?.plugin, 'acme-cloud');
    assert.equal(cloud?.provider?.maxMachines, 3);
    assert.deepEqual(cloud?.provider?.settings, { size: 'small' });
    assert.deepEqual(cloud?.machines.map(machine => [machine.machineId, machine.state, machine.ageSeconds, machine.costUsd]), [
        ['m-1', 'ready', 7200, 1], ['m-0', 'destroyed', 3600, 0.5],
    ]);
});

test('operator actions change the stored definitions; built-in runners refuse', async () => {
    const h = await harness({}, [{ id: 'gpu-box', kind: 'remote', settings: {}, enabled: true }]);
    await assert.rejects(h.service.setLimit('docker', 2), { code: 'RUNNER_BUILT_IN', status: 409 });
    await assert.rejects(h.service.setLimit('gpu-box', 0), { code: 'INVALID_RUNNER_LIMIT' });
    await assert.rejects(h.service.setLimit('missing', 2), { code: 'RUNNER_NOT_FOUND' });
    assert.equal((await h.service.setLimit('gpu-box', 3))?.limits.operator, 3);
    assert.equal(h.stored[0].limit, 3);
    await h.service.setLimit('gpu-box', null);
    assert.equal(h.stored[0].limit, undefined);
    await assert.rejects(h.service.setRate('gpu-box', { perHourUsd: -1 }), { code: 'INVALID_RUNNER_RATE' });
    await h.service.setRate('gpu-box', { perHourUsd: 0.25, billedWhileIdle: true });
    assert.deepEqual(h.stored[0].rate, { perHourUsd: 0.25, billedWhileIdle: true });
    await h.service.setRate('gpu-box', null);
    assert.equal(h.stored[0].rate, undefined);
    assert.equal((await h.service.setEnabled('gpu-box', false))?.health, 'disabled');
    assert.equal(h.stored[0].enabled, false);
});

test('a provider runner is checked against the plugin manifest and defined with its scaling limits', async () => {
    const h = await harness();
    await assert.rejects(h.service.addProviderRunner({ id: 'cloud', plugin: 'acme-cloud', provider: 'nope', maxMachines: 2 }), { code: 'UNKNOWN_RUNNER_PROVIDER' });
    await assert.rejects(h.service.addProviderRunner({ id: 'cloud', plugin: 'acme-cloud', provider: 'vm', maxMachines: 2, settings: {} }), /settings.size is required/);
    await assert.rejects(h.service.addProviderRunner({ id: 'cloud', plugin: 'acme-cloud', provider: 'vm', maxMachines: 2, settings: { size: 's', colour: 'red' } }), /not a setting/);
    const runner = await h.service.addProviderRunner({ id: 'cloud', plugin: 'acme-cloud', provider: 'vm', maxMachines: 2, minWarm: 1, settings: { size: 'small', region: 'eu' }, limit: 4 });
    assert.equal(runner?.kind, 'plugin');
    assert.deepEqual(h.stored[0], {
        id: 'cloud', kind: 'plugin', enabled: true, limit: 4,
        settings: { plugin: 'acme-cloud', provider: 'vm', maxMachines: 2, minWarm: 1, 'provider.size': 'small', 'provider.region': 'eu' },
    });
    await assert.rejects(h.service.addProviderRunner({ id: 'cloud', plugin: 'acme-cloud', provider: 'vm', maxMachines: 2, settings: { size: 's' } }), { code: 'RUNNER_EXISTS' });
    const types = await h.service.providerTypes();
    assert.deepEqual(types.map(type => [type.plugin, type.provider, type.name]), [['acme-cloud', 'vm', 'Acme VM']]);
});

test('a provider runner\'s settings are replaced in place, validated as on creation, audited, and only for provider runners', async () => {
    const h = await harness({}, [
        { id: 'gpu-box', kind: 'remote', settings: {}, enabled: true },
        { id: 'cloud', kind: 'plugin', enabled: true, limit: 4, rate: { perHourUsd: 0.5 },
            settings: { plugin: 'acme-cloud', provider: 'vm', maxMachines: 2, minWarm: 1, 'provider.size': 'small', 'provider.region': 'eu' } },
    ]);
    await instanceMembersMigration(h.db);
    const actor = { id: '7', username: 'admin' };
    const audit = async () => (await h.db('instance_role_audit').select('actor_github_user_id', 'target_github_user_id', 'action')).map(row => ({ ...row }));
    // Built-in, non-provider and unknown runners refuse with a clear reason.
    await assert.rejects(h.service.setProviderSettings('docker', { maxMachines: 1 }, actor), { code: 'RUNNER_BUILT_IN', status: 409 });
    await assert.rejects(h.service.setProviderSettings('gpu-box', { maxMachines: 1 }, actor), { code: 'RUNNER_NOT_PROVIDER_BACKED', status: 409, message: /remote runner.*limit or rate/ });
    await assert.rejects(h.service.setProviderSettings('nope', { maxMachines: 1 }, actor), { code: 'RUNNER_NOT_FOUND', status: 404 });
    // The same checks as adding the runner: the manifest schema, required settings and the scaling bounds.
    await assert.rejects(h.service.setProviderSettings('cloud', { maxMachines: 2, settings: {} }, actor), { code: 'INVALID_RUNNER_SETTINGS', message: /settings.size is required/ });
    await assert.rejects(h.service.setProviderSettings('cloud', { maxMachines: 2, settings: { size: 's', colour: 'red' } }, actor), /not a setting/);
    await assert.rejects(h.service.setProviderSettings('cloud', { settings: { size: 's' } }, actor), /settings.maxMachines must be a whole number/);
    await assert.rejects(h.service.setProviderSettings('cloud', { maxMachines: 2, minWarm: 3, settings: { size: 's' } }, actor), /settings.minWarm must be a whole number from 0 to 2/);
    await assert.rejects(h.service.setProviderSettings('cloud', { maxMachines: 2, idleSeconds: 5, settings: { size: 's' } }, actor), /settings.idleSeconds/);
    await assert.rejects(h.service.setProviderSettings('cloud', { maxMachines: 2, provider: 'other', settings: { size: 's' } }, actor), /provider of runner "cloud" cannot be changed/);
    assert.deepEqual(await audit(), [], 'nothing refused is audited');
    assert.equal(h.stored[1].settings['provider.size'], 'small', 'nothing refused is saved');
    // Replaced: the same id, limit, rate and enabled state; omitted scaling limits and provider settings are cleared.
    const result = await h.service.setProviderSettings('cloud', { maxMachines: 3, runsPerMachine: 4, idleSeconds: 900, settings: { size: 'large' } }, actor);
    assert.equal(result.changed, true);
    assert.equal(result.runner?.provider?.maxMachines, 3);
    assert.deepEqual(result.runner?.provider?.settings, { size: 'large' });
    assert.deepEqual(h.stored[1], {
        id: 'cloud', kind: 'plugin', enabled: true, limit: 4, rate: { perHourUsd: 0.5 },
        settings: { plugin: 'acme-cloud', provider: 'vm', maxMachines: 3, runsPerMachine: 4, idleSeconds: 900, 'provider.size': 'large' },
    });
    assert.deepEqual(await audit(), [{ actor_github_user_id: '7', target_github_user_id: 'runner:cloud', action: 'runner_settings_changed' }]);
    // The same settings again change nothing and write no audit entry.
    const again = await h.service.setProviderSettings('cloud', { plugin: 'acme-cloud', provider: 'vm', maxMachines: 3, runsPerMachine: 4, idleSeconds: 900, settings: { size: 'large' } }, actor);
    assert.equal(again.changed, false);
    assert.equal((await audit()).length, 1);
});

test('a live machine started with provider settings its runner no longer has is listed as outdated', async () => {
    const h = await harness({}, [{
        id: 'cloud', kind: 'plugin', enabled: true,
        settings: { plugin: 'acme-cloud', provider: 'vm', maxMachines: 3, 'provider.size': 'large', 'provider.region': 'eu' },
    }]);
    const row = (id: string, state: string, settings: Record<string, string>) => ({
        provisioning_id: id, runner: 'cloud', plugin_id: 'acme-cloud', provider_id: 'vm', mode: 'host', state, machine_id: `m-${id}`,
        settings: JSON.stringify(settings), requested_at: NOW - 3600_000, updated_at: NOW, ...(state === 'destroyed' ? { destroyed_at: NOW } : {}),
    });
    await h.db('runner_provider_machines').insert([
        row('old', 'ready', { size: 'small', region: 'eu' }),
        row('new', 'ready', { region: 'eu', size: 'large' }),
        row('gone', 'destroyed', { size: 'small', region: 'eu' }),
    ]);
    const machines = (await h.service.get('cloud'))?.machines ?? [];
    assert.deepEqual(Object.fromEntries(machines.map(machine => [machine.provisioningId, machine.outdated === true])), { old: true, new: false, gone: false });
});

test('a remote runner gets a definition once, and the connection test reports the outcome', async () => {
    const h = await harness({ testConnection: async runner => ({ ok: runner.id === 'gpu-box', detail: 'probe' }) });
    await h.service.defineRemoteRunner({ id: 'gpu-box', kind: 'remote' });
    await h.service.defineRemoteRunner({ id: 'gpu-box', kind: 'remote' });
    assert.deepEqual(h.stored, [{ id: 'gpu-box', kind: 'remote', settings: {}, enabled: true }]);
    const result = await h.service.testConnection('gpu-box');
    assert.equal(result.ok, true);
    assert.equal(result.detail, 'probe');
    await assert.rejects(h.service.testConnection('nope'), { code: 'RUNNER_NOT_FOUND' });
    assert.equal(enrolledRunnerIdOf({ id: 'a', settings: { PROPR_REMOTE_RUNNER_ID: 'b' } }), 'b');
});

test('an admin-added ephemeral runner is defined with a kind the runtime registry serves', async () => {
    // Ephemerality lives on the enrolment row; the definition drives the same remote runtime.
    // A definition of kind `ephemeral` would fail every launch with "unknown runtime kind".
    const registered = new Set(registeredAgentRuntimes());
    const h = await harness();
    await h.service.defineRemoteRunner({ id: 'one-shot', kind: 'ephemeral' });
    assert.deepEqual(h.stored, [{ id: 'one-shot', kind: 'remote', settings: {}, enabled: true }]);
    assert.ok(registered.has(h.stored[0].kind));

    const pending = await harness();
    await pending.db('runners').insert({ id: 'pending-job', name: 'pending-job', kind: 'ephemeral', state: 'pending', created_at: new Date(NOW), updated_at: new Date(NOW) });
    const listed = (await pending.service.listDefinitions()).definitions.find(def => def.id === 'pending-job');
    assert.equal(listed?.kind, 'remote');
    await pending.service.setLimit('pending-job', 1);
    assert.equal(pending.stored.find(def => def.id === 'pending-job')?.kind, 'remote');
});

test('join instructions carry the token in the command and in the SSH form', () => {
    const join = runnerJoinInstructions('prre_x.secret', '2026-12-13T13:00:00.000Z', 'https://propr.example.com', 'ops@build-1');
    assert.equal(join.command, "propr runner join 'https://propr.example.com' --token 'prre_x.secret' --no-connect && propr runner install");
    assert.match(join.sshCommand, /^ssh ops@build-1 '\/bin\/sh -c /);
    assert.match(runnerJoinInstructions('t', 'e', 'https://x', 'bad target; rm').sshCommand, /^ssh <user@host> /, 'an unsafe target is not interpolated');
    assert.match(runnerJoinInstructions('t', 'e', 'https://x', '-V').sshCommand, /^ssh <user@host> /, 'an SSH option is not a host');
});

const runnerHelpFixture = [
    'if [ "$3" = --help ]; then',
    '    [ -z "${PROPR_RUNNER_TOKEN-}" ] || exit 9',
    '    case "$2" in join) runner_option=--no-connect;; install) runner_option=--system;; *) exit 8;; esac',
    '    printf "Usage: propr runner %s [options]\\n\\nOptions:\\n  %s  description\\n" "$2" "$runner_option"',
    '    exit 0',
    'fi',
].join('\n');

test('printed SSH join works with a non-interactive PATH and never consumes a token on preflight failure', { skip: process.platform === 'win32' }, t => {
    const root = mkdtempSync(joinPath(tmpdir(), 'propr-runner-ssh-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const home = joinPath(root, 'account with spaces');
    const system = joinPath(root, 'system');
    const local = joinPath(home, '.local', 'bin');
    mkdirSync(system);
    mkdirSync(local, { recursive: true });

    // Execute the generated command via a substitute for ssh, not a network connection.
    writeFileSync(joinPath(system, 'ssh'), '#!/bin/sh\n[ "$#" = 2 ] && [ "$1" = ops@build-1 ] || exit 99\nexec /bin/sh -c "$2"\n', { mode: 0o700 });
    const token = "fixture'; $not_expanded";
    const url = "https://propr.example.com/a'b?x=$not_expanded";
    const { sshCommand } = runnerJoinInstructions(token, 'unused', url, 'ops@build-1');
    const execute = () => spawnSync('/bin/sh', ['-c', sshCommand], { encoding: 'utf8', env: { HOME: home, PATH: system } });
    const missing = execute();
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /non-interactive SSH PATH.*nvm/);
    assert.doesNotMatch(missing.stderr, /fixture/);

    writeFileSync(joinPath(system, 'propr'), '#!/bin/sh\nprintf "unsupported runner\\n" >&2\nexit 2\n', { mode: 0o700 });
    const obsolete = execute();
    assert.equal(obsolete.status, 1);
    assert.match(obsolete.stderr, /Update propr-cli/);
    assert.doesNotMatch(obsolete.stderr, /fixture|unsupported runner/);

    writeFileSync(joinPath(local, 'propr'), [
        '#!/bin/sh',
        runnerHelpFixture,
        'case "$2" in',
        'join) [ "$#" = 4 ] && [ "$4" = --no-connect ] || exit 5; printf "join url=%s env=%s\\n" "$3" "$PROPR_RUNNER_TOKEN";;',
        'install) [ "$#" = 2 ] && [ -z "${PROPR_RUNNER_TOKEN-}" ] || exit 6; printf "installed\\n";;',
        'esac',
    ].join('\n'), { mode: 0o700 });
    const installed = execute();
    assert.equal(installed.status, 0, installed.stderr);
    assert.equal(installed.stdout, `join url=${url} env=${token}\ninstalled\n`);
});

test('printed SSH join falls back to the original PATH when the personal CLI is stale', { skip: process.platform === 'win32' }, t => {
    const root = mkdtempSync(joinPath(tmpdir(), 'propr-runner-ssh-fallback-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const home = joinPath(root, 'account with spaces');
    const system = joinPath(root, 'system with spaces');
    const local = joinPath(home, '.local', 'bin');
    mkdirSync(system);
    mkdirSync(local, { recursive: true });
    writeFileSync(joinPath(system, 'ssh'), '#!/bin/sh\n[ "$#" = 2 ] && [ "$1" = ops@build-1 ] || exit 99\nexec /bin/sh -c "$2"\n', { mode: 0o700 });
    writeFileSync(joinPath(system, 'propr'), [
        '#!/bin/sh',
        '[ "$1" = runner ] && [ "$(command -v node)" = "$FIXTURE_NODE" ] || exit 7',
        runnerHelpFixture,
        'case "$2" in',
        'join) [ "$#" = 4 ] && [ "$4" = --no-connect ] && [ "$PROPR_RUNNER_TOKEN" = "$FIXTURE_TOKEN" ] || exit 5; printf "system joined\\n";;',
        'install) [ "$#" = 2 ] && [ -z "${PROPR_RUNNER_TOKEN-}" ] || exit 6; printf "system installed\\n";;',
        '*) exit 8;;',
        'esac',
    ].join('\n'), { mode: 0o700 });
    const node = joinPath(system, 'node');
    writeFileSync(node, '#!/bin/sh\nexit 0\n', { mode: 0o700 });
    writeFileSync(joinPath(local, 'node'), '#!/bin/sh\nexit 0\n', { mode: 0o700 });
    const token = "fixture'; $not_expanded";
    const { sshCommand } = runnerJoinInstructions(token, 'unused', 'https://propr.example.com', 'ops@build-1');
    const execute = () => spawnSync('/bin/sh', ['-c', sshCommand], {
        encoding: 'utf8',
        env: { HOME: home, PATH: system, FIXTURE_NODE: node, FIXTURE_TOKEN: token, PROPR_RUNNER_TOKEN: 'stale-env-token' },
    });
    const joinOnly = [
        'if [ "$2" = join ]; then',
        '    printf "Usage: propr runner join [options] [instance-url]\\n\\nOptions:\\n  --no-connect       Do not connect\\n"',
        'else printf "Usage: propr runner [options] [command]\\n\\nCommands:\\n  join [options] [instance-url]\\n  help [command]\\n"; fi',
    ].join('\n');
    const staleCases = {
        // Commander exits 0 and prints generic help for an unknown subcommand.
        'no runner command': 'printf "Usage: propr [options]\\n\\nOptions:\\n  --system  An unrelated top-level option\\n"',
        'join only': joinOnly,
        'similar but incompatible flag': 'printf "Usage: propr runner %s [options]\\n\\nOptions:\\n  --no-connect-later  Different option\\n" "$2"',
        'help errors after printing the expected text': 'printf "Usage: propr runner join [options]\\n\\nOptions:\\n  --no-connect  Do not connect\\n"; exit 2',
    };
    function writeStale(help: string): void {
        writeFileSync(joinPath(local, 'propr'), [
            '#!/bin/sh', 'if [ "$3" = --help ]; then', '[ -z "${PROPR_RUNNER_TOKEN-}" ] || exit 9', help,
            'exit 0; fi', 'printf "personal CLI unexpectedly invoked\\n"; exit 2',
        ].join('\n'), { mode: 0o700 });
    }
    for (const [description, help] of Object.entries(staleCases)) {
        writeStale(help);
        const installed = execute();
        assert.equal(installed.status, 0, `${description}: ${installed.stderr}`);
        assert.equal(installed.stdout, 'system joined\nsystem installed\n', description);
        assert.doesNotMatch(installed.stderr, /fixture|stale-env-token|personal CLI/);
    }
    rmSync(joinPath(system, 'propr'));
    writeStale(joinOnly);
    const incompatible = execute();
    assert.equal(incompatible.status, 1);
    assert.equal(incompatible.stdout, '', 'do not attempt join or disclose probe help if install is unavailable');
    assert.match(incompatible.stderr, /Update propr-cli/);
    assert.doesNotMatch(incompatible.stderr, /fixture|stale-env-token|--no-connect/);
});

test('load samples are aggregated per runner and published at most once per throttle window', async () => {
    resetRunnerLoad();
    const published: RunnerUpdatePayload[] = [];
    const restore = setRunnerEventSinks({ publish: async payload => { published.push(payload); } });
    try {
        noteRunnerResources('gpu-box', { cpus: 8, memoryBytes: 16 * 2 ** 30 });
        assert.equal(recordRunnerLoadSample('gpu-box', 'run-1', { atMs: 0, cpuSeconds: 0, memoryBytes: 100 }, NOW), true);
        assert.equal(recordRunnerLoadSample('gpu-box', 'run-1', { atMs: 2000, cpuSeconds: 3, memoryBytes: 200 }, NOW + 1000), false, 'throttled');
        recordRunnerLoadSample('gpu-box', 'run-2', { atMs: 0, cpuSeconds: 0, memoryBytes: 50 }, NOW + 2000);
        const load = runnerLoad('gpu-box', NOW + 2000)!;
        assert.equal(load.cpuCores, 1.5);
        assert.equal(load.memoryBytes, 250);
        assert.equal(load.cpuTotal, 8);
        assert.equal(recordRunnerLoadSample('gpu-box', 'run-1', { atMs: 4000, cpuSeconds: 5, memoryBytes: 200 }, NOW + RUNNER_LOAD_THROTTLE_MS + 1), true);
        forgetRunnerRun('gpu-box', 'run-1', NOW + RUNNER_LOAD_THROTTLE_MS + 2);
        await new Promise(resolve => setImmediate(resolve));
        assert.deepEqual(published.map(frame => [frame.change, frame.runnerId]), [['load', 'gpu-box'], ['load', 'gpu-box']]);
    } finally {
        restore();
        resetRunnerLoad();
    }
});

test('dependents are the enabled agents listing a runner; a spill wait reads in minutes and seconds', () => {
    const dependents = runnerDependentsOf([
        { alias: 'a', enabled: true, runtime: ['gpu-box', 'docker'] }, { alias: 'b', enabled: true }, { alias: 'c', enabled: false, runtime: 'gpu-box' },
    ], {});
    assert.deepEqual(Object.fromEntries(dependents), { 'gpu-box': ['a'], docker: ['a', 'b'] });
    assert.equal(formatSpillWait(45_000), '45s');
    assert.equal(formatSpillWait(90_000), '1m 30s');
    assert.equal(formatSpillWait(2 * 3600_000 + 5 * 60_000), '2h 5m');
});

test('changing provider settings does not overwrite an overlapping unrelated limit edit', async () => {
    let entered!: () => void;
    let proceed!: () => void;
    const pluginEntered = new Promise<void>(resolve => { entered = resolve; });
    const resumePlugin = new Promise<void>(resolve => { proceed = resolve; });
    const h = await harness({
        pluginManifests: async () => { entered(); await resumePlugin; return [manifest()]; },
    }, [
        { id: 'cloud', kind: 'plugin', enabled: true, settings: { plugin: 'acme-cloud', provider: 'vm', maxMachines: 2, 'provider.size': 'small' } },
        { id: 'gpu-box', kind: 'remote', enabled: true, limit: 2, settings: {} },
    ]);
    const update = h.service.setProviderSettings('cloud', { maxMachines: 2, settings: { size: 'large' } });
    await pluginEntered;
    await h.service.setLimit('gpu-box', 4);
    assert.equal(h.stored.find(x => x.id === 'gpu-box')?.limit, 4);
    proceed();
    await update;
    assert.equal(h.stored.find(x => x.id === 'cloud')?.settings['provider.size'], 'large');
    assert.equal(h.stored.find(x => x.id === 'gpu-box')?.limit, 4);
});

test('transaction preserves another writer’s limit and refuses removed or changed provider settings', async t => {
    const { mutateAgentRunnerDefinitions } = await import('../src/agents/runtime/agentRunnerStore.js');
    const { db: defaultDb } = await import('../src/db/connection.js');
    t.after(() => defaultDb.destroy());
    const configDb = await database();
    await configDb.schema.createTable('system_configs', table => {
        table.string('key').primary(); table.json('value').notNullable();
        table.timestamp('created_at').notNullable(); table.timestamp('updated_at').notNullable();
    });
    const demo: AgentRunnerDefinition = { id: 'cloud', kind: 'plugin', enabled: true, settings: { plugin: 'acme-cloud', provider: 'vm', maxMachines: 2, 'provider.size': 'small' } };
    const readDefinitions = async (): Promise<AgentRunnerDefinition[]> => {
        const row = await configDb('system_configs').where({ key: 'agent_runners' }).first('value');
        return row ? JSON.parse(row.value) : [];
    };
    const mutateDefinitions: NonNullable<RunnerStatusDeps['mutateDefinitions']> = edit => mutateAgentRunnerDefinitions(configDb, edit);
    const second = await harness({ readDefinitions, mutateDefinitions });
    for (const result of ['limit', 'same', 'removed', 'changed'] as const) {
        await mutateDefinitions(rows => {
            rows.splice(0, rows.length, demo, { id: 'gpu-box', kind: 'remote', enabled: true, limit: 2, settings: {} });
            return { value: null, changed: true };
        });
        let entered!: () => void;
        let proceed!: () => void;
        const pluginEntered = new Promise<void>(resolve => { entered = resolve; });
        const resumePlugin = new Promise<void>(resolve => { proceed = resolve; });
        const first = await harness({
            readDefinitions, mutateDefinitions,
            pluginManifests: async () => { entered(); await resumePlugin; return [manifest()]; },
        });
        const edit = { maxMachines: 2, settings: { size: 'large' } };
        const pending = first.service.setProviderSettings('cloud', edit);
        const wanted = result === 'removed' ? assert.rejects(pending, { code: 'RUNNER_NOT_FOUND' })
            : result === 'changed' ? assert.rejects(pending, { code: 'RUNNER_SETTINGS_CONFLICT' }) : pending;
        await Promise.race([pluginEntered, pending.then(() => { throw new Error('settings edit unexpectedly completed before manifest read'); })]);
        try {
            if (result === 'limit') {
                await second.service.setLimit('gpu-box', 4);
                await second.service.setLimit('cloud', 5);
            } else if (result === 'removed') {
                await mutateDefinitions(rows => { rows.splice(0, 1); return { value: null, changed: true }; });
            } else {
                await second.service.setProviderSettings('cloud', result === 'same' ? edit : { ...edit, settings: { size: 'medium' } });
            }
        } finally { proceed(); }
        const completed = await wanted;
        const rows = await readDefinitions();
        if (result === 'limit') {
            assert.equal(rows.find(r => r.id === 'gpu-box')?.limit, 4);
            assert.equal(rows.find(r => r.id === 'cloud')?.limit, 5);
            assert.equal(rows.find(r => r.id === 'cloud')?.settings['provider.size'], 'large');
        } else if (result === 'removed') {
            assert.equal(rows.some(r => r.id === 'cloud'), false);
        } else if (result === 'changed') {
            assert.equal(rows.find(r => r.id === 'cloud')?.settings['provider.size'], 'medium');
        } else {
            assert.equal(completed?.changed, false);
        }
    }
});
