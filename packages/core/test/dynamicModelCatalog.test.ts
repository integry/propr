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
import { findMatchingModel, getOpenRouterId, getModelName, resolveLlmLabel, resolveModelAlias } from '../src/config/modelAliases.js';
import { buildCodexRunSpec } from '../src/agents/impl/utils/codexDockerArgsBuilder.js';
import { AgentRegistry } from '../src/agents/AgentRegistry.js';
import type { Agent } from '../src/agents/types.js';
import { migrateAgentConfig } from '../src/config/configManagerAgentMigrations.js';
import { closeConnection } from '../src/db/connection.js';
after(closeConnection);

const id = 'gpt-99-catalog-fixture', alias = 'future99';
function fixture(name = 'Future 99') {
    const catalog = bundledModelCatalog();
    catalog.agents.codex.unshift({ ...catalog.agents.codex[0], id, name, shortName: name, shortAlias: alias, githubLabel: 'llm-codex-' + alias, openRouterId: 'openai/' + id });
    const raw = serializeModelCatalog(catalog);
    return { raw, catalog, manifest: { schemaVersion: 1 as const, previousRevisions: [catalogDigest(serializeModelCatalog(bundledModelCatalog()))], revision: catalogDigest(raw), changedAt: '2026-12-20T12:00:00Z' } };
}
test('bundled feed round-trips; unrelated configuration, collisions and malformed metadata are rejected', () => {
    const base = bundledModelCatalog();
    assert.deepEqual(parseModelCatalog(base), base);
    for (const patch of [
        { id: '--other' }, { id: 'pi-openai-codex/gpt-6.3-astra' }, { name: 'new\nfield' }, { defaultModel: true },
        { githubLabel: 'llm-codex-astra' }, { envVars: {} },
        { minAgentVersion: 'latest' }, { cliEffort: true }, { contextWindow: '<img>' },
    ]) {
        const { catalog } = fixture(); Object.assign(catalog.agents.codex[0], patch);
        assert.throws(() => parseModelCatalog(catalog), undefined, JSON.stringify(patch));
    }
    const { catalog } = fixture(); catalog.agents.dot[0].name = 'New worker';
    assert.equal(parseModelCatalog(catalog).agents.dot[0].name, 'New worker'); assert.throws(() => parseCatalogManifest({ ...fixture().manifest, url: 'https://example.test/' }));
});
test('applying only persists catalog metadata; cold workers resolve the same model, and older applies cannot roll it back', async t => {
    const dir = await mkdtemp(join(tmpdir(), 'propr-model-catalog-')), filename = join(dir, 'propr.test.sqlite');
    const storage = knex({ client: 'better-sqlite3', connection: { filename }, useNullAsDefault: true });
    t.after(async () => { await storage.destroy(); await rm(dir, { recursive: true, force: true }); });
    await storage.schema.createTable('system_configs', table => { table.string('key').primary(); table.text('value'); table.timestamps(); });
    const config = { id: 'c', alias: 'codex-alt', type: 'codex' as const, enabled: true, dockerImage: 'test-image', configPath: dir, defaultModel: 'gpt-5.5', supportedModels: ['gpt-5.5'] };
    await storage('system_configs').insert({ key: 'agents', value: JSON.stringify([config]) });
    const { manifest, raw } = fixture(); const oldDefault = resolveModelAlias('opus');
    // Even a future-looking manifest must not replace a newer binary if its
    // authoritative history does not contain this bundled digest.
    await assert.rejects(() => persistModelCatalog({ ...manifest, changedAt: '2027-01-01T00:00:00Z', previousRevisions: [] }, raw, storage), ModelCatalogConflict);
    await persistModelCatalog(manifest, raw, storage);
    assert.deepEqual(JSON.parse((await storage('system_configs').where({ key: 'agents' }).first()).value), [config]);
    assert.equal(findMatchingModel(alias, config, true), null);
    const selected = { ...config, supportedModels: [...config.supportedModels, id] };
    assert.equal(findMatchingModel(alias, selected, true), id);
    assert.equal(resolveModelAlias('codex-' + alias), id); assert.equal(resolveModelAlias('opus'), oldDefault);
    assert.equal(getOpenRouterId(id), 'openai/' + id); assert.equal(getModelName(id), 'Future 99');
    const spec = buildCodexRunSpec(selected, { worktreePath: dir, githubToken: '', issueNumber: 1, modelName: 'codex-alt:' + id });
    assert.equal(spec.args[spec.args.indexOf('--model') + 1], id);
    const migrated = { ...selected, defaultModel: id, supportedModels: [id] };
    migrateAgentConfig(migrated, true);
    assert.deepEqual(migrated.supportedModels, [id]); assert.equal(migrated.defaultModel, id);
    const newer = fixture('Updated title');
    // Emulate the *next* release promoting a canonical Astra nickname, with
    // the same transition pattern as shipped 6.2 -> 6.3. This old consumer
    // must keep its labels while accepting a genuinely selectable new model.
    const old = newer.catalog.agents.codex.find(m => m.shortAlias === 'astra')!;
    const promoted = { ...old, id: 'gpt-6.4-astra', name: 'New Astra' };
    old.shortAlias = 'gpt63-astra'; old.githubLabel = 'llm-codex-gpt63-astra'; old.lifecycle = 'legacy';
    newer.catalog.agents.codex.unshift(promoted); newer.catalog.agents.dot[0].name = 'Updated upstream Dot';
    newer.raw = serializeModelCatalog(newer.catalog); newer.manifest.revision = catalogDigest(newer.raw);
    newer.manifest.previousRevisions = [manifest.revision]; // transitive when the original bundle has left the lookback
    const applied = await persistModelCatalog({ ...newer.manifest, changedAt: '2026-12-21T01:00:00Z' }, newer.raw, storage);
    assert.ok(applied.reconciledWithBundled); assert.notEqual(applied.agents.dot[0].name, 'Updated upstream Dot');
    assert.equal(resolveModelAlias('codex-astra'), old.id);
    const chosen = applied.agents.codex.find(m => m.id === promoted.id)!; assert.ok(chosen); assert.notEqual(chosen.shortAlias, 'astra');
    assert.equal(resolveModelAlias('codex-' + chosen.shortAlias), promoted.id);
    const registry = AgentRegistry.getInstance(), account = {config:{...selected,supportedModels:[chosen.id]}} as Agent;
    t.mock.method(registry, 'ensureInitialized', async () => {});
    t.mock.method(registry, 'getAllAgents', () => [account]);
    t.mock.method(registry, 'getAgentByAlias', (wanted:string) => wanted === account.config.alias ? account : undefined);
    assert.deepEqual(await resolveLlmLabel('codex-alt:'+chosen.shortAlias,{requireModelMatch:true}),{agentAlias:'codex-alt',model:chosen.id});
    const exact = buildCodexRunSpec({ ...selected, supportedModels: [chosen.id] }, { worktreePath: dir, githubToken: '', issueNumber: 2, modelName: 'codex-alt:' + chosen.id });
    assert.equal(exact.args[exact.args.indexOf('--model') + 1], promoted.id);
    await assert.rejects(() => persistModelCatalog(manifest, raw, storage), ModelCatalogConflict);
    await assert.rejects(() => persistModelCatalog(manifest, newer.raw, storage), /stored catalog/);
    const conflict = fixture('Race loser');
    await assert.rejects(() => persistModelCatalog({ ...conflict.manifest, changedAt: '2026-12-21T02:00:00Z' }, conflict.raw, storage, manifest.revision), ModelCatalogConflict);
    const store = new URL('../src/config/modelCatalogStore.ts', import.meta.url).href;
    const aliases = new URL('../src/config/modelAliases.ts', import.meta.url).href;
    const connection = new URL('../src/db/connection.ts', import.meta.url).href;
    const worker = join(dir, 'worker.mjs');
    await writeFile(worker,
        `const s=await import(${JSON.stringify(store)}),a=await import(${JSON.stringify(aliases)});await s.refreshInstalledCatalog();console.log(JSON.stringify([a.resolveModelAlias('codex-future99'),a.getModelName('${id}')]));await (await import(${JSON.stringify(connection)})).closeConnection();`);
    const { stdout } = await promisify(execFile)(process.execPath, ['--import', 'tsx', worker],
        { env: { ...process.env, DB_FILENAME: filename, NODE_ENV: 'test' } });
    assert.ok(stdout.includes(JSON.stringify([id, 'Updated title'])), stdout);
    // Simulate an application upgrade which shipped a catalog ahead of the
    // website. An older publication may follow the applied revision, but must
    // also prove it follows the new binary before it can replace its models.
    const key = 'installed_model_catalog_v1';
    const value = JSON.parse((await storage('system_configs').where({ key }).first('value')).value);
    const earlierBundle = bundledModelCatalog(); earlierBundle.agents.codex.pop();
    value.baseline = serializeModelCatalog(earlierBundle); value.base = catalogDigest(value.baseline);
    await storage('system_configs').where({ key }).update({ value: JSON.stringify(value) });
    const successor = fixture('Post-upgrade'); successor.manifest.changedAt = '2026-12-22T00:00:00Z';
    successor.manifest.previousRevisions = [applied.revision];
    await assert.rejects(() => persistModelCatalog(successor.manifest, successor.raw, storage), ModelCatalogConflict);
    successor.manifest.previousRevisions.push(catalogDigest(serializeModelCatalog(bundledModelCatalog())));
    assert.equal((await persistModelCatalog(successor.manifest, successor.raw, storage)).revision, successor.manifest.revision);
});
