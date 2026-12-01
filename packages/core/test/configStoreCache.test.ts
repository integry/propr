import assert from 'node:assert/strict';
import { mock, test } from 'node:test';

const rows = new Map<string, string>();
const read = mock.fn(async (key: string) => rows.has(key) ? { value: rows.get(key) } : undefined);
const db = Object.assign(() => ({
    where: ({ key }: { key: string }) => ({ first: () => read(key) }),
    insert: ({ key, value }: { key: string; value: string }) => ({
        onConflict: () => ({ merge: async () => { rows.set(key, value); } }),
    }),
}), { fn: { now: () => new Date() } });
await mock.module('../src/db/connection.js', { namedExports: { db } });
const { enableConfigReadCache, getConfig, invalidateConfigReadCache, saveConfig } = await import('../src/config/configStore.js');

test('concurrent config reads share a query and saves invalidate the cached value', async () => {
    enableConfigReadCache();
    const key = 'repos_to_monitor';
    const original = [{ name: 'example/widgets', enabled: true }];
    rows.set(key, JSON.stringify(original));

    const [first, second] = await Promise.all([getConfig(key, [] as typeof original), getConfig(key, [] as typeof original)]);
    assert.equal(read.mock.callCount(), 1);
    first[0].enabled = false;
    assert.deepEqual(second, original);
    assert.deepEqual(await getConfig(key, []), original);

    await saveConfig(key, [{ ...original[0], enabled: false }]);
    assert.deepEqual(await getConfig(key, []), [{ ...original[0], enabled: false }]);
    assert.equal(read.mock.callCount(), 2);

    rows.delete(key);
    invalidateConfigReadCache();
    assert.deepEqual(await getConfig(key, []), []);
    assert.deepEqual(await getConfig(key, ['different fallback']), ['different fallback']);
    assert.equal(read.mock.callCount(), 3);
});
