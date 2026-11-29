import { after, test } from 'node:test';
import assert from 'node:assert';
import { isUserWhitelisted, getUserWhitelist } from '../packages/api/userWhitelist.js';
import { db, closeConnection } from '@propr/core';
import { loadSettingsFromConfig } from '@propr/core';
import { setPersistedConfig } from './fixtures/persistedConfig.js';

after(closeConnection);

async function withWhitelist(value: string | undefined, fn: () => void): Promise<void> {
    await setPersistedConfig(db, 'settings', { github_user_whitelist: value?.split(',') ?? [] });
    await loadSettingsFromConfig();
    fn();
}

test('empty whitelist allows everyone (open access)', async () => {
    await withWhitelist(undefined, () => {
        assert.equal(isUserWhitelisted('anyone'), true);
        assert.equal(isUserWhitelisted(undefined), true);
    });
    await withWhitelist('  ', () => {
        assert.equal(isUserWhitelisted('anyone'), true);
    });
});

test('non-empty whitelist gates by membership (case-insensitive)', async () => {
    await withWhitelist('Alice, bob', () => {
        assert.deepEqual(getUserWhitelist(), ['Alice', 'bob']);
        assert.equal(isUserWhitelisted('alice'), true);
        assert.equal(isUserWhitelisted('ALICE'), true);
        assert.equal(isUserWhitelisted('bob'), true);
        assert.equal(isUserWhitelisted('carol'), false);
        assert.equal(isUserWhitelisted(undefined), false);
        assert.equal(isUserWhitelisted(''), false);
    });
});
