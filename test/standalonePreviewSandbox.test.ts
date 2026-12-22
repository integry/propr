import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { captureArgs, captureInLocalDocker, configuredPreviewImage, unpackMedia, type CaptureRequest } from '../src/jobs/previewSandbox.js';

const image = 'sha256:' + '1'.repeat(64);
const request: CaptureRequest = { sha: 'a'.repeat(40), types: ['image'], instructions: 'Project defaults', context: 'Show dark mode; $(exit 19)' };
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jCxoAAAAASUVORK5CYII=', 'base64');
const frame = (b: Buffer) => { const header = Buffer.alloc(4); header.writeUInt32BE(b.length); return Buffer.concat([header, b]); };

test('only an operator-selected image ID and local Docker may run; capture receives data, not shell arguments', () => {
    assert.throws(() => configuredPreviewImage({}), /provisioned/);
    assert.throws(() => configuredPreviewImage({ PROPR_PREVIEW_CAPTURE_IMAGE: 'latest' }), /provisioned/);
    assert.throws(() => configuredPreviewImage({ PROPR_PREVIEW_CAPTURE_IMAGE: image, DOCKER_HOST: 'tcp://other' }), /local/);
    assert.equal(configuredPreviewImage({ PROPR_PREVIEW_CAPTURE_IMAGE: image }), image);
    const args = captureArgs('fixture', image, request);
    assert.ok(args.includes('--network=none') && args.includes('--read-only') && args.includes('--pull=never') && args.includes('--cap-drop=ALL'));
    assert.ok(!args.some(a => a.startsWith('--volume') || a.startsWith('--mount')));
    assert.ok(args.includes('--env=PROPR_PREVIEW_CONTEXT=' + request.context));
    assert.ok(!args.at(-1)?.includes(request.context));
});

test('rejects missing types, wrong magic, truncated/trailing frames; accepts the requested media only', () => {
    assert.deepEqual(unpackMedia(frame(png), ['image']).get('image'), png);
    assert.throws(() => unpackMedia(frame(png), ['image', 'video']), /video/);
    assert.throws(() => unpackMedia(frame(png), ['video']), /video/);
    assert.throws(() => unpackMedia(frame(png).subarray(0, -1), ['image']), /image/);
    assert.throws(() => unpackMedia(Buffer.concat([frame(png), frame(png)]), ['image']), /unexpected/);
});

// Explicit offline integration: uses an already present Node + tar image;
// never builds/pulls, sends a provider request, or mounts a repository.
test('offline pinned Git archive renders in local Docker; branch stays untouched and missing video tools fail clearly',
    { skip: !process.env.PROPR_PREVIEW_TEST_IMAGE }, async () => {
        const image = configuredPreviewImage({ PROPR_PREVIEW_CAPTURE_IMAGE: process.env.PROPR_PREVIEW_TEST_IMAGE });
        const dir = await mkdtemp(join(tmpdir(), 'propr-preview-test-'));
        const git = (...args: string[]) => execFileSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], { cwd: dir });
        try {
            git('init', '-q'); await mkdir(join(dir, '.propr'));
            await writeFile(join(dir, '.propr/preview.sh'), [
                'set -eu',
                '[ "$PROPR_PREVIEW_CONTEXT" = ' + "'" + request.context + "'" + ' ]',
                '[ "$PROPR_PREVIEW_INSTRUCTIONS" = "Project defaults" ]',
                '[ "$PROPR_PREVIEW_TYPES" = image ]',
                '[ ! -e .git ] && [ ! -S /var/run/docker.sock ]',
                '[ -z "${GITHUB_TOKEN:-}" ] && [ -z "${GH_TOKEN:-}" ]',
                'printf %s ' + png.toString('base64') + ' | base64 -d > "$PROPR_PREVIEW_OUTPUT_DIR/preview.png"',
                'echo written-in-container > untracked',
            ].join('\n'));
            git('add', '.'); git('-c', 'user.name=fixture', '-c', 'user.email=fixture@localhost', 'commit', '-qm', 'one');
            const sha = git('rev-parse', 'HEAD').toString().trim();
            await writeFile(join(dir, '.propr/preview.sh'), 'exit 1\n');
            git('add', '.'); git('-c', 'user.name=fixture', '-c', 'user.email=fixture@localhost', 'commit', '-qm', 'two');
            const latest = git('rev-parse', 'HEAD').toString();
            const input = git('archive', '--format=tar.gz', '--prefix=integry-preview-fixture-' + sha.slice(0, 7) + '/', sha);
            const rendered = await captureInLocalDocker(image, input, { ...request, sha });
            assert.deepEqual(rendered.get('image'), png);
            assert.equal(git('rev-parse', 'HEAD').toString(), latest);
            assert.equal(git('status', '--porcelain').toString(), '');
            await assert.rejects(() => captureInLocalDocker(image, input, { ...request, sha, types: ['video'] }), /ffmpeg|recipe/);
        } finally { await rm(dir, { recursive: true, force: true }); }
    });

test('offline combined capture produces a decodable PNG and real H.264 MP4 from the same head',
    { skip: !process.env.PROPR_PREVIEW_TEST_VIDEO_IMAGE }, async () => {
        const image = configuredPreviewImage({ PROPR_PREVIEW_CAPTURE_IMAGE: process.env.PROPR_PREVIEW_TEST_VIDEO_IMAGE });
        const dir = await mkdtemp(join(tmpdir(), 'propr-preview-video-test-'));
        const git = (...args: string[]) => execFileSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], { cwd: dir });
        try {
            git('init', '-q'); await mkdir(join(dir, '.propr'));
            await writeFile(join(dir, '.propr/preview.sh'), [
                'set -eu',
                '[ "$PROPR_PREVIEW_TYPES" = image,video ]',
                '[ "$PROPR_PREVIEW_CONTEXT" = "show red" ] && color=red',
                'ffmpeg -v error -f lavfi -i "color=c=$color:s=64x64:r=10" -t 0.3 -threads 1 -c:v libx264 -pix_fmt yuv420p "$PROPR_PREVIEW_OUTPUT_DIR/preview.mp4"',
                'ffmpeg -v error -i "$PROPR_PREVIEW_OUTPUT_DIR/preview.mp4" -frames:v 1 -threads 1 "$PROPR_PREVIEW_OUTPUT_DIR/preview.png"',
            ].join('\n'));
            git('add', '.'); git('-c', 'user.name=fixture', '-c', 'user.email=fixture@localhost', 'commit', '-qm', 'one');
            const sha = git('rev-parse', 'HEAD').toString().trim();
            const archive = git('archive', '--format=tar.gz', '--prefix=integry-preview-fixture-' + sha.slice(0, 7) + '/', sha);
            const rendered = await captureInLocalDocker(image, archive, { sha, types: ['image', 'video'], context: 'show red', instructions: '' });
            for (const [type, codec] of [['image', 'png'], ['video', 'h264']] as const) {
                const probe = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_name,width,height', '-of', 'json', 'pipe:0'],
                    { input: rendered.get(type) }).toString());
                assert.deepEqual(probe.streams[0], { codec_name: codec, width: 64, height: 64 });
            }
            assert.equal(git('status', '--porcelain').toString(), '');
        } finally { await rm(dir, { recursive: true, force: true }); }
    });
