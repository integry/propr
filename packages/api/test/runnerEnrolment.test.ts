import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes, sign, verify, createPublicKey, type KeyObject } from 'node:crypto';
import { after, afterEach, beforeEach, describe, test } from 'node:test';
import type { Request, Response } from 'express';
import knex, { type Knex } from 'knex';
import {
    closeConnection, registerRunnerConnection, RemoteRunnerService, signWithRunnerHostKey,
    runnerConnectionCount, type RemoteRunnerError
} from '@propr/core';
import { up as createInstanceMemberTables } from '../../core/src/db/migrations/20260730000000_create_instance_members.js';
import { up as createRunnerTables } from '../../core/src/db/migrations/20261207000000_create_runners.js';
import { requireManageMembers } from '../permissionGuards.js';
import { createRunnerRouteEntries } from '../runnerRouteRegistry.js';
import { createRunnerRoutes } from '../routes/runnerRoutes.js';
import { ROUTE_DOCS } from '../openapi/routeDocs.js';
import { listRegisteredRoutes } from '../openapi/registeredRoutes.js';
import { INSTANCE_PERMISSIONS, requirePermission } from '../authorization.js';
import type { GitHubUser } from '../authTypes.js';

after(async () => closeConnection());

const admin: GitHubUser = {
    id: '100',
    login: 'owner',
    username: 'owner',
    displayName: 'Owner',
    email: null,
    avatarUrl: null,
    accessToken: 'test-token'
};

const environment = { PROPR_CREDENTIAL_ENCRYPTION_KEY: 'runner-enrolment-test-root' } as NodeJS.ProcessEnv;

let database: Knex;
let clock: number;
let fenced: string[];
let service: RemoteRunnerService;

function runnerKeys(): { publicKey: string; privateKey: KeyObject } {
    const pair = generateKeyPairSync('ed25519');
    return { publicKey: String(pair.publicKey.export({ type: 'spki', format: 'pem' })), privateKey: pair.privateKey };
}

function connectionAttempt(runnerId: string, keys: { publicKey: string; privateKey: KeyObject }) {
    const challenge = randomBytes(32);
    return { runnerId, publicKey: keys.publicKey, challenge, signature: sign(null, challenge, keys.privateKey) };
}

async function auditActions(): Promise<string[]> {
    const rows = await database('instance_role_audit').select('action').orderBy('id', 'asc');
    return rows.map(row => row.action as string);
}

async function refusedWith(promise: Promise<unknown>, code: string): Promise<void> {
    await assert.rejects(promise, (error: RemoteRunnerError) => {
        assert.equal(error.code, code);
        return true;
    });
}

beforeEach(async () => {
    database = knex({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
    await createInstanceMemberTables(database);
    await createRunnerTables(database);
    clock = Date.parse('2026-12-07T12:00:00.000Z');
    fenced = [];
    service = new RemoteRunnerService({
        database,
        environment,
        now: () => clock,
        fenceHolders: async runnerId => { fenced.push(runnerId); return 2; }
    });
});

afterEach(async () => {
    await database.destroy();
});

describe('runner enrolment', () => {
    test('creating a runner returns a one-time token; enrolment stores the key and returns the host key and runner id', async () => {
        const { runner, enrolment } = await service.createRunner(admin, { name: 'Build box', id: 'build-box', labels: ['gpu', 'region:eu'] });
        assert.equal(runner.state, 'pending');
        assert.equal(runner.id, 'build-box');
        assert.deepEqual(runner.labels, ['gpu', 'region:eu']);
        assert.match(enrolment.token, /^prre_build-box\./);
        assert.equal(enrolment.expiresAt, '2026-12-07T13:00:00.000Z');
        assert.equal(runner.enrolmentTokenExpiresAt, enrolment.expiresAt);
        // Only the hash of the token is stored.
        const stored = await database('runners').where({ id: 'build-box' }).first();
        assert.notEqual(stored.enrolment_token_hash, enrolment.token);
        assert.equal(JSON.stringify(await service.listRunners()).includes(enrolment.token), false);

        const keys = runnerKeys();
        const result = await service.enrol({ token: enrolment.token, publicKey: keys.publicKey });
        assert.equal(result.runnerId, 'build-box');
        assert.match(result.hostKey, /^-----BEGIN PUBLIC KEY-----/);
        assert.match(result.hostKeyFingerprint, /^SHA256:/);
        assert.equal(createPublicKey(result.hostKey).asymmetricKeyType, 'ed25519');

        const enrolled = await service.getRunner('build-box');
        assert.equal(enrolled?.state, 'active');
        assert.match(enrolled?.publicKeyFingerprint ?? '', /^SHA256:/);
        assert.equal(enrolled?.enrolmentTokenExpiresAt, null);
        assert.equal(enrolled?.enrolledAt, '2026-12-07T12:00:00.000Z');

        // The host key is stable, and the instance can prove it holds its private key.
        const again = await service.createRunner(admin, { name: 'Second' });
        const second = await service.enrol({ token: again.enrolment.token, publicKey: runnerKeys().publicKey });
        assert.equal(second.hostKey, result.hostKey);
        const challenge = randomBytes(32);
        const signature = await signWithRunnerHostKey(database, challenge, environment);
        assert.equal(verify(null, challenge, createPublicKey(result.hostKey), Buffer.from(signature, 'base64')), true);

        assert.deepEqual(await auditActions(), ['runner_created', 'runner_enrolled', 'runner_created', 'runner_enrolled']);
    });

    test('a reused token is refused and does not replace the enrolled key', async () => {
        const { enrolment } = await service.createRunner(admin, { name: 'Reuse', id: 'reuse' });
        const first = runnerKeys();
        await service.enrol({ token: enrolment.token, publicKey: first.publicKey });
        await refusedWith(service.enrol({ token: enrolment.token, publicKey: runnerKeys().publicKey }), 'ENROLMENT_TOKEN_INVALID');
        // The original key still authenticates.
        await service.authenticateConnection(connectionAttempt('reuse', first));
    });

    test('an expired token is refused, and a rotated token replaces the previous one', async () => {
        const { enrolment } = await service.createRunner(admin, { name: 'Expiry', id: 'expiry' });
        clock += 60 * 60 * 1000;
        await refusedWith(service.enrol({ token: enrolment.token, publicKey: runnerKeys().publicKey }), 'ENROLMENT_TOKEN_EXPIRED');
        assert.equal((await service.getRunner('expiry'))?.state, 'pending');

        const rotated = await service.rotateEnrolmentToken(admin, 'expiry', { tokenTtlMs: 5 * 60 * 1000 });
        assert.notEqual(rotated.enrolment.token, enrolment.token);
        await refusedWith(service.enrol({ token: enrolment.token, publicKey: runnerKeys().publicKey }), 'ENROLMENT_TOKEN_INVALID');
        const result = await service.enrol({ token: rotated.enrolment.token, publicKey: runnerKeys().publicKey });
        assert.equal(result.runnerId, 'expiry');
        await refusedWith(service.rotateEnrolmentToken(admin, 'expiry'), 'RUNNER_ALREADY_ENROLLED');
    });

    test('an existing host key that the current credential root cannot unseal refuses enrolment and keeps the token', async () => {
        // The instance already holds a host key sealed under the original root.
        const first = await service.createRunner(admin, { name: 'Earlier', id: 'earlier' });
        const pinned = await service.enrol({ token: first.enrolment.token, publicKey: runnerKeys().publicKey });
        const { enrolment } = await service.createRunner(admin, { name: 'After restart', id: 'after-restart' });

        for (const restarted of [
            { PROPR_CREDENTIAL_ENCRYPTION_KEY: 'a-different-root' } as NodeJS.ProcessEnv,
            {} as NodeJS.ProcessEnv
        ]) {
            const broken = new RemoteRunnerService({ database, environment: restarted, now: () => clock });
            await assert.rejects(broken.enrol({ token: enrolment.token, publicKey: runnerKeys().publicKey }), /runner host key/);
            const runner = await service.getRunner('after-restart');
            assert.equal(runner?.state, 'pending');
            assert.equal(runner?.publicKeyFingerprint, null);
            assert.equal(runner?.enrolmentTokenExpiresAt, enrolment.expiresAt);
        }

        // A host private key that no longer matches the stored public key is refused too.
        const original = await database('runner_host_keys').where({ id: 'instance' }).first();
        await database('runner_host_keys').where({ id: 'instance' }).update({ public_key: runnerKeys().publicKey.trim() });
        await assert.rejects(service.enrol({ token: enrolment.token, publicKey: runnerKeys().publicKey }), /does not match/);
        assert.equal((await service.getRunner('after-restart'))?.state, 'pending');
        await database('runner_host_keys').where({ id: 'instance' }).update({ public_key: original.public_key });

        // With the original root restored the same token still enrols, against the same host key.
        const result = await service.enrol({ token: enrolment.token, publicKey: runnerKeys().publicKey });
        assert.equal(result.hostKey, pinned.hostKey);
        assert.deepEqual(await auditActions(), ['runner_created', 'runner_enrolled', 'runner_created', 'runner_enrolled']);
    });

    test('malformed and forged tokens and non-Ed25519 keys are refused', async () => {
        const { enrolment } = await service.createRunner(admin, { name: 'Forged', id: 'forged' });
        const keys = runnerKeys();
        await refusedWith(service.enrol({ token: 'not-a-token', publicKey: keys.publicKey }), 'ENROLMENT_TOKEN_INVALID');
        await refusedWith(service.enrol({ token: `${enrolment.token}x`, publicKey: keys.publicKey }), 'ENROLMENT_TOKEN_INVALID');
        await refusedWith(service.enrol({ token: enrolment.token.replace('forged', 'other'), publicKey: keys.publicKey }), 'ENROLMENT_TOKEN_INVALID');
        const rsa = String(generateKeyPairSync('rsa', { modulusLength: 2048 }).publicKey.export({ type: 'spki', format: 'pem' }));
        await refusedWith(service.enrol({ token: enrolment.token, publicKey: rsa }), 'INVALID_RUNNER_PUBLIC_KEY');
        // None of these consumed the token.
        assert.equal((await service.enrol({ token: enrolment.token, publicKey: keys.publicKey })).runnerId, 'forged');
    });

    test('after enrolment a connection for that runner id with any other key is refused', async () => {
        const { enrolment } = await service.createRunner(admin, { name: 'Pinned', id: 'pinned' });
        const keys = runnerKeys();
        await service.enrol({ token: enrolment.token, publicKey: keys.publicKey });

        const accepted = await service.authenticateConnection(connectionAttempt('pinned', keys));
        assert.equal(accepted.id, 'pinned');

        const other = runnerKeys();
        await refusedWith(service.authenticateConnection(connectionAttempt('pinned', other)), 'RUNNER_CONNECTION_REFUSED');
        // The enrolled key presented without its private key is refused too.
        await refusedWith(service.authenticateConnection({ ...connectionAttempt('pinned', other), publicKey: keys.publicKey }), 'RUNNER_CONNECTION_REFUSED');
        await refusedWith(service.authenticateConnection(connectionAttempt('unknown', keys)), 'RUNNER_CONNECTION_REFUSED');

        await service.recordConnected('pinned', { capacity: { cpus: 8, running: 0 } });
        const seen = await service.getRunner('pinned');
        assert.deepEqual(seen?.reportedCapacity, { cpus: 8, running: 0 });
        assert.equal(seen?.lastSeenAt, '2026-12-07T12:00:00.000Z');
        await service.recordDisconnected('pinned');
        assert.deepEqual(await auditActions(), ['runner_created', 'runner_enrolled', 'runner_connected', 'runner_disconnected']);
    });

    test('a pending runner cannot connect', async () => {
        await service.createRunner(admin, { name: 'Waiting', id: 'waiting' });
        await refusedWith(service.authenticateConnection(connectionAttempt('waiting', runnerKeys())), 'RUNNER_CONNECTION_REFUSED');
    });
});

describe('runner revocation', () => {
    test('revoking a runner closes its connection, refuses reconnects and fences its holders', async () => {
        const { enrolment } = await service.createRunner(admin, { name: 'Revoked', id: 'revoked' });
        const keys = runnerKeys();
        await service.enrol({ token: enrolment.token, publicKey: keys.publicKey });
        await service.authenticateConnection(connectionAttempt('revoked', keys));
        const closed: string[] = [];
        registerRunnerConnection('revoked', reason => { closed.push(reason); });

        const revocation = await service.revokeRunner(admin, 'revoked');
        assert.equal(revocation.runner.state, 'revoked');
        assert.equal(revocation.runner.revokedAt, '2026-12-07T12:00:00.000Z');
        assert.equal(revocation.closedConnections, 1);
        assert.deepEqual(closed, ['Runner revoked']);
        assert.equal(runnerConnectionCount('revoked'), 0);
        assert.equal(revocation.fencedHolders, 2);
        assert.deepEqual(fenced, ['revoked']);

        await refusedWith(service.authenticateConnection(connectionAttempt('revoked', keys)), 'RUNNER_CONNECTION_REFUSED');
        await refusedWith(service.recordConnected('revoked'), 'RUNNER_CONNECTION_REFUSED');
        await refusedWith(service.rotateEnrolmentToken(admin, 'revoked'), 'RUNNER_REVOKED');

        // Revoking again fences again (a retry after a failed fence) without a second audit entry.
        await service.revokeRunner(admin, 'revoked');
        assert.deepEqual(fenced, ['revoked', 'revoked']);
        const audit = await database('instance_role_audit').where({ action: 'runner_revoked' });
        assert.equal(audit.length, 1);
        assert.equal(audit[0].actor_github_user_id, admin.id);
        assert.equal(audit[0].target_github_user_id, 'runner:revoked');
    });

    test('a revoked pending runner cannot enrol with its outstanding token', async () => {
        const { enrolment } = await service.createRunner(admin, { name: 'Never', id: 'never' });
        await service.revokeRunner(admin, 'never');
        await refusedWith(service.enrol({ token: enrolment.token, publicKey: runnerKeys().publicKey }), 'ENROLMENT_TOKEN_INVALID');
    });

    test('a failed fence leaves the runner revoked and reports the failure', async () => {
        const failing = new RemoteRunnerService({
            database, environment, now: () => clock,
            fenceHolders: async () => { throw new Error('Redis unavailable'); }
        });
        const { enrolment } = await failing.createRunner(admin, { name: 'Fence', id: 'fence' });
        await failing.enrol({ token: enrolment.token, publicKey: runnerKeys().publicKey });
        await refusedWith(failing.revokeRunner(admin, 'fence'), 'RUNNER_FENCE_FAILED');
        assert.equal((await failing.getRunner('fence'))?.state, 'revoked');
        // Deletion of an enrolled runner revokes (and fences) first.
        await refusedWith(failing.deleteRunner(admin, 'fence'), 'RUNNER_FENCE_FAILED');
    });

    test('deleting an enrolled runner revokes and fences it first', async () => {
        const { enrolment } = await service.createRunner(admin, { name: 'Gone', id: 'gone' });
        await service.enrol({ token: enrolment.token, publicKey: runnerKeys().publicKey });
        await service.deleteRunner(admin, 'gone');
        assert.equal(await service.getRunner('gone'), null);
        assert.deepEqual(fenced, ['gone']);
        assert.deepEqual(await auditActions(), ['runner_created', 'runner_enrolled', 'runner_revoked', 'runner_deleted']);
        await refusedWith(service.deleteRunner(admin, 'gone'), 'RUNNER_NOT_FOUND');
    });

    test('deleting a pending runner removes it without fencing and its token stops working', async () => {
        const { enrolment } = await service.createRunner(admin, { name: 'Unused', id: 'unused' });
        await service.deleteRunner(admin, 'unused');
        assert.equal(await service.getRunner('unused'), null);
        assert.deepEqual(fenced, []);
        assert.deepEqual(await auditActions(), ['runner_created', 'runner_deleted']);
        await refusedWith(service.enrol({ token: enrolment.token, publicKey: runnerKeys().publicKey }), 'ENROLMENT_TOKEN_INVALID');
    });

    test('an enrolment that commits after deletion reads the pending row is revoked and fenced before the row goes', async () => {
        const { enrolment } = await service.createRunner(admin, { name: 'Racing', id: 'racing' });
        const keys = runnerKeys();
        // A second service on the same database plays the concurrent enrolment:
        // it enrols between deletion's read of the pending row and its delete,
        // which is what a read-committed database allows.
        const enroller = new RemoteRunnerService({ database, environment, now: () => clock });
        const original = (service as unknown as { row: (trx: Knex, id: string) => Promise<unknown> }).row.bind(service);
        let raced = false;
        (service as unknown as { row: (trx: Knex, id: string) => Promise<unknown> }).row = async (trx, id) => {
            const snapshot = await original(trx, id);
            if (!raced) {
                raced = true;
                // Apply the enrolment's committed effect inside deletion's
                // window, then hand deletion its stale pending snapshot.
                await trx('runners').where({ id, state: 'pending' }).update({
                    public_key: keys.publicKey,
                    public_key_fingerprint: 'racing-fingerprint',
                    state: 'active',
                    enrolment_token_hash: null,
                    enrolment_token_expires_at: null,
                    enrolled_at: new Date(clock).toISOString()
                });
            }
            return snapshot;
        };
        await service.deleteRunner(admin, 'racing');
        assert.equal(raced, true);
        assert.equal(await service.getRunner('racing'), null);
        assert.deepEqual(fenced, ['racing']);
        assert.deepEqual(await auditActions(), ['runner_created', 'runner_revoked', 'runner_deleted']);
        await refusedWith(enroller.enrol({ token: enrolment.token, publicKey: keys.publicKey }), 'ENROLMENT_TOKEN_INVALID');
    });

    test('a pending runner that enrolled under a racing deletion stays revoked when fencing fails', async () => {
        const failing = new RemoteRunnerService({
            database, environment, now: () => clock,
            fenceHolders: async () => { throw new Error('Redis unavailable'); }
        });
        await failing.createRunner(admin, { name: 'Kept', id: 'kept' });
        const keys = runnerKeys();
        const original = (failing as unknown as { row: (trx: Knex, id: string) => Promise<unknown> }).row.bind(failing);
        let raced = false;
        (failing as unknown as { row: (trx: Knex, id: string) => Promise<unknown> }).row = async (trx, id) => {
            const snapshot = await original(trx, id);
            if (!raced) {
                raced = true;
                await trx('runners').where({ id, state: 'pending' }).update({
                    public_key: keys.publicKey, state: 'active', enrolment_token_hash: null, enrolment_token_expires_at: null
                });
            }
            return snapshot;
        };
        await refusedWith(failing.deleteRunner(admin, 'kept'), 'RUNNER_FENCE_FAILED');
        assert.equal((await failing.getRunner('kept'))?.state, 'revoked');
    });
});

describe('provisioned runners', () => {
    test('core mints an enrolment token for a runner it is about to provision without the admin route', async () => {
        const { runner, enrolment } = await service.provisionRunner({
            name: 'cloud-1', providerPlugin: 'acme-cloud', providerMachineId: 'machine-42', labels: ['ephemeral']
        });
        assert.equal(runner.state, 'pending');
        assert.equal(runner.providerPlugin, 'acme-cloud');
        assert.equal(runner.providerMachineId, 'machine-42');
        assert.equal(runner.createdByUserId, null);
        const reminted = await service.mintEnrolmentToken(runner.id);
        await refusedWith(service.enrol({ token: enrolment.token, publicKey: runnerKeys().publicKey }), 'ENROLMENT_TOKEN_INVALID');
        assert.equal((await service.enrol({ token: reminted.enrolment.token, publicKey: runnerKeys().publicKey })).runnerId, runner.id);
        const audit = await database('instance_role_audit').select('actor_github_user_id', 'action').orderBy('id', 'asc');
        assert.deepEqual(audit, [
            { actor_github_user_id: 'system', action: 'runner_provisioned' },
            { actor_github_user_id: 'system', action: 'runner_enrolment_token_minted' },
            { actor_github_user_id: `runner:${runner.id}`, action: 'runner_enrolled' },
        ]);
    });
});

describe('enrolment token minting races', () => {
    type RowReader = { row: (trx: Knex, id: string) => Promise<unknown> };

    /** Apply `effect` right after the first read of the runner, handing back the stale snapshot (read committed). */
    function raceAfterFirstRead(target: RemoteRunnerService, effect: (trx: Knex, id: string) => Promise<unknown>): () => boolean {
        const reader = target as unknown as RowReader;
        const original = reader.row.bind(target);
        let raced = false;
        reader.row = async (trx, id) => {
            const snapshot = await original(trx, id);
            if (!raced) {
                raced = true;
                await effect(trx, id);
            }
            return snapshot;
        };
        return () => raced;
    }

    test('a rotation that loses the race to an enrolment returns no token and writes none', async () => {
        await service.createRunner(admin, { name: 'Rotating', id: 'rotating' });
        const before = await database('runners').where({ id: 'rotating' }).first();
        const keys = runnerKeys();
        const raced = raceAfterFirstRead(service, (trx, id) => trx('runners').where({ id, state: 'pending' }).update({
            public_key: keys.publicKey,
            public_key_fingerprint: 'rotating-fingerprint',
            state: 'active',
            enrolment_token_hash: null,
            enrolment_token_expires_at: null,
            enrolled_at: new Date(clock).toISOString()
        }));
        await refusedWith(service.rotateEnrolmentToken(admin, 'rotating'), 'RUNNER_ALREADY_ENROLLED');
        assert.equal(raced(), true);
        // The refused rotation rolls back with the simulated enrolment that ran
        // inside its transaction; what matters is that it wrote no new token.
        const row = await database('runners').where({ id: 'rotating' }).first();
        assert.equal(row.enrolment_token_hash, before.enrolment_token_hash);
        assert.equal(row.enrolment_token_expires_at, before.enrolment_token_expires_at);
        assert.deepEqual(await auditActions(), ['runner_created']);
    });

    test('a core mint that loses the race to a revocation returns no token and writes none', async () => {
        const { runner } = await service.provisionRunner({ name: 'cloud-race', providerPlugin: 'acme-cloud' });
        const before = await database('runners').where({ id: runner.id }).first();
        const raced = raceAfterFirstRead(service, (trx, id) => trx('runners').where({ id }).update({
            state: 'revoked',
            enrolment_token_hash: null,
            enrolment_token_expires_at: null,
            revoked_at: new Date(clock).toISOString()
        }));
        await refusedWith(service.mintEnrolmentToken(runner.id), 'RUNNER_REVOKED');
        assert.equal(raced(), true);
        const row = await database('runners').where({ id: runner.id }).first();
        assert.equal(row.enrolment_token_hash, before.enrolment_token_hash);
        assert.equal(row.enrolment_token_expires_at, before.enrolment_token_expires_at);
        assert.deepEqual(await auditActions(), ['runner_provisioned']);
    });
});

describe('runner validation', () => {
    test('refuses built-in ids, duplicates and invalid labels', async () => {
        await refusedWith(service.createRunner(admin, { name: 'Docker', id: 'docker' }), 'INVALID_RUNNER_ID');
        await refusedWith(service.createRunner(admin, { name: '' }), 'INVALID_RUNNER_NAME');
        await refusedWith(service.createRunner(admin, { name: 'Bad labels', labels: ['has space'] }), 'INVALID_RUNNER_LABELS');
        await refusedWith(service.createRunner(admin, { name: 'Long', tokenTtlMs: 7 * 24 * 60 * 60 * 1000 }), 'INVALID_ENROLMENT_TOKEN_TTL');
        await service.createRunner(admin, { name: 'One', id: 'one' });
        await refusedWith(service.createRunner(admin, { name: 'One again', id: 'one' }), 'RUNNER_EXISTS');
        await refusedWith(service.createRunner(admin, { name: 'One' }), 'RUNNER_EXISTS');
    });
});

function responseRecorder() {
    const record: { status: number; body?: unknown; ended: boolean } = { status: 200, ended: false };
    const response = {
        status(code: number) { record.status = code; return response; },
        json(body: unknown) { record.body = body; return response; },
        end() { record.ended = true; return response; }
    } as unknown as Response;
    return { response, record };
}

describe('runner routes', () => {
    test('every runner management route requires the administrator member-management permission and is documented', () => {
        const entries = createRunnerRouteEntries(createRunnerRoutes({ database, service }));
        assert.deepEqual(entries.map(([method, path]) => `${method.toUpperCase()} ${path}`), [
            'GET /api/admin/runners',
            'POST /api/admin/runners',
            'POST /api/admin/runners/:runnerId/enrolment-token',
            'POST /api/admin/runners/:runnerId/revoke',
            'DELETE /api/admin/runners/:runnerId',
        ]);
        for (const [method, path, guard] of entries) {
            assert.equal(guard, requireManageMembers, `${method} ${path}`);
            assert.ok(ROUTE_DOCS[`${method.toUpperCase()} ${path}`], `${method} ${path} is documented`);
        }
        const registered = listRegisteredRoutes();
        for (const [method, path] of entries) {
            const route = registered.find(entry => entry.method === method && entry.path === path);
            assert.equal(route?.permission, 'instance.manage_members');
        }
        const enrol = registered.find(entry => entry.path === '/api/runners/enrol');
        assert.equal(enrol?.auth, 'public');
        assert.ok(ROUTE_DOCS['POST /api/runners/enrol']);
    });

    test('a member without administrator permissions is refused', async () => {
        const { response, record } = responseRecorder();
        let reached = false;
        const guard = requirePermission('instance.manage_members');
        await guard({ user: { ...admin, id: '200' }, authorization: { role: 'member', permissions: [], source: 'local' } } as unknown as Request, response, () => { reached = true; });
        assert.equal(reached, false);
        assert.equal(record.status, 403);
        const { record: adminRecord, response: adminResponse } = responseRecorder();
        await guard({ user: admin, authorization: { role: 'admin', permissions: [...INSTANCE_PERMISSIONS], source: 'local' } } as unknown as Request, adminResponse, () => { reached = true; });
        assert.equal(reached, true);
        assert.equal(adminRecord.status, 200);
    });

    test('create, list, rotate, enrol, revoke and delete through the handlers', async () => {
        const routes = createRunnerRoutes({ database, service });
        const created = responseRecorder();
        await routes.create({ user: admin, body: { name: 'Route runner', id: 'route-runner', expiresInSeconds: 600 } } as unknown as Request, created.response);
        assert.equal(created.record.status, 201);
        const { enrolment } = created.record.body as { enrolment: { token: string; expiresAt: string } };
        assert.equal(enrolment.expiresAt, '2026-12-07T12:10:00.000Z');

        const listed = responseRecorder();
        await routes.list({ user: admin } as unknown as Request, listed.response);
        assert.deepEqual((listed.record.body as { runners: Array<{ id: string }> }).runners.map(runner => runner.id), ['route-runner']);

        const rotated = responseRecorder();
        await routes.rotateEnrolmentToken({ user: admin, params: { runnerId: 'route-runner' }, body: {} } as unknown as Request<Record<string, string>>, rotated.response);
        assert.equal(rotated.record.status, 200);
        const token = (rotated.record.body as { enrolment: { token: string } }).enrolment.token;

        const reused = responseRecorder();
        await routes.enrol({ body: { token: enrolment.token, publicKey: runnerKeys().publicKey } } as unknown as Request, reused.response);
        assert.equal(reused.record.status, 401);

        const enrolled = responseRecorder();
        await routes.enrol({ body: { token, publicKey: runnerKeys().publicKey } } as unknown as Request, enrolled.response);
        assert.equal(enrolled.record.status, 200);
        assert.equal((enrolled.record.body as { runnerId: string }).runnerId, 'route-runner');

        const revoked = responseRecorder();
        await routes.revoke({ user: admin, params: { runnerId: 'route-runner' } } as unknown as Request<Record<string, string>>, revoked.response);
        assert.equal(revoked.record.status, 200);
        assert.equal((revoked.record.body as { runner: { state: string } }).runner.state, 'revoked');

        const removed = responseRecorder();
        await routes.remove({ user: admin, params: { runnerId: 'route-runner' } } as unknown as Request<Record<string, string>>, removed.response);
        assert.equal(removed.record.status, 204);

        const invalidTtl = responseRecorder();
        await routes.create({ user: admin, body: { name: 'TTL', expiresInSeconds: 'soon' } } as unknown as Request, invalidTtl.response);
        assert.equal(invalidTtl.record.status, 400);
    });
});
