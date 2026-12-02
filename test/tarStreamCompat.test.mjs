import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { test } from 'node:test';
import { extract } from 'tar';
import { create } from 'tar-v8';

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
