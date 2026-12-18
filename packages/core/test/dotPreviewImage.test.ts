import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { DOT_PREVIEW_PNG_MAX_BASE64_LENGTH } from '@propr/shared';
import { sanitizeDotPreviewPng, stageDotPreviewPng } from '../src/agents/dot/dotPreviewImage.js';
import { dotPngFixture, pngChunk } from './dotPngFixture.js';

const body = (png = dotPngFixture()) => ({ pngBase64: png.toString('base64') });

test('only the static raster is kept from a valid bounded PNG', () => {
    assert.deepEqual(sanitizeDotPreviewPng(body(dotPngFixture({ marker: 'not publishable metadata' }))), body());
});

test('rejects malformed, noncanonical, animated, oversized, and non-image payloads', () => {
    const good = dotPngFixture();
    const badCrc = Buffer.from(good);
    badCrc[29] ^= 1;
    const failures = [
        body(Buffer.from('<svg/>')), body(good.subarray(0, -1)), body(badCrc),
        body(dotPngFixture({ width: 1921 })), body(dotPngFixture({ raster: Buffer.alloc(5000) })),
        body(dotPngFixture({ raster: Buffer.from([9, 3, 5, 8]) })), body(dotPngFixture({ trailingCompressed: true })),
        body(dotPngFixture({ extraChunk: pngChunk('acTL') })),
        body(Buffer.concat([good, Buffer.from('not PNG')])),
        { pngBase64: body().pngBase64 + '=' }, { pngBase64: 'A'.repeat(DOT_PREVIEW_PNG_MAX_BASE64_LENGTH + 4) },
        { ...body(), path: 'preview.png' }, { url: 'https://example.invalid/preview.png' },
    ];
    for (const value of failures) assert.throws(() => sanitizeDotPreviewPng(value), /Invalid Dot preview PNG/);
});

test('stages only the fixed path, never overwrites media or follows a symlink', async t => {
    const root = mkdtempSync(join(tmpdir(), 'dot-png-test-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const worktree = join(root, 'worktree');
    const outside = join(root, 'outside');
    mkdirSync(outside);
    mkdirSync(worktree);
    const propr = join(worktree, '.propr');
    symlinkSync(outside, propr, 'dir');
    await assert.rejects(stageDotPreviewPng(worktree, body()), /not an ordinary directory/);
    assert.equal(existsSync(join(outside, 'previews')), false);
    rmSync(propr);
    mkdirSync(propr);
    symlinkSync(outside, join(propr, 'previews'), 'dir');
    await assert.rejects(stageDotPreviewPng(worktree, body()), /not an ordinary directory/);
    rmSync(join(propr, 'previews'));
    await stageDotPreviewPng(worktree, body(dotPngFixture({ marker: 'metadata' })));
    const image = join(propr, 'previews', 'dot-worker.png');
    assert.deepEqual(readFileSync(image), dotPngFixture());
    await assert.rejects(stageDotPreviewPng(worktree, body()), /EEXIST/);
    rmSync(image);
    const protectedFile = join(outside, 'protected');
    writeFileSync(protectedFile, 'unchanged');
    symlinkSync(protectedFile, image);
    await assert.rejects(stageDotPreviewPng(worktree, body()), /EEXIST|ELOOP/);
    assert.equal(readFileSync(protectedFile, 'utf8'), 'unchanged');
});
