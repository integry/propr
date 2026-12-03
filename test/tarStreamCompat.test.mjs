import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { test } from 'node:test';
import { extract } from 'tar';
import { create } from 'tar/raw';

test('tar keeps its upstream identity in the installed package and lockfile', async () => {
    const require = createRequire(import.meta.url);
    const manifest = require('tar/package.json');
    const lock = JSON.parse(await readFile(new URL('../package-lock.json', import.meta.url), 'utf8'));
    const lockedTar = lock.packages['node_modules/tar'];

    assert.equal(manifest.name, 'tar');
    assert.match(manifest.version, /^8\.0\.5\+propr\.\d+$/);
    assert.equal(lockedTar.version, manifest.version);
    assert.equal(require('tar').extract, extract);
});

test('tar compatibility stream completes extraction and consumes trailing archive padding', async t => {
    const root = await mkdtemp(join(tmpdir(), 'propr-tar-stream-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const destination = join(root, 'output');
    await mkdir(destination);
    await mkdir(join(root, 'archive'));
    await writeFile(join(root, 'archive', 'keep.txt'), 'test data');
    await writeFile(join(root, 'archive', 'skip.txt'), 'filtered');

    await pipeline(
        async function* () {
            yield* Readable.fromWeb(create({ cwd: root }, ['archive']));
            yield Buffer.alloc(64 * 1024);
        },
        extract({ cwd: destination, strip: 1, filter: path => path.endsWith('keep.txt') }),
    );

    assert.equal(await readFile(join(destination, 'keep.txt'), 'utf8'), 'test data');
    await assert.rejects(readFile(join(destination, 'skip.txt')), { code: 'ENOENT' });
});
