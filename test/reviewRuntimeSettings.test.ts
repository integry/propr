import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('epic coverage defaults on only after a successful read of the settings object', async t => {
    const dir = await mkdtemp(join(tmpdir(), 'propr-review-settings-'));
    const previous = process.env.DB_FILENAME;
    process.env.DB_FILENAME = join(dir, 'settings.sqlite');
    const { db, closeConnection } = await import('@propr/core');
    t.after(async () => {
        await closeConnection();
        if (previous === undefined) delete process.env.DB_FILENAME;
        else process.env.DB_FILENAME = previous;
        await rm(dir, { recursive: true, force: true });
    });
    const { loadReviewRuntimeSettings } = await import('../src/jobs/reviewRuntimeSettings.js');
    const read = async () => (await loadReviewRuntimeSettings({ warn() {} } as never)).epicReviewSubPrCoverage;
    assert.equal(await read(), 'off', 'query failure is not an absent setting');
    await db.schema.createTable('system_configs', table => { table.string('key').primary(); table.text('value'); });
    assert.equal(await read(), 'on');
    await db('system_configs').insert({ key: 'settings', value: '{}' });
    assert.equal(await read(), 'on');
    for (const value of ['{"epic_review_sub_pr_coverage":"off"}', '{invalid', '[]', '"not an object"', 'null']) {
        await db('system_configs').where({ key: 'settings' }).update({ value });
        assert.equal(await read(), 'off', value);
    }
    await db('system_configs').where({ key: 'settings' }).update({ value: '{"epic_review_sub_pr_coverage":"on"}' });
    assert.equal(await read(), 'on');
});
