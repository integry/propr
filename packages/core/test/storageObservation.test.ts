import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { observeStorage } from '../src/storage/observation.js';

// Plain fixture files, not databases. Reject any non-directory open before it
// occurs; this regression does not rely on holding or dropping database locks.
test('storage observation uses only pinned directory handles, including database-like roots', { skip: process.platform !== 'linux' }, async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'storage-observation-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const cache = path.join(root, 'cache');
  await fs.mkdir(cache);
  const database = path.join(root, 'fixture.sqlite');
  const wal = `${database}-wal`;
  const shm = `${database}-shm`;
  const nested = path.join(cache, 'artifact');
  for (const file of [database, wal, shm, nested]) await fs.writeFile(file, 'ordinary fixture');
  await fs.link(database, path.join(cache, 'duplicate'));
  await fs.symlink(wal, path.join(cache, 'symlink'));
  const expected = (await Promise.all([database, wal, shm, cache, nested].map(file => fs.lstat(file))))
    .reduce((sum, stat) => sum + stat.blocks * 512, 0);
  const capacity = await fs.statfs(root);
  const open = fs.open.bind(fs);
  const statfs = fs.statfs.bind(fs);
  const attemptedFlags: unknown[] = [];
  t.mock.method(fs, 'open', async (target: Parameters<typeof fs.open>[0], flags: Parameters<typeof fs.open>[1], mode?: Parameters<typeof fs.open>[2]) => {
    attemptedFlags.push(flags);
    assert.equal(typeof flags, 'number');
    assert.equal((flags as number) & (constants.O_DIRECTORY | constants.O_NOFOLLOW), constants.O_DIRECTORY | constants.O_NOFOLLOW);
    return open(target, flags, mode);
  });
  t.mock.method(fs, 'statfs', async (target: string) => {
    assert.match(target, /^\/proc\/self\/fd\/\d+$/);
    assert.ok((await fs.stat(target)).isDirectory());
    return statfs(target);
  });
  const result = await observeStorage('fixture', [
    ...[database, wal, shm].map(file => ({ category: 'database_config' as const, path: file })),
    { category: 'repository_caches', path: cache },
    { category: 'logs_artifacts', path: path.join(root, 'missing') },
  ]);
  assert.ok(attemptedFlags.length > 0);
  assert.ok(attemptedFlags.every(flags => typeof flags === 'number' && Boolean(flags & constants.O_DIRECTORY)));
  assert.equal(result.ownedBytes, expected);
  assert.equal(result.categories.find(value => value.category === 'database_config')?.state, 'complete');
  assert.equal(result.categories.find(value => value.category === 'repository_caches')?.state, 'partial');
  assert.equal(result.categories.find(value => value.category === 'logs_artifacts')?.state, 'unknown');
  assert.equal(result.filesystems.length, 1);
  assert.equal(result.filesystems[0].totalBytes, capacity.blocks * capacity.bsize);
  assert.ok(!JSON.stringify(result).includes(root));
  assert.equal((await observeStorage('fixture', [{ category: 'repository_caches', path: cache }], { maxEntries: 1 })).categories[0].state, 'partial');
});
