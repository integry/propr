import assert from 'node:assert/strict';
import test from 'node:test';
import { defaultPluginSettings } from '@propr/shared';
import { getOfficialPlugin } from '../../plugins/src/index.js';
import { extensionTestResources } from './helpers/extensionTestResources.js';
import { up as createPlugins } from '../src/db/migrations/20261114000000_plugin_installations.js';
import { up, down } from '../src/db/migrations/20261224010000_preserve_tracker_label_intake.js';

test('new tracker installs require listed label actors; only known legacy installs inherit project editor authorization', async t => {
  const db = extensionTestResources(t).database();
  await createPlugins(db);
  const insert = (plugin_id: string, manifest_version: string, values: Record<string, unknown> = {}) => db('plugin_installations').insert({
    plugin_id, manifest_version, settings: JSON.stringify(values), installed_by: '1', installed_at: 1, updated_by: '1', updated_at: 1,
  });
  const read = async (plugin_id: string) => JSON.parse((await db('plugin_installations').where({ plugin_id }).first('settings'))!.settings);
  for (const name of ['jira', 'linear']) assert.equal(defaultPluginSettings(getOfficialPlugin(name)!.manifest.settings).labelStartPolicy, 'listed-users');
  await insert('jira', '1.1.0', { tokenMode: 'scoped' }); await insert('linear', '1.0.0', { triggerLabel: 'handoff' });
  await insert('slack', '1.0.0');
  await up(db); await up(db);
  assert.deepEqual(await read('jira'), { tokenMode: 'scoped', labelStartPolicy: 'project-editors' });
  assert.deepEqual(await read('linear'), { triggerLabel: 'handoff', labelStartPolicy: 'project-editors' });
  assert.deepEqual(await read('slack'), {});
  await down(db); assert.deepEqual(await read('linear'), { triggerLabel: 'handoff' });
  await db('plugin_installations').where({ plugin_id: 'jira' }).update({ manifest_version: '9.0.0' });
  await db('plugin_installations').where({ plugin_id: 'linear' }).update({ settings: JSON.stringify({ labelStartPolicy: 'listed-users', repositoryStartAuthors: {} }) });
  await up(db);
  assert.deepEqual(await read('jira'), { tokenMode: 'scoped' });
  assert.deepEqual(await read('linear'), { labelStartPolicy: 'listed-users', repositoryStartAuthors: {} });
  await assert.rejects(() => down(db), /Cannot roll back tracker label/);
});
