import { after, test } from 'node:test';
import assert from 'node:assert';
import { isGithubUserWhitelisted, getGithubUserWhitelist } from '../packages/core/src/utils/userWhitelist.js';
import { db, closeConnection } from '../packages/core/src/db/connection.js';
import { loadSettingsFromConfig } from '../packages/core/src/daemon/configLoader.js';
import { setPersistedConfig } from './fixtures/persistedConfig.js';

after(closeConnection);

async function withWhitelist(value: string | undefined, fn: () => void): Promise<void> {
    await setPersistedConfig(db, 'settings', { github_user_whitelist: value?.split(',') ?? [] });
    await loadSettingsFromConfig();
    fn();
}

test('empty whitelist allows any trigger actor', async () => {
    await withWhitelist(undefined, () => {
        assert.equal(isGithubUserWhitelisted('anyone'), true);
        assert.equal(isGithubUserWhitelisted(undefined), true);
    });
});

test('configured whitelist gates the trigger actor (case-insensitive)', async () => {
    await withWhitelist('Alice, propr-bot', () => {
        assert.deepEqual(getGithubUserWhitelist(), ['Alice', 'propr-bot']);
        assert.equal(isGithubUserWhitelisted('alice'), true);
        assert.equal(isGithubUserWhitelisted('ALICE'), true);
        assert.equal(isGithubUserWhitelisted('propr-bot'), true);
        assert.equal(isGithubUserWhitelisted('mallory'), false);
        assert.equal(isGithubUserWhitelisted(undefined), false); // unknown actor blocked when gated
    });
});

test('bot accounts require explicit [bot] whitelist entry', async () => {
    await withWhitelist('Alice, deploy-bot[bot]', () => {
        assert.equal(isGithubUserWhitelisted('deploy-bot[bot]'), true);
        assert.equal(isGithubUserWhitelisted('deploy-bot'), false); // plain name doesn't match bot entry
        assert.equal(isGithubUserWhitelisted('Alice[bot]'), false); // bot suffix not auto-matched
        assert.equal(isGithubUserWhitelisted('Alice'), true);
    });
});
