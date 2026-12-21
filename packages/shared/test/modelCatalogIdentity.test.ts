import assert from 'node:assert/strict';
import { test } from 'node:test';
import { bundledModelCatalog } from '../src/modelCatalogFeed.js';
import { parseModelCatalog } from '../src/modelCatalogValidation.js';

test('exceptional shipped Spark label permits only its original identity and alias', () => {
    const catalog = bundledModelCatalog();
    const spark = catalog.agents.codex.find(row => row.id === 'gpt-5.3-codex-spark')!;
    assert.equal(spark.githubLabel, 'llm-codex-spark');
    assert.doesNotThrow(() => parseModelCatalog(catalog));
    spark.shortAlias = 'unrelated';
    assert.throws(() => parseModelCatalog(catalog), /invalid model catalog/);
});

test('withdrawing the shipped model does not make its primary or exceptional route available', () => {
    const catalog = bundledModelCatalog();
    const opus = catalog.agents.claude.find(row => row.githubLabel === 'llm-claude-opus55')!;
    catalog.agents.claude = catalog.agents.claude.filter(row => row !== opus);
    catalog.agents.claude.push({ ...opus, id:'claude-opus55', shortAlias:'fresh', githubLabel:'llm-claude-fresh' });
    assert.throws(() => parseModelCatalog(catalog), /invalid model catalog/);
    const second = bundledModelCatalog();
    const spark = second.agents.codex.find(row => row.id === 'gpt-5.3-codex-spark')!;
    second.agents.codex = second.agents.codex.filter(row => row !== spark);
    second.agents.codex.push({ ...spark, id:'gpt-future', githubLabel:'llm-codex-codex-spark' });
    assert.throws(() => parseModelCatalog(second), /invalid model catalog/);
});

test('two feed-only models cannot claim one qualified lookup even with distinct IDs, labels and aliases', () => {
    const catalog = bundledModelCatalog(), base = catalog.agents.claude[0];
    const a = { ...base, id:'claude-one', shortAlias:'two', githubLabel:'llm-claude-two' };
    const b = { ...base, id:'claude-two', shortAlias:'three', githubLabel:'llm-claude-three' };
    for (const order of [[a,b], [b,a]]) {
        const feed = bundledModelCatalog();
        feed.agents.claude.push(...order);
        assert.throws(() => parseModelCatalog(feed), /invalid model catalog/);
    }
});
