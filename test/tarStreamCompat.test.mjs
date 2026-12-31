import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { gzipSync } from 'node:zlib';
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
    assert.match(manifest.version, /^8\.2\.3\+propr\.\d+$/);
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


test('Repomix 1.20 reads its actual archive sink and rejects a bad gzip trailer', async t => {
    const root = await mkdtemp(join(tmpdir(), 'propr-repomix-tar-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const source = join(root, 'archive');
    const output = join(root, 'output');
    const failed = join(root, 'failed');
    await Promise.all([mkdir(source), mkdir(output), mkdir(failed)]);
    await writeFile(join(source, 'keep.txt'), 'test data');
    await writeFile(join(source, 'skip.png'), 'binary fixture');
    const chunks = [];
    for await (const chunk of Readable.fromWeb(create({ cwd: root }, ['archive']))) chunks.push(chunk);
    const valid = gzipSync(Buffer.concat([...chunks, Buffer.alloc(64 * 1024)]));
    let body = valid;
    const fetch = t.mock.method(globalThis, 'fetch', async url => {
        assert.equal(url, 'https://codeload.github.com/fixture/repository/tar.gz/main');
        return new Response(body, { headers: Buffer.isBuffer(body) ? { 'content-length': String(body.length) } : {} });
    });
    // Resolve the tar-consuming module from the exact installed Repomix package.
    const require = createRequire(import.meta.url);
    const archiveModule = pathToFileURL(join(dirname(require.resolve('repomix')), 'core/git/gitHubArchive.js'));
    const { downloadGitHubArchive } = await import(archiveModule.href);
    const repo = { owner: 'fixture', repo: 'repository', ref: 'main' };
    await downloadGitHubArchive(repo, output, { retries: 1 });
    assert.equal(await readFile(join(output, 'keep.txt'), 'utf8'), 'test data');
    await assert.rejects(readFile(join(output, 'skip.png')), { code: 'ENOENT' });
    body = Buffer.from(valid);
    body[body.length - 8] ^= 1; // corrupt gzip CRC, not the tar content
    await assert.rejects(downloadGitHubArchive(repo, failed, { retries: 1 }), /incorrect data check/);
    body = valid.subarray(0, valid.length - 4);
    await assert.rejects(downloadGitHubArchive(repo, failed, { retries: 1 }), /unexpected end of file/);
    const abort = new AbortController();
    let cancelled = false;
    body = new ReadableStream({
        start(controller) { controller.enqueue(valid.subarray(0, 20)); },
        cancel() { cancelled = true; },
    });
    await assert.rejects(downloadGitHubArchive(repo, failed, { retries: 1, signal: abort.signal, timeout: 5000 }, () => {
        abort.abort(new Error('fixture abort'));
    }), /fixture abort/);
    assert.equal(cancelled, true);
    assert.equal(fetch.mock.callCount(), 4);
});


test('node-gyp installs synthetic headers via its legacy stream and verifies the complete checksum', { skip: process.platform === 'win32' }, async t => {
    const root = await mkdtemp(join(tmpdir(), 'propr-node-gyp-tar-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const version = process.versions.node;
    const dir = `node-v${version}`;
    const source = join(root, dir, 'include', 'node');
    await mkdir(source, { recursive: true });
    await writeFile(join(source, 'fixture.h'), 'synthetic header');
    await writeFile(join(source, 'skip.txt'), 'not a header');
    const chunks = [];
    for await (const chunk of Readable.fromWeb(create({ cwd: root }, [dir]))) chunks.push(chunk);
    const archive = gzipSync(Buffer.concat([...chunks, Buffer.alloc(64 * 1024)]));
    const filename = `${dir}-headers.tar.gz`;
    const checksum = createHash('sha256').update(archive).digest('hex');
    let badChecksum = false;
    const paths = [];
    const server = createServer((request, response) => {
        paths.push(request.url);
        if (request.url === `/v${version}/${filename}`) {
            response.writeHead(200, { 'content-length': archive.length });
            response.end(archive);
        } else if (request.url === `/v${version}/SHASUMS256.txt`) {
            response.end(`${badChecksum ? '0'.repeat(64) : checksum}  ${filename}\n`);
        } else {
            response.writeHead(404).end();
        }
    });
    t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const require = createRequire(import.meta.url);
    const cli = require.resolve('node-gyp/bin/node-gyp.js');
    const run = devDir => promisify(execFile)(process.execPath, [cli, 'install', `--target=${version}`, `--devdir=${devDir}`, `--dist-url=http://127.0.0.1:${server.address().port}`, '--loglevel=error'], {
        env: { PATH: process.env.PATH, HOME: root, NO_PROXY: '127.0.0.1', no_proxy: '127.0.0.1' }, timeout: 15_000,
    });
    const valid = join(root, 'valid');
    await run(valid);
    assert.equal(await readFile(join(valid, version, 'include', 'node', 'fixture.h'), 'utf8'), 'synthetic header');
    await assert.rejects(readFile(join(valid, version, 'include', 'node', 'skip.txt')), { code: 'ENOENT' });
    badChecksum = true;
    await assert.rejects(run(join(root, 'bad')), /local checksum.*not match remote/s);
    assert.deepEqual(paths, [`/v${version}/${filename}`, `/v${version}/SHASUMS256.txt`, `/v${version}/${filename}`, `/v${version}/SHASUMS256.txt`]);
});


test('direct extraction reports a late input error even if iterator cleanup stalls', async t => {
    const root = await mkdtemp(join(tmpdir(), 'propr-tar-late-error-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const source = join(root, 'archive');
    const output = join(root, 'output');
    await Promise.all([mkdir(source), mkdir(output)]);
    await writeFile(join(source, 'keep.txt'), 'test data');
    const chunks = [];
    for await (const chunk of Readable.fromWeb(create({ cwd: root }, ['archive']))) chunks.push(chunk);
    const error = new Error('fixture late input error');
    let cleanup = false;
    const iterator = {
        index: 0,
        async next() {
            if (this.index < chunks.length) return { value: chunks[this.index++], done: false };
            throw error;
        },
        return() { cleanup = true; return new Promise(() => {}); },
    };
    let timer;
    try {
        await assert.rejects(Promise.race([
            extract({ cwd: output, input: { [Symbol.asyncIterator]: () => iterator } }),
            new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('cleanup stalled')), 1000); }),
        ]), thrown => thrown === error);
    } finally { clearTimeout(timer); }
    assert.equal(cleanup, true);
});
