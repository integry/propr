import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { db, closeConnection, loadUltrafixReviewPanelSettings } from '@propr/core';

after(async () => closeConnection());

test('strict panel read surfaces malformed storage and DB failure instead of silently adopting a one-reviewer default', async () => {
    await db.schema.createTable('system_configs', table => {
        table.string('key').primary();
        table.text('value');
    });
    await db('system_configs').insert({ key: 'ultrafix_review_panel_size', value: '2' });
    const settings = await loadUltrafixReviewPanelSettings({ fresh: true });
    assert.equal(settings.panelSize, 2);
    await db('system_configs').where({ key: 'ultrafix_review_panel_size' }).update({ value: '"invalid"' });
    await assert.rejects(loadUltrafixReviewPanelSettings({ fresh: true }), /Invalid ultrafix_review_panel_size/);
    await db('system_configs').where({ key: 'ultrafix_review_panel_size' }).update({ value: '2' });
    await db('system_configs').insert({ key: 'ultrafix_review_models', value: JSON.stringify(['review:r', 42]) });
    await assert.rejects(loadUltrafixReviewPanelSettings({ fresh: true }), /Invalid ultrafix_review_models/);
    await db.schema.dropTable('system_configs');
    await assert.rejects(loadUltrafixReviewPanelSettings({ fresh: true }));
});
