import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bundledModelCatalog, type CatalogModel } from '@propr/shared';
import { catalogPins, reconcileCatalogUpgrade } from '../src/config/modelCatalogUpgrade.js';
const model = (alias: string, id = 'gpt-' + alias): CatalogModel => ({ ...bundledModelCatalog().agents.codex[0], id, shortAlias: alias, githubLabel: 'llm-codex-' + alias });
test('upgrading preserves safe downloaded choices, not previous bundle retirements or keys now owned by a shipped model', () => {
    const base = bundledModelCatalog(), live = structuredClone(base), downloaded = structuredClone(base);
    const withdrawn = model('old-shipped'); base.agents.codex.push(withdrawn); downloaded.agents.codex.push(withdrawn);
    const safe = model('future-safe'); downloaded.agents.codex.push(safe, model('future-conflict'));
    const newLocal = model('future-conflict', 'gpt-new-shipped-id'); live.agents.codex.push(newLocal);
    downloaded.agents.codex[0].shortName = 'Cached metadata'; live.agents.codex[0].shortName = 'Shipped correction';
    downloaded.agents.codex[1].shortName = 'Feed correction';
    const out = reconcileCatalogUpgrade(base, downloaded, live).agents.codex;
    assert.ok(out.some(m => m.id === safe.id && m.githubLabel === safe.githubLabel));
    assert.ok(!out.some(m => m.id === withdrawn.id));
    assert.notEqual(out.find(m => m.id === 'gpt-future-conflict')?.shortAlias, 'future-conflict');
    assert.equal(out.find(m => m.shortAlias === 'future-conflict')?.id, newLocal.id);
    assert.equal(out[0].shortName, 'Shipped correction'); assert.equal(out[1].shortName, 'Feed correction');
    assert.deepEqual(reconcileCatalogUpgrade(base, downloaded, live).agents.dot, live.agents.dot);
});

test('a later feed cannot take an existing installed model’s explicit account alias through a colliding new ID', () => {
    const base = bundledModelCatalog(), first=structuredClone(base);
    first.agents.codex.push(model('saved-name','gpt-prior'));
    const installed=reconcileCatalogUpgrade(base,first,base);
    const next=structuredClone(base);
    next.agents.codex.unshift(model('other','codex-saved-name'),model('new-name','gpt-prior'));
    const updated=reconcileCatalogUpgrade(base,next,base,catalogPins(installed,base));
    assert.equal(updated.agents.codex.find(m=>m.id==='gpt-prior')?.shortAlias,'saved-name');
    assert.ok(!updated.agents.codex.some(m=>m.id==='codex-saved-name'));
});
