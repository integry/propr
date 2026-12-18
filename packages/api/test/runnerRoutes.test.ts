import assert from 'node:assert/strict';
import { after, afterEach, beforeEach, describe, test } from 'node:test';
import type { Request, Response } from 'express';
import type { Knex } from 'knex';
import { closeConnection, RunnerStatusService, type RemoteRunnerService } from '@propr/core';
import { requireManageMembers, requireManageSettings } from '../permissionGuards.js';
import { createRunnerRouteEntries } from '../runnerRouteRegistry.js';
import { createRunnerRoutes } from '../routes/runnerRoutes.js';
import { RunnerBootstrapHandoffs } from '@propr/core';
import { up as handoffsMigration } from '../../core/src/db/migrations/20261213100000_create_runner_bootstrap_handoffs.js';
import { ROUTE_DOCS } from '../openapi/routeDocs.js';
import { listRegisteredRoutes } from '../openapi/registeredRoutes.js';
import { INSTANCE_PERMISSIONS, requirePermission } from '../authorization.js';
import { admin, auditActions as auditActionsIn, openRunnerFixture, refusedWith, runnerKeys, START_TIME } from './runnerTestHelpers.js';

after(async () => closeConnection());

const clock = START_TIME;
let database: Knex;
let service: RemoteRunnerService;

const auditActions = () => auditActionsIn(database);

beforeEach(async () => {
    ({ database, service } = await openRunnerFixture(() => clock));
});

afterEach(async () => {
    await database.destroy();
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

function responseRecorder() {
    const record: { status: number; body?: unknown; ended: boolean; headers: Record<string, string> } = { status: 200, ended: false, headers: {} };
    const response = {
        setHeader(name: string, value: string) { record.headers[name.toLowerCase()] = value; return response; },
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
            'GET /api/admin/runners/status',
            'POST /api/admin/runners/remote',
            'POST /api/admin/runners/provider',
            'PUT /api/admin/runners/:runnerId/limit',
            'PUT /api/admin/runners/:runnerId/rate',
            'PUT /api/admin/runners/:runnerId/settings',
            'POST /api/admin/runners/:runnerId/enable',
            'POST /api/admin/runners/:runnerId/disable',
            'POST /api/admin/runners/:runnerId/test',
            'POST /api/admin/runners',
            'POST /api/admin/runners/:runnerId/enrolment-token',
            'POST /api/admin/runners/:runnerId/revoke',
            'POST /api/admin/runners/:runnerId/release-runs',
            'DELETE /api/admin/runners/:runnerId',
        ]);
        // Reading the runners is an instance setting; every change is runner administration.
        const settingsRead = new Set(['GET /api/admin/runners/status']);
        for (const [method, path, guard] of entries) {
            const key = `${method.toUpperCase()} ${path}`;
            assert.equal(guard, settingsRead.has(key) ? requireManageSettings : requireManageMembers, key);
            assert.ok(ROUTE_DOCS[key], `${key} is documented`);
        }
        const registered = listRegisteredRoutes();
        for (const [method, path] of entries) {
            const route = registered.find(entry => entry.method === method && entry.path === path);
            assert.equal(route?.permission, settingsRead.has(`${method.toUpperCase()} ${path}`) ? 'instance.manage_settings' : 'instance.manage_members');
        }
        const enrol = registered.find(entry => entry.path === '/api/runners/enrol');
        assert.equal(enrol?.auth, 'public');
        assert.ok(ROUTE_DOCS['POST /api/runners/enrol']);
        const bootstrap = registered.find(entry => entry.path === '/api/runners/bootstrap');
        assert.equal(bootstrap?.auth, 'public');
        assert.ok(ROUTE_DOCS['POST /api/runners/bootstrap']);
    });

    test('a provisioned machine redeems its bootstrap code for its enrolment token once, uncached', async () => {
        await handoffsMigration(database);
        const handoffs = new RunnerBootstrapHandoffs({ database, now: () => clock });
        const routes = createRunnerRoutes({ database, service, handoffs });
        const { code } = await handoffs.create({ runnerId: 'machine-1', token: 'prre_machine-1.secret', ttlMs: 60_000 });
        const redeemed = responseRecorder();
        await routes.bootstrap({ body: { code } } as unknown as Request, redeemed.response);
        assert.equal(redeemed.record.status, 200);
        assert.deepEqual(redeemed.record.body, { token: 'prre_machine-1.secret' });
        assert.equal(redeemed.record.headers['cache-control'], 'no-store');
        for (const body of [{ code }, { code: 'prbc_unknown' }, {}]) {
            const refused = responseRecorder();
            await routes.bootstrap({ body } as unknown as Request, refused.response);
            assert.equal(refused.record.status, 401);
            assert.equal((refused.record.body as { code: string }).code, 'BOOTSTRAP_CODE_INVALID');
        }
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

    test('addRemote refuses a shadowed id before minting a token, without rejecting direct definitions', async () => {
        const operations = new RunnerStatusService({
            database,
            readDefinitions: async () => [
                { id: 'gpu', kind: 'remote', enabled: true, settings: { PROPR_REMOTE_RUNNER_ID: 'mac-1' } },
                { id: 'local', kind: 'docker', enabled: true, settings: { PROPR_REMOTE_RUNNER_ID: 'local' } },
                { id: 'direct', kind: 'remote', enabled: true, settings: { PROPR_REMOTE_RUNNER_ID: 'direct' } },
            ],
        });
        const routes = createRunnerRoutes({ service, operations, environment: { API_PUBLIC_URL: 'https://propr.example.com' } });
        for (const id of [' GPU ', 'local']) {
            const refused = responseRecorder();
            await routes.addRemote({ user: admin, body: { name: 'Test', id } } as unknown as Request, refused.response);
            assert.equal(refused.record.status, 409);
            assert.equal((refused.record.body as { code: string }).code, 'RUNNER_EXISTS');
        }
        assert.deepEqual(await service.listRunners(), []);
        assert.deepEqual(await auditActions(), []);
        assert.equal(await operations.idForRemoteAdd('direct'), 'direct');
        assert.equal(await operations.idForRemoteAdd('mac-1'), 'mac-1');
        assert.match(await operations.idForRemoteAdd(undefined), /^runner-[a-f0-9]{8}$/);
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

    test('a pending runner whose join token expired joins with a new token and the join command it comes with', async () => {
        let now = START_TIME;
        const fixture = await openRunnerFixture(() => now);
        try {
            const routes = createRunnerRoutes({ database: fixture.database, service: fixture.service, environment: { API_PUBLIC_URL: 'https://propr.example' } });
            const { enrolment } = await fixture.service.createRunner(admin, { name: 'Build box', id: 'build-box' });
            now += 2 * 60 * 60 * 1000;
            await refusedWith(fixture.service.enrol({ token: enrolment.token, publicKey: runnerKeys().publicKey }), 'ENROLMENT_TOKEN_EXPIRED');
            // Adding it again is no way out: its id and name stay taken.
            await refusedWith(fixture.service.createRunner(admin, { name: 'Build box', id: 'build-box' }), 'RUNNER_EXISTS');

            const rotated = responseRecorder();
            await routes.rotateEnrolmentToken({ user: admin, params: { runnerId: 'build-box' }, body: { sshTarget: 'ci@build-box' } } as unknown as Request<Record<string, string>>, rotated.response);
            assert.equal(rotated.record.status, 200);
            const body = rotated.record.body as { enrolment: { token: string; expiresAt: string }; join?: { token: string; expiresAt: string; instanceUrl: string; command: string; sshCommand: string } };
            assert.ok(body.join, 'the join command comes with the new token');
            assert.equal(body.join.token, body.enrolment.token);
            assert.equal(body.join.expiresAt, body.enrolment.expiresAt);
            assert.equal(body.join.instanceUrl, 'https://propr.example');
            assert.equal(body.join.command, `propr runner join 'https://propr.example' --token '${body.enrolment.token}' --no-connect && propr runner install`);
            assert.match(body.join.sshCommand, /^ssh ci@build-box '/);

            const enrolled = responseRecorder();
            await routes.enrol({ body: { token: body.enrolment.token, publicKey: runnerKeys().publicKey } } as unknown as Request, enrolled.response);
            assert.equal(enrolled.record.status, 200);
            assert.equal((enrolled.record.body as { runnerId: string }).runnerId, 'build-box');

            // Without an instance URL the token still comes back, without the command.
            await fixture.service.createRunner(admin, { name: 'No URL', id: 'no-url' });
            const bare = responseRecorder();
            await createRunnerRoutes({ database: fixture.database, service: fixture.service, environment: {} })
                .rotateEnrolmentToken({ user: admin, params: { runnerId: 'no-url' }, body: {} } as unknown as Request<Record<string, string>>, bare.response);
            assert.equal(bare.record.status, 200);
            assert.ok((bare.record.body as { enrolment?: { token: string } }).enrolment?.token);
            assert.equal((bare.record.body as { join?: unknown }).join, undefined);
        } finally {
            await fixture.database.destroy();
        }
    });
});
