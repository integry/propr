import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes, sign, type KeyObject } from 'node:crypto';
import knex, { type Knex } from 'knex';
import { RemoteRunnerService, type RemoteRunnerError } from '@propr/core';
import { up as createInstanceMemberTables } from '../../core/src/db/migrations/20260730000000_create_instance_members.js';
import { up as createRunnerTables } from '../../core/src/db/migrations/20261207000000_create_runners.js';
import { up as bindEphemeralRun } from '../../core/src/db/migrations/20261212000000_bind_ephemeral_runner_run.js';
import { up as addRunnerConnectionState } from '../../core/src/db/migrations/20261210000000_add_runner_connection_state.js';
import type { GitHubUser } from '../authTypes.js';

export const admin: GitHubUser = {
    id: '100',
    login: 'owner',
    username: 'owner',
    displayName: 'Owner',
    email: null,
    avatarUrl: null,
    accessToken: 'test-token'
};

export const environment = { PROPR_CREDENTIAL_ENCRYPTION_KEY: 'runner-enrolment-test-root' } as NodeJS.ProcessEnv;

export const START_TIME = Date.parse('2026-12-07T12:00:00.000Z');

export interface RunnerKeys { publicKey: string; privateKey: KeyObject }

export function runnerKeys(): RunnerKeys {
    const pair = generateKeyPairSync('ed25519');
    return { publicKey: String(pair.publicKey.export({ type: 'spki', format: 'pem' })), privateKey: pair.privateKey };
}

export function connectionAttempt(runnerId: string, keys: RunnerKeys) {
    const challenge = randomBytes(32);
    return { runnerId, publicKey: keys.publicKey, challenge, signature: sign(null, challenge, keys.privateKey) };
}

export async function auditActions(database: Knex): Promise<string[]> {
    const rows = await database('instance_role_audit').select('action').orderBy('id', 'asc');
    return rows.map(row => row.action as string);
}

export async function refusedWith(promise: Promise<unknown>, code: string): Promise<void> {
    await assert.rejects(promise, (error: RemoteRunnerError) => {
        assert.equal(error.code, code);
        return true;
    });
}

/** An in-memory database with the runner tables and a service whose fence records the fenced runner ids. */
export async function openRunnerFixture(now: () => number): Promise<{ database: Knex; service: RemoteRunnerService; fenced: string[] }> {
    const database = knex({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
    await createInstanceMemberTables(database);
    await createRunnerTables(database);
    await addRunnerConnectionState(database);
    await bindEphemeralRun(database);
    const fenced: string[] = [];
    const service = new RemoteRunnerService({
        database,
        environment,
        now,
        fenceHolders: async runnerId => { fenced.push(runnerId); return 2; },
        countHeldHolders: async () => 0,
    });
    return { database, service, fenced };
}
