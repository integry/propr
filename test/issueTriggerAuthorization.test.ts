import { after, test } from 'node:test';
import assert from 'node:assert';
import { isAuthorizedIssueTriggerActor } from '../packages/core/src/daemon/issueTriggerAuthorization.js';
import { db, closeConnection } from '../packages/core/src/db/connection.js';
import { loadSettingsFromConfig } from '../packages/core/src/daemon/configLoader.js';
import { setPersistedConfig } from './fixtures/persistedConfig.js';

after(closeConnection);

async function withWhitelist(value: string | undefined, fn: () => void): Promise<void> {
    await setPersistedConfig(db, 'settings', { github_user_whitelist: value?.split(',') ?? [] });
    await loadSettingsFromConfig();
    fn();
}

test('issue trigger authorization allows the ProPR app bot even when whitelist is gated', async () => {
    await withWhitelist('integry,github-actions[bot]', () => {
        assert.equal(isAuthorizedIssueTriggerActor('propr-dev[bot]'), true);
        assert.equal(isAuthorizedIssueTriggerActor('PROPR-DEV[bot]'), true);
    });
});

test('issue trigger authorization still rejects other non-whitelisted actors', async () => {
    await withWhitelist('integry,github-actions[bot]', () => {
        assert.equal(isAuthorizedIssueTriggerActor('mallory'), false);
        assert.equal(isAuthorizedIssueTriggerActor('propr-dev'), false);
        assert.equal(isAuthorizedIssueTriggerActor('other-app[bot]'), false);
        assert.equal(isAuthorizedIssueTriggerActor(undefined), false);
    });
});

test('issue trigger authorization preserves normal whitelist behavior', async () => {
    await withWhitelist('integry,github-actions[bot]', () => {
        assert.equal(isAuthorizedIssueTriggerActor('integry'), true);
        assert.equal(isAuthorizedIssueTriggerActor('github-actions[bot]'), true);
    });
});

test('issue trigger authorization remains open when whitelist is unset', async () => {
    await withWhitelist(undefined, () => {
        assert.equal(isAuthorizedIssueTriggerActor('anyone'), true);
        assert.equal(isAuthorizedIssueTriggerActor(undefined), true);
    });
});
