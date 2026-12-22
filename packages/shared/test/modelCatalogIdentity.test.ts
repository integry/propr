import assert from 'node:assert/strict';
import { test } from 'node:test';
import { bundledModelCatalog } from '../src/modelCatalogFeed.js';
import { CATALOG_HISTORY_LIMIT, parseCatalogManifest, parseCatalogRow, parseModelCatalog } from '../src/modelCatalogValidation.js';

test('exceptional Spark label requires only the exact v1 exception', () => {
    const spark = bundledModelCatalog().agents.codex.find(row => row.id === 'gpt-5.3-codex-spark')!;
    assert.equal(spark.githubLabel, 'llm-codex-spark');
    assert.doesNotThrow(() => parseCatalogRow('codex', spark));
    assert.throws(() => parseCatalogRow('codex', { ...spark, shortAlias:'unrelated' }), /invalid model catalog/);
    assert.throws(() => parseCatalogRow('codex', { ...spark, id:'gpt-future' }), /invalid model catalog/);
});

test('older v1 parser accepts a canonical alias transfer and a new Dot profile', () => {
    const newer = bundledModelCatalog();
    const old = newer.agents.codex.find(row => row.shortAlias === 'astra')!;
    assert.equal(old.id, 'gpt-6.3-astra');
    const next = { ...old, id:'gpt-6.4-astra', name:'GPT-6.4 Astra', openRouterId:'openai/gpt-6.4-astra' };
    old.shortAlias = 'gpt63-astra';
    old.githubLabel = 'llm-codex-gpt63-astra';
    old.lifecycle = 'legacy';
    newer.agents.codex.unshift(next);
    newer.agents.dot[0] = { ...newer.agents.dot[0], id:'dot-gpt-6.4-astra', name:'GPT-6.4 Astra (Dot)', contextWindow:'1M' };
    const accepted = parseModelCatalog(JSON.parse(JSON.stringify(newer)));
    assert.deepEqual(accepted.agents.codex.slice(0, 2), [next, old]);
    assert.equal(accepted.agents.dot[0].id, 'dot-gpt-6.4-astra');
});

test('v1 still rejects invalid IDs, unknown fields, wrong namespaces and overlong Dot metadata', () => {
    const { claude:[c], codex:[g], dot:[d] } = bundledModelCatalog().agents;
    for (const bad of [{ ...c, id:'--unsafe' }, { ...c, id:'claude-a/../path' }, { ...c, adapterCommand:'other' }, g]) {
        assert.throws(() => parseCatalogRow('claude', bad), /invalid model catalog/);
    }
    assert.throws(() => parseCatalogRow('dot', { ...d, contextWindow:'x'.repeat(200) }), /invalid model catalog/);
});

test('two feed rows cannot claim one qualified lookup even with distinct IDs, labels and aliases', () => {
    const base = bundledModelCatalog().agents.claude[0];
    const a = { ...base, id:'claude-one', shortAlias:'two', githubLabel:'llm-claude-two' };
    const b = { ...base, id:'claude-two', shortAlias:'three', githubLabel:'llm-claude-three' };
    for (const order of [[a,b], [b,a]]) {
        const feed = bundledModelCatalog();
        feed.agents.claude.push(...order);
        assert.throws(() => parseModelCatalog(feed), /invalid model catalog/);
    }
    const duplicate = bundledModelCatalog();
    duplicate.agents.claude.push({ ...base });
    assert.throws(() => parseModelCatalog(duplicate), /invalid model catalog/);
});

test('v1 manifest accepts bounded release ancestry and legacy format, rejects duplicate or unsafe proofs', () => {
    const m = { schemaVersion: 1, revision: 'a'.repeat(64), changedAt:'2026-12-21T20:30:09.000Z' };
    assert.deepEqual(parseCatalogManifest(m), m);
    const valid = { ...m, previousRevisions:['c'.repeat(64),'b'.repeat(64)] };
    assert.deepEqual(parseCatalogManifest(valid), valid);
    for(const invalid of [[m.revision], ['b'.repeat(64),'b'.repeat(64)], ['..'], null,
        Array.from({ length:CATALOG_HISTORY_LIMIT+1 }, (_,i) => i.toString(16).padStart(64,'0'))]) {
        assert.throws(() => parseCatalogManifest({ ...m, previousRevisions:invalid }), /invalid model catalog/);
    }
});
