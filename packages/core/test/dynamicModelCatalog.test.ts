import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, after } from 'node:test';
import knex from 'knex';
import { bundledModelCatalog, serializeModelCatalog } from '@propr/shared';
import { parseModelCatalog, parseCatalogManifest } from '@propr/shared';
import { catalogDigest, persistModelCatalog, ModelCatalogConflict } from '../src/config/modelCatalogStore.js';
import { findMatchingModel, getOpenRouterId, getModelName, resolveModelAlias } from '../src/config/modelAliases.js';
import { buildCodexRunSpec } from '../src/agents/impl/utils/codexDockerArgsBuilder.js';
import { migrateAgentConfig } from '../src/config/configManagerAgentMigrations.js';
import { closeConnection } from '../src/db/connection.js';
after(closeConnection);

const id = 'gpt-99-catalog-fixture', alias = 'future99';
function fixture(name = 'Future 99') {
    const catalog = bundledModelCatalog();
    catalog.agents.codex.unshift({ ...catalog.agents.codex[0], id, name, shortName: name, shortAlias: alias, githubLabel: 'llm-codex-' + alias, openRouterId: 'openai/'+id });
    const raw = serializeModelCatalog(catalog);
    return { raw, catalog, manifest: { schemaVersion: 1 as const, revision: catalogDigest(raw), changedAt: '2026-12-20T12:00:00Z' } };
}
test('bundled feed round-trips; unrelated configuration, collisions and malformed metadata are rejected', () => {
    const base = bundledModelCatalog();
    assert.deepEqual(parseModelCatalog(base), base);
    for (const patch of [
        { id: '--other' }, { id: 'pi-openai-codex/gpt-6.3-astra' }, { name: 'new\nfield' }, { defaultModel: true },
        { githubLabel: 'llm-codex-astra' }, { shortAlias: 'astra', githubLabel: 'llm-codex-astra' }, { envVars: {} },
        { minAgentVersion: 'latest' }, { shortAlias: 'opus', githubLabel: 'llm-codex-opus' }, { cliEffort: true }, { contextWindow: '<img>' },
    ]) {
        const {catalog} = fixture(); Object.assign(catalog.agents.codex[0], patch);
        assert.throws(() => parseModelCatalog(catalog), undefined, JSON.stringify(patch));
    }
    const {catalog} = fixture(); catalog.agents.dot[0].name = 'New worker';
    assert.throws(() => parseModelCatalog(catalog)); assert.throws(() => parseCatalogManifest({...fixture().manifest, url:'https://example.test/'}));
});
test('applying only persists catalog metadata; cold workers resolve the same model, and older applies cannot roll it back', async t => {
    const dir = await mkdtemp(join(tmpdir(), 'propr-model-catalog-')), filename = join(dir,'test.sqlite');
    const storage = knex({ client:'better-sqlite3', connection:{filename}, useNullAsDefault:true });
    t.after(async () => { await storage.destroy(); await rm(dir,{recursive:true,force:true}); });
    await storage.schema.createTable('system_configs', table => {table.string('key').primary(); table.text('value'); table.timestamps();});
    const config = {id:'c',alias:'codex-alt',type:'codex' as const, enabled:true, dockerImage:'test-image',configPath:dir,defaultModel:'gpt-5.5',supportedModels:['gpt-5.5']};
    await storage('system_configs').insert({key:'agents',value:JSON.stringify([config])});
    const {manifest,raw} = fixture(); const oldDefault = resolveModelAlias('opus');
    await persistModelCatalog(manifest,raw,storage);
    assert.deepEqual(JSON.parse((await storage('system_configs').where({key:'agents'}).first()).value),[config]);
    assert.equal(findMatchingModel(alias,config,true),null);
    const selected = {...config, supportedModels:[...config.supportedModels,id]};
    assert.equal(findMatchingModel(alias,selected,true),id);
    assert.equal(resolveModelAlias('codex-'+alias),id); assert.equal(resolveModelAlias('opus'),oldDefault);
    assert.equal(getOpenRouterId(id),'openai/'+id); assert.equal(getModelName(id),'Future 99');
    const spec = buildCodexRunSpec(selected,{ worktreePath:dir,githubToken:'',issueNumber:1,modelName:'codex-alt:'+id });
    assert.equal(spec.args[spec.args.indexOf('--model')+1],id);
    const migrated = {...selected, defaultModel:id, supportedModels:[id]};
    migrateAgentConfig(migrated, true);
    assert.deepEqual(migrated.supportedModels,[id]); assert.equal(migrated.defaultModel,id);
    const newer = fixture('Updated title');
    await persistModelCatalog({...newer.manifest,changedAt:'2026-12-21T01:00:00Z'},newer.raw,storage);
    await assert.rejects(() => persistModelCatalog(manifest,raw,storage),ModelCatalogConflict);
    await assert.rejects(() => persistModelCatalog(manifest,newer.raw,storage),/stored catalog/);
    const conflict = fixture('Race loser');
    await assert.rejects(() => persistModelCatalog({...conflict.manifest,changedAt:'2026-12-21T02:00:00Z'},conflict.raw,storage,manifest.revision),ModelCatalogConflict);
    const store = new URL('../src/config/modelCatalogStore.ts',import.meta.url).href;
    const aliases = new URL('../src/config/modelAliases.ts',import.meta.url).href;
    const connection = new URL('../src/db/connection.ts',import.meta.url).href;
    const worker = join(dir,'worker.mjs');
    await writeFile(worker,
        `const s=await import(${JSON.stringify(store)}),a=await import(${JSON.stringify(aliases)});await s.refreshInstalledCatalog();console.log(JSON.stringify([a.resolveModelAlias('codex-future99'),a.getModelName('${id}')]));await (await import(${JSON.stringify(connection)})).closeConnection();`);
    const {stdout} = await promisify(execFile)(process.execPath, ['--import','tsx',worker],
        {env:{...process.env,DB_FILENAME:filename,NODE_ENV:'development'}});
    assert.ok(stdout.includes(JSON.stringify([id,'Updated title'])), stdout);
});
