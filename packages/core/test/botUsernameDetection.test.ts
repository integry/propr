import assert from 'node:assert/strict';
import { mock, test } from 'node:test';

const log = { info() {}, warn() {}, error() {}, debug() {} };
let mockClient: { request(route: string, params?: Record<string, unknown>): Promise<{ data: unknown }> } | null = null;

await mock.module('../src/db/connection.js', { namedExports: { db: {}, closeConnection: async () => {} } });
await mock.module('../src/utils/logger.js', { defaultExport: log });
await mock.module('../src/auth/githubAuth.js', {
    namedExports: {
        getAuthenticatedOctokit: async () => {
            if (!mockClient) throw new Error('GitHub client unavailable');
            return mockClient;
        },
    },
});

const {
    resolveInstallationBotUsername,
    detectBotUsername,
    detectVerifiedBotUsername,
} = await import('../src/daemon/configLoader.js');

test('resolveInstallationBotUsername detects bot login from GET /app slug', async () => {
    const calls: string[] = [];
    const login = await resolveInstallationBotUsername({
        async request(route) {
            calls.push(route);
            return { data: { slug: 'herculean-propr' } };
        },
    });
    assert.equal(login, 'herculean-propr[bot]');
    assert.deepEqual(calls, ['GET /app']);
});

test('resolveInstallationBotUsername falls back to GraphQL viewer when GET /app fails (relay / installation token)', async () => {
    const calls: Array<{ route: string; params?: Record<string, unknown> }> = [];
    const login = await resolveInstallationBotUsername({
        async request(route, params) {
            calls.push({ route, params });
            if (route === 'GET /app') {
                throw Object.assign(new Error('Integration must generate a public key'), { status: 403 });
            }
            if (route === 'POST /graphql') {
                return { data: { data: { viewer: { login: 'propr-relay[bot]' } } } };
            }
            throw new Error(`Unexpected route: ${route}`);
        },
    });
    assert.equal(login, 'propr-relay[bot]');
    assert.deepEqual(calls, [
        { route: 'GET /app', params: undefined },
        { route: 'POST /graphql', params: { query: 'query { viewer { login } }' } },
    ]);
});

test('resolveInstallationBotUsername throws a combined error when both GET /app and GraphQL viewer fail', async () => {
    await assert.rejects(
        () => resolveInstallationBotUsername({
            async request(route) {
                if (route === 'GET /app') throw new Error('403 Forbidden');
                throw new Error('502 Bad Gateway');
            },
        }),
        /GET \/app \(403 Forbidden\).*GraphQL viewer \(502 Bad Gateway\)/,
    );
});

test('resolveInstallationBotUsername rejects missing or blank identity fields', async () => {
    await assert.rejects(
        () => resolveInstallationBotUsername({
            async request(route) {
                if (route === 'GET /app') return { data: { slug: '   ' } };
                return { data: { data: { viewer: { login: '' } } } };
            },
        }),
        /GitHub did not report the authenticated App identity/,
    );
});

test('detectBotUsername falls back to default on failure and detectVerifiedBotUsername retries via GraphQL fallback', async () => {
    mockClient = null;
    assert.equal(await detectBotUsername(), 'propr-dev[bot]');

    mockClient = {
        async request(route) {
            if (route === 'GET /app') {
                throw Object.assign(new Error('Must be authenticated as a GitHub App'), { status: 403 });
            }
            return { data: { data: { viewer: { login: 'custom-relay-app[bot]' } } } };
        },
    };
    assert.equal(await detectVerifiedBotUsername(), 'custom-relay-app[bot]');
    assert.equal(await detectBotUsername(), 'custom-relay-app[bot]');
});
