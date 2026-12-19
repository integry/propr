import { mintedCloneToken } from './fixtures/mintedCloneToken.js';
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { text } from 'node:stream/consumers';
import { after, test } from 'node:test';
import { closeConnection } from '../packages/core/src/db/connection.ts';
after(closeConnection);
import { AgentRunSpecBuilder, agentRunNetwork } from '../packages/core/src/agents/runtime/agentRunSpec.ts';
import { SpritesRuntime } from '../packages/core/src/agents/runtime/spritesRuntime.ts';
import { buildAgentRunRepoSetup } from '../packages/core/src/claude/docker/repoSetupWrapper.ts';
import { WORKSPACE_DIRECT_AGENT_LAUNCH, WORKSPACE_TRANSPORT_SCRIPT, WORKSPACE_TRANSPORT_TOKEN_ENV } from '../packages/core/src/git/workspaceTransportScript.ts';
import { CloneWorkspaceTransport } from '../packages/core/src/git/workspaceCloneTransport.ts';
import { SpritePool } from '../packages/core/src/agents/runtime/sprites/spritesProvisioning.ts';
import { CLAUDE_JSON_SEED_CONTAINER_PATH } from '../packages/core/src/claude/docker/claudeConfigSeed.ts';
import Redis from 'ioredis-mock';
import { CLAUDE_CODE_CONNECTOR_SETTINGS_ARGS, spritePoolKey } from '@propr/shared';
import { claudeDiagnosticTask, claudeConnectorInit } from './helpers/claudeConnectorPolicy.js';
import { FakeSprites, FakeSpriteOrganization } from './helpers/fakeSprites.ts';

const markerDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sprite-runtime-'));
const installationDir = () => fs.mkdtempSync(path.join(markerDir, 'install-'));
after(() => fs.rmSync(markerDir, { recursive: true, force: true }));
const token = 'test-org-secret';
// No configured runtime packages; the real loader would read the (unmigrated) test database.
const noPackages = async () => [];
function fixture() {
    const client = new FakeSprites();
    const runtime = new SpritesRuntime(client, { PROPR_SPRITES_TOKEN: token }, undefined, noPackages);
    const builder = new AgentRunSpecBuilder({
        name: 'test', stdin: true, agentType: 'antigravity', image: 'test', network: agentRunNetwork('bridge'), user: '0:0',
        workspace: { hostPath: '/unused', containerPath: '/home/node/workspace', readOnly: false, mode: 'clone',
            clone: { remote: 'unused', baseRef: 'base', baseCommit: 'unused', branch: 'test', resultDir: '/tmp/propr-workspace-result', script: WORKSPACE_TRANSPORT_SCRIPT } },
    }).command('agy', '--version');
    return { runtime, client, builder };
}

test('a lease lasts through result retrieval and release wipes the separate tmp disk before restoring the checkpoint once', async () => {
    const { runtime, client, builder } = fixture();
    const run = runtime.start(builder.build());
    assert.equal((await run.wait()).exitCode, 0);
    const sprite = client.created[0];
    assert.deepEqual(sprite.events, ['checkpoint', 'restore', 'launch']);
    for (const name of ['/home/node/workspace/change', '/opt/propr/result/result.bundle',
        '/opt/propr/run/tmp/propr-antigravity-home/.gemini/antigravity-cli/antigravity-oauth-token', '/tmp/claude-logs/run', '/tmp/scratch/run']) {
        sprite.files.set(name, Buffer.from('private'));
    }
    assert.equal((await run.readFile!('/tmp/propr-workspace-result/result.bundle'))?.toString(), 'private');
    const concurrent = runtime.start(builder.build());
    await concurrent.wait();
    assert.equal(client.created.length, 2);
    await Promise.all([run.release!(), run.release!()]);
    assert.equal((await run.inspect()).liveness, 'stopped', 'dispatch stop evidence survives transport release');
    assert.deepEqual(sprite.files, sprite.baseline);
    assert.deepEqual(sprite.events.slice(-4), ['launch', 'restart', 'wipe', 'restore']);
    const next = runtime.start(builder.build());
    await next.wait();
    assert.equal(sprite.launches.length, 2);
    await Promise.all([next.release!(), concurrent.release!()]);
});

test('the default pool runs two active tasks on distinct Sprites', { timeout: 5000 }, async t => {
    const { builder } = fixture();
    const provider = new FakeSpriteOrganization();
    provider.setup = sprite => { sprite.hold = true; };
    const redis = new Redis({ port: 9015 });
    const runtime = new SpritesRuntime(provider, { DATA_DIR: installationDir(), PROPR_SPRITES_TOKEN: token }, redis, noPackages);
    const first = runtime.start({ ...builder.build(), name: 'first' });
    const second = runtime.start({ ...builder.build(), name: 'second' });
    t.after(async () => {
        await Promise.all([first.stop(), second.stop()]);
        await Promise.all([first.release!(), second.release!()]);
        await runtime.close();
    });
    const runners = spritePoolKey() + ':runners';
    while (Object.values(await redis.hgetall(runners)).filter(phase => phase === 'inUse').length < 2) {
        await new Promise(resolve => setTimeout(resolve, 5));
        t.signal.throwIfAborted();
    }
    assert.equal(provider.created.length, 2);
    await Promise.all(provider.created.map(sprite => sprite.launched.promise));
    assert.equal(new Set(provider.created.map(sprite => sprite.name)).size, 2);
    assert.ok(await first.isAlive());
    assert.ok(await second.isAlive());
});

test('a run at the shared cap reports its wait and excludes it from compute usage', { timeout: 5000 }, async t => {
    const { builder } = fixture();
    const provider = new FakeSpriteOrganization();
    const runtime = new SpritesRuntime(provider, { DATA_DIR: installationDir(), PROPR_SPRITES_TOKEN: token, PROPR_SPRITES_MAX: '1' }, new Redis(), noPackages);
    t.after(() => runtime.close());
    let now = Date.now();
    t.mock.method(Date, 'now', () => now);
    provider.setup = sprite => {
        const restore = sprite.restoreCheckpoint.bind(sprite);
        sprite.restoreCheckpoint = async id => {
            now += 100;
            return restore(id);
        };
        const spawn = sprite.spawn.bind(sprite);
        sprite.spawn = (...args) => {
            now += 50;
            return spawn(...args);
        };
        now += 200;
    };
    const first = runtime.start(builder.build());
    const cold = await first.wait();
    assert.equal(cold.computeUsage!.provisioningMs, 200);
    assert.equal(cold.computeUsage!.restoreMs, 100);
    assert.equal(cold.computeUsage!.queueMs, 0);
    assert.equal(cold.computeUsage!.wallTimeMs, 350);
    const next = runtime.start(builder.build(), { timeout: 500 });
    const message = await new Promise<string>(resolve => next.stderr.once('data', chunk => resolve(String(chunk))));
    assert.match(message, /Waiting for a Sprite/);
    assert.deepEqual((await next.inspect()).diagnostics, ['Waiting for a Sprite']);
    now += 1200; // Capacity wait before the previous run begins its restore.
    await first.release!();
    const warm = await next.wait();
    assert.equal(warm.exitCode, 0);
    assert.equal(warm.computeUsage?.provisioningMs, 0);
    assert.equal(warm.computeUsage!.restoreMs, 100);
    assert.equal(warm.computeUsage!.queueMs, 1300);
    assert.equal(warm.computeUsage!.wallTimeMs, 150);
    assert.equal(provider.created.length, 1);
    await next.release!();
    now += 10_000; // Idle time between runs is outside both checkout and preparation.
    const idle = runtime.start(builder.build());
    assert.equal((await idle.wait()).computeUsage!.wallTimeMs, 150);
    await idle.release!();
});

test('a task waiting after a Redis reset reports the Sprite recovery wait and can be cancelled', { timeout: 5000 }, async t => {
    const { builder } = fixture();
    const provider = new FakeSpriteOrganization();
    const redis = new Redis({ port: 9002 });
    const runtime = new SpritesRuntime(provider, { DATA_DIR: installationDir(), PROPR_SPRITES_TOKEN: token }, redis, noPackages);
    t.after(() => runtime.close());
    await runtime.initialize();
    t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 10, 29, 12) });
    await redis.flushall();
    const cancellation = new AbortController();
    const run = runtime.start(builder.build(), { signal: cancellation.signal });
    const stopped = assert.rejects(run.wait(), /cancelled/);
    const output = await new Promise<string>(resolve => run.stderr.once('data', chunk => resolve(String(chunk))));
    const message = 'Waiting for Sprite capacity (up to 171 s)…';
    assert.equal(output, message + '\n');
    assert.deepEqual((await run.inspect()).diagnostics, [message]);
    assert.deepEqual(provider.created, []);
    cancellation.abort(new Error('cancelled'));
    await stopped;
});

test('lease loss stops the holder while a concurrent sweep preserves its running session', { timeout: 12_000 }, async t => {
    const { builder } = fixture();
    const provider = new FakeSpriteOrganization();
    const launched = Promise.withResolvers<void>();
    provider.setup = sprite => {
        sprite.hold = true;
        void sprite.launched.promise.then(launched.resolve);
    };
    const redis = new Redis({ port: 9001 });
    const environment = { DATA_DIR: installationDir(), PROPR_SPRITES_TOKEN: token };
    const holder = new SpritesRuntime(provider, environment, redis, noPackages);
    const cleaner = new SpritesRuntime(provider, environment, redis, noPackages);
    t.after(() => Promise.all([holder.close(), cleaner.close()]));
    const run = holder.start(builder.build());
    await launched.promise;
    const sprite = provider.created[0];
    (await provider.getSprite(sprite.name)).createdAt = new Date(1);
    await redis.del(spritePoolKey() + ':lease:' + sprite.name);
    await cleaner.initialize();
    assert.deepEqual(provider.deleted, []);
    assert.equal((await sprite.listSessions()).length, 1);
    await assert.rejects(run.wait(), /lease expired/);
    assert.deepEqual(await sprite.listSessions(), []);
    assert.deepEqual(provider.deleted, []);
});

test('closing the runtime deletes idle Sprites once and leaves leased Sprites until release', async () => {
    const { runtime, client, builder } = fixture();
    const idle = runtime.start(builder.build());
    await idle.wait();
    const leased = runtime.start(builder.build());
    await leased.wait();
    await idle.release!();
    await Promise.all([runtime.close(), runtime.close()]);
    assert.deepEqual(client.deleted, [client.created[0].name]);
    assert.throws(() => runtime.start(builder.build()), /closed/);
    await leased.release!();
    assert.deepEqual(client.deleted, client.created.map(sprite => sprite.name));
    assert.equal(client.created.length, 2);
});

test('closing during a failed restore discards the Sprite without provisioning a replacement', async () => {
    const { runtime, client, builder } = fixture();
    const run = runtime.start(builder.build());
    await run.wait();
    const restoring = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    client.created[0].restoreCheckpoint = async () => {
        restoring.resolve();
        await resume.promise;
        throw new Error('restore failed');
    };
    const released = run.release!();
    await restoring.promise;
    await runtime.close();
    resume.resolve();
    await released;
    assert.equal(client.created.length, 1);
    assert.deepEqual(client.deleted, [client.created[0].name]);
});

test('a failed or killed run restores before reuse and a failed restore destroys and reprovisions', async () => {
    const { runtime, client, builder } = fixture();
    client.setup = sprite => { sprite.exitCode = 19; };
    const failed = runtime.start(builder.build());
    assert.equal((await failed.wait()).exitCode, 19);
    await failed.release!();
    const sprite = client.created[0];
    sprite.hold = true;
    sprite.launched = Promise.withResolvers<void>();
    const killed = runtime.start(builder.build());
    await sprite.launched.promise;
    await killed.stop();
    await assert.rejects(killed.wait());
    await killed.release!();
    assert.equal(sprite.events.filter(event => event === 'restore').length, 3);
    sprite.hold = false;
    const last = runtime.start(builder.build());
    await last.wait();
    sprite.failRestore = true;
    await last.release!();
    assert.deepEqual(client.deleted, [sprite.name]);
    const next = runtime.start(builder.build());
    await next.wait();
    await next.release!();
    assert.equal(client.created[1].launches.length, 1);
});

test('a failed tmp wipe discards the Sprite before another lease', async () => {
    const { runtime, client, builder } = fixture();
    const run = runtime.start(builder.build());
    await run.wait();
    const sprite = client.created[0];
    sprite.failWipe = true;
    await run.release!();
    assert.deepEqual(sprite.events.slice(-2), ['restart', 'wipe']);
    assert.deepEqual(client.deleted, [sprite.name]);
    const next = runtime.start(builder.build());
    await next.wait();
    assert.equal(client.created[1].launches.length, 1);
    await next.release!();
});

test('Sprite setup links the Node that Sprites 2 manages with mise onto the root PATH', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mise-node-'));
    try {
        const installs = path.join(dir, 'installs');
        const tools = path.join(dir, 'tools');
        fs.mkdirSync(tools);
        for (const command of ['dirname', 'basename', 'sort', 'tail', 'cut', 'ln', 'rm', 'chmod']) {
            fs.symlinkSync(execFileSync('/bin/sh', ['-c', `command -v ${command}`], { encoding: 'utf8' }).trim(), path.join(tools, command));
        }
        for (const version of ['22.1.0', '26.10.0', '26']) {
            fs.mkdirSync(path.join(installs, 'node', version, 'bin'), { recursive: true });
            // Like npm's launcher, npm and npx locate their files relative to the path they were started as.
            fs.writeFileSync(path.join(installs, 'node', version, 'bin', 'node'), `#!/bin/sh\necho ${version}\n`, { mode: 0o755 });
            for (const bin of ['npm', 'npx']) fs.writeFileSync(path.join(installs, 'node', version, 'bin', bin), '#!/bin/sh\necho "$(dirname "$0")" "$@"\n', { mode: 0o755 });
        }
        const link = (mise: string, target: string, pathDirs = tools) => {
            fs.mkdirSync(target);
            const result = spawnSync('/bin/bash', ['-c', 'source scripts/sprites-agent-setup.sh; link_mise_node "$1" "$2" "$3"', 'test', mise, installs, target],
                { env: { PATH: pathDirs }, encoding: 'utf8' });
            assert.equal(result.status, 0, result.stderr);
            // node is a link; npm and npx run from their own directory, wherever they are started.
            const run = (bin: string) => spawnSync(path.join(target, bin), ['install', 'x y'], { encoding: 'utf8' }).stdout.trim();
            return Object.fromEntries(fs.readdirSync(target).map(bin => [bin, bin === 'node' ? fs.readlinkSync(path.join(target, bin)) : run(bin)]));
        };
        const bin = (version: string) => path.join(installs, 'node', version, 'bin');
        fs.mkdirSync(bin('z-unusable'), { recursive: true });
        fs.writeFileSync(path.join(bin('z-unusable'), 'node'), 'unusable', { mode: 0o644 });
        // No usable mise: the newest installed version.
        assert.deepEqual(link(path.join(dir, 'no-mise'), path.join(dir, 'a')),
            { node: path.join(bin('26.10.0'), 'node'), npm: `${bin('26.10.0')} install x y`, npx: `${bin('26.10.0')} install x y` });
        // mise names the version in use.
        const mise = path.join(dir, 'mise');
        fs.writeFileSync(mise, `#!/bin/sh\n[ "$1 $2" = "which node" ] && echo ${path.join(bin('22.1.0'), 'node')}\n`, { mode: 0o755 });
        assert.deepEqual(link(mise, path.join(dir, 'b')),
            { node: path.join(bin('22.1.0'), 'node'), npm: `${bin('22.1.0')} install x y`, npx: `${bin('22.1.0')} install x y` });
        // A node already on PATH (Sprites 1 after link_sprite_node) is left alone.
        assert.deepEqual(link(mise, path.join(dir, 'c'), `${path.join(installs, 'node', '26', 'bin')}:${tools}`), {});
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('Sprite setup rebuilds Agent Tank node-pty with the active npm tree through wrappers and direct links', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sprite-agent-tank-'));
    try {
        const real = path.join(root, 'mise', 'node with spaces');
        const target = path.join(root, 'shared', 'bin');
        const npmPrefix = path.join(root, 'agent npm');
        const bin = path.join(root, 'agent bin');
        const npmBin = path.join(real, 'lib/node_modules/npm/bin');
        const nodeGyp = path.join(real, 'lib/node_modules/npm/node_modules/node-gyp/bin/node-gyp.js');
        for (const dir of [path.join(real, 'bin'), target, npmBin, path.dirname(nodeGyp), path.join(npmPrefix, 'bin'), bin]) fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(nodeGyp, 'synthetic bundled build tool');
        fs.writeFileSync(path.join(npmBin, 'npm-cli.js'), `#!/bin/sh
while [ "$#" -gt 0 ]; do
    if [ "$1" = --prefix ]; then shift; mkdir -p "$1/lib/node_modules/agent-tank/node_modules/node-pty"; exit; fi
    shift
done
exit 1
`, { mode: 0o755 });
        const launcher = path.join(real, 'bin/npm');
        fs.writeFileSync(launcher, '#!/bin/sh\nexec "$(dirname "$0")/../lib/node_modules/npm/bin/npm-cli.js" "$@"\n', { mode: 0o755 });
        const misleading = path.join(target, '../node_modules/node-gyp/bin/node-gyp.js');
        fs.mkdirSync(path.dirname(misleading), { recursive: true });
        fs.writeFileSync(misleading, 'not part of the selected npm');
        fs.writeFileSync(path.join(real, 'bin/node'), `#!/bin/sh
[ "$1" != -e ] || exit 1
[ "$(readlink -f "$1")" = "$FIXTURE_NODE_GYP" ] && [ "$2" = rebuild ] || exit 1
printf 'rebuilt\n' > "$FIXTURE_TRACE"
`, { mode: 0o755 });
        fs.writeFileSync(path.join(npmPrefix, 'bin/agent-tank'), '#!/bin/sh\necho 1.2.3\n', { mode: 0o755 });
        for (const tool of ['make', 'g++']) fs.writeFileSync(path.join(target, tool), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
        const pathEnv = { PATH: `${target}:/usr/bin:/bin`, FIXTURE_NODE_GYP: nodeGyp, FIXTURE_TRACE: path.join(root, 'trace') };
        const wrap = spawnSync('/bin/bash', ['-c', 'source scripts/sprites-agent-setup.sh; link_node_dir "$1" "$2"', 'test', path.join(real, 'bin'), target],
            { env: pathEnv, timeout: 5000, encoding: 'utf8' });
        assert.equal(wrap.status, 0, wrap.stderr);
        assert.equal(fs.lstatSync(path.join(target, 'npm')).isSymbolicLink(), false);
        const run = (runtimePath: string) => spawnSync('/bin/bash', ['-c', `
            source scripts/sprites-agent-setup.sh
            apt-get() { exit 91; }
            ln() { [ "\${!#}" = /usr/local/bin/agent-tank ] || command ln "$@"; }
            npm_prefix="$1"; bin_dir="$2"
            pin_agent_tank 1.2.3
        `, 'test', npmPrefix, bin], { env: { ...pathEnv, PATH: runtimePath }, timeout: 5000, encoding: 'utf8' });
        const wrapped = run(pathEnv.PATH);
        assert.equal(wrapped.status, 0, wrapped.stderr);
        assert.equal(fs.readFileSync(pathEnv.FIXTURE_TRACE, 'utf8'), 'rebuilt\n');
        fs.rmSync(path.join(npmPrefix, 'lib/node_modules/agent-tank/.propr-installed'));
        fs.rmSync(pathEnv.FIXTURE_TRACE);
        fs.rmSync(launcher);
        fs.symlinkSync('../lib/node_modules/npm/bin/npm-cli.js', launcher);
        const direct = run(`${path.join(real, 'bin')}:${pathEnv.PATH}`);
        assert.equal(direct.status, 0, direct.stderr);
        assert.equal(fs.readFileSync(pathEnv.FIXTURE_TRACE, 'utf8'), 'rebuilt\n');
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('Sprite setup accepts an explicit sudo denial and refuses grants or unknown output', () => {
    const check = (listing: string, status: number) => spawnSync('bash', ['-c',
        'source scripts/sprites-agent-setup.sh; sudo() { echo "$listing"; return "$status"; }; verify_node_sudo',
    ], { env: { ...process.env, listing, status: String(status) }, encoding: 'utf8' });
    for (const status of [0, 1]) assert.equal(check('User node is not allowed to run sudo on sprite.', status).status, 0);
    assert.match(check('User node may run the following commands on sprite:', 0).stderr, /node has sudo privileges/);
    assert.match(check('unable to read sudoers', 1).stderr, /could not verify sudo privileges/);
});

test('Sprite setup continues and warns when Chromium apt update or install fails', () => {
    // The Warning: prefix makes the worker log it (spritesProvisioning.ts) instead of it only reaching setup stderr.
    const warning = 'ProPR Sprite setup: Warning: Chromium libraries could not be installed; visual previews on this Sprite will be unavailable';
    for (const failure of ['update', 'install']) {
        const result = spawnSync('bash', ['-c', `
            source scripts/sprites-agent-setup.sh
            apt-get() { echo "apt-get $1"; [ "$1" != "$APT_FAILURE" ]; }
            install_chromium_dependencies
            echo 'setup continued'
        `], { env: { ...process.env, APT_FAILURE: failure }, encoding: 'utf8' });
        assert.equal(result.status, 0, result.stderr);
        assert.equal(result.stdout.trim(), 'setup continued');
        const lines = result.stderr.trim().split('\n');
        assert.deepEqual(lines.filter(line => line === warning), [warning]);
        assert.deepEqual(lines.filter(line => line.startsWith('apt-get ')),
            failure === 'update' ? ['apt-get update'] : ['apt-get update', 'apt-get install']);
    }
});

test('Sprite setup installs proportional fonts and warns when sans-serif does not resolve to one', () => {
    for (const [fontMatch, warns] of [
        [':DejaVu Sans', false],
        ['0:Liberation Sans', false],
        ['100:Liberation Mono', true],
        ['', true],
    ] as const) {
        const result = spawnSync('bash', ['-c', `
            source scripts/sprites-agent-setup.sh
            apt-get() { if [ "$1" = install ]; then printf 'installed %s\\n' "$@"; fi; }
            fc-match() {
                [ "$*" = '-f %{spacing}:%{family} sans-serif' ] || return 1
                printf '%s' "$FONT_MATCH"
            }
            install_chromium_dependencies
        `], { env: { ...process.env, FONT_MATCH: fontMatch }, encoding: 'utf8' });
        assert.equal(result.status, 0, result.stderr);
        for (const pkg of ['fontconfig', 'fonts-dejavu-core', 'fonts-liberation', 'fonts-noto-color-emoji', 'libnss3', 'libgbm1']) {
            assert.ok(result.stderr.split('\n').includes(`installed ${pkg}`), `expected to install ${pkg}`);
        }
        // ffmpeg is the pinned static build (install_static_ffmpeg), not the distribution's package.
        assert.ok(!result.stderr.split('\n').includes('installed ffmpeg'), result.stderr);
        assert.equal(result.stderr.includes('Warning: could not verify a proportional sans-serif font'), warns, result.stderr);
    }
});

test('Sprite setup installs the pinned static ffmpeg only when its SHA-256 matches, and never fails setup', () => {
    const work = fs.mkdtempSync(path.join(os.tmpdir(), 'sprite-static-ffmpeg-'));
    try {
        const version = 'n9.9-1-gabc';
        const archive = `ffmpeg-${version}-linux64-gpl-9.9`;
        const tarball = path.join(work, 'fixture.tar.xz');
        execFileSync('python3', ['-I', '-c', `
import io, sys, tarfile
archive, version, out = sys.argv[1:]
data = ('#!/bin/sh\\necho "ffmpeg version ' + version + '-20261130 Copyright"\\n').encode()
with tarfile.open(out, 'w:xz') as tar:
    info = tarfile.TarInfo(archive + '/bin/ffmpeg'); info.size = len(data); info.mode = 0o755
    tar.addfile(info, io.BytesIO(data))
`, archive, version, tarball]);
        const sha256 = execFileSync('sha256sum', [tarball], { encoding: 'utf8' }).split(' ')[0];
        const run = (checksum: string, machine = 'x86_64') => {
            const target = path.join(work, `ffmpeg-${checksum.slice(0, 8)}-${machine}`);
            const result = spawnSync('bash', ['-c', `
                source scripts/sprites-agent-setup.sh
                uname() { echo "$MACHINE"; }
                curl() { echo "curl $*" >&2; while [ "$1" != -o ]; do shift; done; cp "$FIXTURE" "$2"; }
                install_static_ffmpeg "$VERSION" autobuild-2026-11-30-12-45 "$ARCHIVE" "$SHA" "$TARGET"
                install_static_ffmpeg "$VERSION" autobuild-2026-11-30-12-45 "$ARCHIVE" "$SHA" "$TARGET"
                echo 'setup continued'
            `], { env: { ...process.env, MACHINE: machine, FIXTURE: tarball, VERSION: version, ARCHIVE: archive, SHA: checksum, TARGET: target }, encoding: 'utf8' });
            assert.equal(result.status, 0, result.stderr);
            assert.equal(result.stdout.trim(), 'setup continued');
            return { stderr: result.stderr, installed: fs.existsSync(target) };
        };

        const ok = run(sha256);
        assert.ok(ok.installed, ok.stderr);
        // The second call finds the pinned version installed and downloads nothing.
        const downloads = ok.stderr.split('\n').filter(line => line.startsWith('curl '));
        assert.equal(downloads.length, 1, ok.stderr);
        assert.ok(downloads[0].includes(`https://github.com/FFmpeg-Builds/FFmpeg-Builds/releases/download/autobuild-2026-11-30-12-45/${archive}.tar.xz`), downloads[0]);

        const mismatch = run('0'.repeat(64));
        assert.equal(mismatch.installed, false);
        assert.match(mismatch.stderr, /Warning: static ffmpeg n9\.9-1-gabc archive checksum mismatch; video previews on this Sprite will be unavailable/);

        const arm = run(sha256, 'aarch64');
        assert.equal(arm.installed, false);
        assert.match(arm.stderr, /Warning: the pinned static ffmpeg is x86_64 only; video previews on this aarch64 Sprite will be unavailable/);
        assert.doesNotMatch(arm.stderr, /^curl /m);
    } finally {
        fs.rmSync(work, { recursive: true, force: true });
    }
});

test('Sprite setup bounds the static ffmpeg download well inside the setup timeout, then warns and continues', async () => {
    const setup = fs.readFileSync('scripts/sprites-agent-setup.sh', 'utf8');
    const value = (name: string) => Number(setup.match(new RegExp(`^${name}=(\\d+)$`, 'm'))?.[1]);
    const attempt = value('FFMPEG_ATTEMPT_MAX_SECONDS'), window = value('FFMPEG_RETRY_WINDOW_SECONDS');
    // Worst case (an attempt starting as the retry window closes) leaves most of the worker's 20-minute setup timeout.
    assert.ok(attempt > 0 && window > 0 && attempt + window <= 6 * 60, `${attempt} + ${window}`);
    const provisioning = fs.readFileSync('packages/core/src/agents/runtime/sprites/spritesProvisioning.ts', 'utf8');
    assert.match(provisioning, /'\/sprites-agent-setup\.sh', dir\],\s*\{ signal, timeout: 20 \* 60_000 \}/);

    // A server that accepts the connection and never answers: real curl with shortened limits.
    const net = await import('node:net');
    const sockets: import('node:net').Socket[] = [];
    const server = net.createServer(socket => { sockets.push(socket); });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const work = fs.mkdtempSync(path.join(os.tmpdir(), 'sprite-ffmpeg-stall-'));
    try {
        const { port } = server.address() as import('node:net').AddressInfo;
        const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/_proxy$/i.test(name)));
        const started = Date.now();
        const result = await new Promise<{ status: number | null; stdout: string; stderr: string }>(resolve => {
            const child = spawn('bash', ['-c', `
                source scripts/sprites-agent-setup.sh
                uname() { echo x86_64; }
                FFMPEG_ATTEMPT_MAX_SECONDS=2 FFMPEG_RETRY_WINDOW_SECONDS=3
                curl() { echo "curl $*" >&2; command curl "\${@:1:$#-1}" "$STALL_URL"; }
                install_static_ffmpeg n9.9-1-gabc autobuild-2026-11-30-12-45 ffmpeg-n9.9-1-gabc-linux64-gpl-9.9 "$(printf '0%.0s' {1..64})" "$TARGET"
                echo 'setup continued'
            `], { env: { ...env, STALL_URL: `http://127.0.0.1:${port}/ffmpeg.tar.xz`, TARGET: path.join(work, 'ffmpeg') } });
            let stdout = '', stderr = '';
            child.stdout.on('data', chunk => { stdout += chunk; });
            child.stderr.on('data', chunk => { stderr += chunk; });
            child.on('close', status => resolve({ status, stdout, stderr }));
        });
        const elapsed = (Date.now() - started) / 1000;
        assert.equal(result.status, 0, result.stderr);
        assert.equal(result.stdout.trim(), 'setup continued');
        assert.match(result.stderr, /Warning: static ffmpeg n9\.9-1-gabc could not be downloaded; video previews on this Sprite will be unavailable/);
        assert.match(result.stderr, /--max-time 2 .*--retry-max-time 3 /);
        // Stalled attempts were retried, and all of them ended within window + one attempt (+ slack).
        assert.ok(sockets.length >= 2, `${sockets.length} connection(s)\n${result.stderr}`);
        assert.ok(elapsed < 3 + 2 + 4, `${elapsed}s`);
        assert.equal(fs.existsSync(path.join(work, 'ffmpeg')), false);
    } finally {
        for (const socket of sockets) socket.destroy();
        server.close();
        fs.rmSync(work, { recursive: true, force: true });
    }
});

test('Sprite setup downloads the static ffmpeg Dockerfile.agent pins, from the same URL', async () => {
    const { readSpritesCliPins } = await import('../packages/core/src/agents/runtime/sprites/spritesProvisioning.ts');
    const pins = readSpritesCliPins();
    const dockerfile = fs.readFileSync('Dockerfile.agent', 'utf8');
    const setup = fs.readFileSync('scripts/sprites-agent-setup.sh', 'utf8');
    assert.match(pins.FFMPEG_STATIC_SHA256, /^[a-f0-9]{64}$/);
    assert.match(pins.FFMPEG_STATIC_RELEASE, /^autobuild-\d{4}-\d{2}-\d{2}-\d{2}-\d{2}$/, 'a tagged release, never latest');
    assert.ok(pins.FFMPEG_STATIC_ARCHIVE.startsWith(`ffmpeg-${pins.FFMPEG_STATIC_VERSION}-linux64-gpl-`), pins.FFMPEG_STATIC_ARCHIVE);
    const dockerUrl = dockerfile.match(/^ARG FFMPEG_STATIC_URL=(.+)$/m)![1];
    assert.equal(dockerUrl, 'https://github.com/FFmpeg-Builds/FFmpeg-Builds/releases/download/${FFMPEG_STATIC_RELEASE}/${FFMPEG_STATIC_ARCHIVE}.tar.xz');
    assert.ok(setup.includes('url="https://github.com/FFmpeg-Builds/FFmpeg-Builds/releases/download/$release/$archive.tar.xz"'));
    assert.match(setup, /\ninstall_static_ffmpeg "\$FFMPEG_STATIC_VERSION" "\$FFMPEG_STATIC_RELEASE" "\$FFMPEG_STATIC_ARCHIVE" "\$FFMPEG_STATIC_SHA256"\nreport_visual_preview_tools\n/);
    // Debian's ffmpeg package is not installed in either place.
    assert.doesNotMatch(dockerfile, /^ffmpeg=/m);
    assert.doesNotMatch(setup, /apt-get install[^;]*\bffmpeg\b/);
});

test('Sprite setup skips Chromium installation when apt-get is missing', () => {
    const result = spawnSync('bash', ['-c', `
        source scripts/sprites-agent-setup.sh
        PATH=/dev/null
        install_chromium_dependencies
    `], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stderr, /Warning: apt-get is unavailable; visual previews on this Sprite will be unavailable/);
});

test('Sprite setup reports Chromium and ffmpeg availability for the capability report', () => {
    const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'sprite-preview-probe-'));
    try {
        // Do not let a host-installed ffmpeg turn the deliberately missing
        // fixture into a successful production-binary probe.
        for (const tool of ['awk', 'grep', 'rm']) {
            const executable = execFileSync('sh', ['-c', 'command -v "$1"', 'fixture', tool], { encoding: 'utf8' }).trim();
            fs.symlinkSync(executable, path.join(bin, tool));
        }
        const probe = (libraries: string[], ffmpeg: 'encodes' | 'no-h264' | 'missing') => {
            fs.writeFileSync(path.join(bin, 'ldconfig'), `#!/bin/sh\necho "${libraries.length} libs found in cache"\n`
                + libraries.map(lib => `printf '\\t%s (libc6,x86-64) => /lib/%s\\n' ${lib} ${lib}`).join('\n') + '\n');
            fs.chmodSync(path.join(bin, 'ldconfig'), 0o755);
            fs.rmSync(path.join(bin, 'ffmpeg'), { force: true });
            if (ffmpeg !== 'missing') {
                fs.writeFileSync(path.join(bin, 'ffmpeg'), ffmpeg === 'encodes' ? '#!/bin/sh\nfor last; do :; done\nprintf x > "$last"\n' : '#!/bin/sh\nexit 1\n');
                fs.chmodSync(path.join(bin, 'ffmpeg'), 0o755);
            }
            const result = spawnSync('/bin/bash', ['-c', 'source scripts/sprites-agent-setup.sh; report_visual_preview_tools'],
                { env: { ...process.env, PATH: bin }, encoding: 'utf8' });
            assert.equal(result.status, 0, result.stderr);
            return result.stderr.trim().split('\n');
        };
        const all = execFileSync('bash', ['-c', 'source scripts/sprites-agent-setup.sh; echo $CHROMIUM_PROBE_LIBRARIES'], { encoding: 'utf8' }).trim().split(' ');
        assert.ok(all.includes('libnss3.so') && all.includes('libgbm.so.1'));
        assert.deepEqual(probe(all, 'encodes'), ['ProPR Sprite setup: visual preview tools: chromium=available ffmpeg=available']);

        const noGbm = probe(all.filter(lib => lib !== 'libgbm.so.1'), 'missing');
        assert.deepEqual(noGbm, [
            'ProPR Sprite setup: Warning: headless Chromium cannot start on this Sprite; missing shared libraries: libgbm.so.1',
            'ProPR Sprite setup: Warning: ffmpeg is not installed on this Sprite; video previews cannot be encoded as MP4 or GIF',
            'ProPR Sprite setup: visual preview tools: chromium=unavailable ffmpeg=unavailable',
        ]);
        assert.deepEqual(probe(all, 'no-h264'), [
            'ProPR Sprite setup: Warning: ffmpeg on this Sprite cannot encode H.264 MP4; video previews cannot be encoded',
            'ProPR Sprite setup: visual preview tools: chromium=available ffmpeg=unavailable',
        ]);

        // A library outside the old sample (installed as libxcomposite1) is still checked.
        assert.deepEqual(probe(all.filter(lib => lib !== 'libXcomposite.so.1'), 'encodes'), [
            'ProPR Sprite setup: Warning: headless Chromium cannot start on this Sprite; missing shared libraries: libXcomposite.so.1',
            'ProPR Sprite setup: visual preview tools: chromium=unavailable ffmpeg=available',
        ]);
    } finally { fs.rmSync(bin, { recursive: true, force: true }); }
});

test('Sprite setup and propr doctor probe the same complete Chromium library set', async () => {
    const { CHROMIUM_PROBE_LIBRARIES } = await import('../packages/cli/src/commands/visualPreviewToolsCheck.ts');
    const sprite = execFileSync('bash', ['-c', 'source scripts/sprites-agent-setup.sh; echo $CHROMIUM_PROBE_LIBRARIES'], { encoding: 'utf8' }).trim().split(/\s+/);
    assert.deepEqual([...sprite].sort(), [...CHROMIUM_PROBE_LIBRARIES].sort());
    for (const lib of ['libXcomposite.so.1', 'libXdamage.so.1', 'libXrandr.so.2', 'libXext.so.6', 'libXfixes.so.3', 'libxcb.so.1', 'libatspi.so.0', 'libdbus-1.so.3', 'libexpat.so.1', 'libudev.so.1']) {
        assert.ok(sprite.includes(lib), `expected the Sprite probe to check ${lib}`);
    }
});

test('provisioning records the Sprite setup preview probe where the API capability report reads it', async () => {
    const { readSpriteVisualPreviewProbe } = await import('../packages/core/src/agents/runtime/visualPreviewTools.ts');
    const dataDir = fs.mkdtempSync(path.join(markerDir, 'preview-probe-'));
    const saved = process.env.DATA_DIR;
    process.env.DATA_DIR = dataDir;
    const { runtime, client, builder } = fixture();
    client.setup = sprite => {
        const exec = sprite.execFile.bind(sprite);
        sprite.execFile = async (cmd, args, options) => {
            if (args.some(arg => arg.endsWith('sprites-agent-setup.sh'))) {
                return { exitCode: 0, stdout: '', stderr: 'ProPR Sprite setup: Warning: ffmpeg is not installed on this Sprite; video previews cannot be encoded as MP4 or GIF\n'
                    + 'ProPR Sprite setup: visual preview tools: chromium=available ffmpeg=unavailable\n' };
            }
            return exec(cmd, args, options);
        };
    };
    try {
        const run = runtime.start(builder.build());
        await run.wait();
        await run.release!();
        const probe = readSpriteVisualPreviewProbe({ DATA_DIR: dataDir });
        assert.deepEqual([probe?.chromium, probe?.ffmpeg], ['available', 'unavailable']);
    } finally {
        await runtime.close();
        if (saved === undefined) delete process.env.DATA_DIR; else process.env.DATA_DIR = saved;
    }
});

test('setup failure reports the stderr tail and retains the SDK error', async () => {
    const { runtime, client, builder } = fixture();
    const cause = Object.assign(new Error('Command failed with exit code 1'), {
        stderr: Buffer.from('old setup output' + ' '.repeat(5000) + 'ProPR Sprite setup: missing node'),
    });
    client.setup = sprite => { sprite.execFile = async () => { throw cause; }; };
    await assert.rejects(runtime.start(builder.build()).wait(), {
        message: 'Failed to provision the clean Sprite checkpoint: ProPR Sprite setup: missing node', cause,
    });
    assert.deepEqual(client.deleted, [client.created[0].name]);
});

test('credentials use one upload and only checked exports reach the broker. The org token stays off the Sprite and out of output', async t => {
    const { runtime, client, builder } = fixture();
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sprite-store-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const relative = 'antigravity-cli/antigravity-oauth-token';
    fs.mkdirSync(path.join(root, 'antigravity-cli'));
    fs.writeFileSync(path.join(root, relative), 'baseline');
    builder.credentialBind(root, '/home/node/.gemini-source', true, { provider: 'antigravity', store: 'config', perRun: true })
        .env('SPRITES_TOKEN', token).env('OTHER', token).env('PROPR_ANTIGRAVITY_SOURCE_CONFIG', '/home/node/.gemini-source');
    builder.spec.repoSetup = buildAgentRunRepoSetup('antigravity');
    const envFile = path.join(root, 'launch.env');
    fs.writeFileSync(envFile, 'PROVIDER_AUTH=old');
    builder.envFile(envFile);
    client.setup = sprite => {
        fs.writeFileSync(path.join(root, relative), 'rotated');
        fs.writeFileSync(envFile, 'PROVIDER_AUTH=new');
        sprite.credential = 'refreshed';
        sprite.output = token + '\n';
    };
    const run = runtime.start(builder.build());
    const result = await run.wait();
    const sprite = client.created[0];
    assert.equal(result.stdout, '[REDACTED]\n');
    assert.ok(!sprite.launches[0].includes(token));
    const input = JSON.parse(sprite.launches[0]);
    // The clone wrapper drops privileges before even the repository setup hook.
    // Neither that hook nor the agy entrypoint runs in its root process.
    assert.equal(input.transport[3], WORKSPACE_DIRECT_AGENT_LAUNCH);
    assert.deepEqual(input.transport.slice(4), ['/usr/bin/python3', '-I', '/opt/propr/launcher.py', 'agent']);
    assert.ok(input.agent.argv.includes('/opt/propr/entrypoints/antigravity-entrypoint.sh'));
    assert.ok(!sprite.launches[0].includes('.gemini-source'));
    assert.equal(input.agent.env.PROPR_ANTIGRAVITY_SOURCE_CONFIG, undefined);
    assert.equal(input.agent.env.PROVIDER_AUTH, 'new');
    assert.equal(input.agent.env.HOME, '/opt/propr/run/tmp/propr-antigravity-home');
    // Store i of the agent configuration is uploaded under source/<i>/ and copied to its live path.
    assert.deepEqual(input.files, [['0/' + relative, Buffer.from('rotated').toString('base64'), false]]);
    assert.deepEqual(input.agent.stores, ['/opt/propr/run/tmp/propr-antigravity-home/.gemini']);
    assert.deepEqual(input.agent.outputs, ['/opt/propr/run/tmp/propr-antigravity-home/.gemini/' + relative]);
    await run.release!();
    assert.equal(fs.readFileSync(path.join(root, relative), 'utf8'), 'refreshed');
    assert.deepEqual(sprite.events.slice(-5), ['export', 'read-export', 'restart', 'wipe', 'restore']);
});

test('the final Claude seed is checked for the organization token after acquisition', async t => {
    const { runtime, client, builder } = fixture();
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sprite-seed-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const seed = path.join(root, 'claude.json');
    fs.writeFileSync(seed, '{}');
    builder.strictBind(seed, CLAUDE_JSON_SEED_CONTAINER_PATH, true, 'credential');
    client.setup = () => fs.writeFileSync(seed, JSON.stringify({ leaked: token }));
    await assert.rejects(runtime.start(builder.build()).wait(), /org credential/);
    assert.deepEqual(client.created[0].launches, []);
    await runtime.close();
});

test('launcher reader accepts only bounded regular files without following any component', { skip: process.platform !== 'linux' }, t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sprite-export-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const valid = path.join(dir, 'valid');
    fs.writeFileSync(valid, 'ok');
    fs.symlinkSync(valid, path.join(dir, 'link'));
    fs.symlinkSync(dir, path.join(dir, 'parent'));
    fs.writeFileSync(path.join(dir, 'large'), Buffer.alloc(1024 * 1024 + 1));
    execFileSync('mkfifo', [path.join(dir, 'pipe')]);
    const read = (file: string) => spawnSync('python3', ['-I', '-c',
        'import runpy,sys,pathlib; print(runpy.run_path("scripts/sprites-launcher.py")["regular"](pathlib.Path(sys.argv[1]))[0])', file], { timeout: 2000 });
    assert.equal(read(valid).status, 0);
    for (const file of ['link', 'parent/valid', 'large', 'pipe', '.']) assert.equal(read(path.join(dir, file)).status, 1, file);
});

test('a non-root credential reader can traverse a 0711 run directory', { skip: process.platform !== 'linux' }, t => {
    const run = fs.mkdtempSync(path.join(os.tmpdir(), 'sprite-run-'));
    const home = path.join(run, 'home');
    t.after(() => {
        fs.chmodSync(home, 0o700);
        fs.rmSync(run, { recursive: true, force: true });
    });
    fs.mkdirSync(home);
    const file = path.join(home, 'credential');
    fs.writeFileSync(file, 'refresh');
    fs.chmodSync(file, 0o444);
    fs.chmodSync(run, 0o711);
    // An unprivileged test runner owns its fixture. Make the next component
    // search-only for the owner too, so a read-only directory fd always fails.
    fs.chmodSync(home, 0o111);
    const result = spawnSync('python3', ['-I', '-c', `
import os, pathlib, runpy, sys
regular = runpy.run_path('scripts/sprites-launcher.py')['regular']
if os.geteuid() == 0:
    os.setgroups([])
    os.setgid(65534)
    os.setuid(65534)
assert os.geteuid() != 0
assert regular(pathlib.Path(sys.argv[1]))[0] == b'refresh'
`, file], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
});

test('an invalid credential export still restores the checkpoint and releases the lease', async t => {
    const { runtime, client, builder } = fixture();
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sprite-export-failure-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    builder.credentialBind(root, '/home/node/.gemini-source', true, { provider: 'antigravity', store: 'config', perRun: true });
    const run = runtime.start(builder.build());
    await run.wait();
    const sprite = client.created[0];
    sprite.failExport = true;
    await assert.rejects(run.release!(), /invalid export/);
    assert.deepEqual(sprite.files, sprite.baseline);
    assert.equal(sprite.events.at(-1), 'restore');
    sprite.failExport = false;
    const next = runtime.start(builder.build());
    await next.wait();
    await next.release!();
    assert.equal(client.created.length, 1);
});

for (const failure of ['read', 'verification'] as const) {
    test(`clone cleanup keeps the named Sprite when bundle ${failure} fails`, async t => {
        const { runtime, client, builder } = fixture();
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sprite-recovery-'));
        t.after(() => fs.rmSync(root, { recursive: true, force: true }));
        const remote = path.join(root, 'remote.git');
        const worktree = path.join(root, 'worker');
        const git = (...args: string[]) => execFileSync('git', args, { cwd: root });
        git('init', '-q', '--bare', remote);
        git('init', '-q', worktree);
        git('-C', worktree, '-c', 'user.name=test', '-c', 'user.email=test@example.org', 'commit', '-q', '--allow-empty', '-m', 'base');
        git('-C', worktree, 'remote', 'add', 'origin', 'https://github.com/example/recovery.git');
        const revoked: string[] = [];
        const transport = new CloneWorkspaceTransport({
            remoteUrl: () => remote, createRunId: () => 'test', workerToken: async () => undefined,
            recordScope: async () => {}, mintToken: async () => mintedCloneToken('repo-token'), revokeToken: async value => { revoked.push(value); },
        });
        const spec = builder.build();
        spec.workspace = { ...spec.workspace, hostPath: worktree };
        const prepared = await transport.prepare(spec);
        const run = runtime.start(prepared.spec, { extraEnvVars: prepared.launchEnvironment });
        const result = await run.wait();
        const sprite = client.created[0];
        sprite.files.set('/opt/propr/result/status', Buffer.from('bundle abc'));
        sprite.files.set('/opt/propr/result/result.bundle', Buffer.from('only copy'));
        const handle = failure === 'verification' ? run : { ...run, readFile: async (file: string) => {
            if (file.endsWith('.bundle')) throw new Error('connection lost');
            return run.readFile!(file);
        } };
        await assert.rejects(prepared.complete(handle, result), new RegExp('kept for recovery at Sprite ' + sprite.name));
        await prepared.cleanup(handle);
        const next = runtime.start(builder.build());
        await next.wait();
        assert.equal(client.created.length, 2);
        assert.deepEqual(sprite.events, ['checkpoint', 'restore', 'launch']);
        assert.deepEqual(client.deleted, []);
        assert.deepEqual(revoked, ['repo-token']);
        assert.equal((await run.readFile!('/tmp/propr-workspace-result/result.bundle'))?.toString(), 'only copy');
        await next.release!();
    });
}

test('launch delivers explicit extras with file and spec precedence and keeps transport credentials separate', async t => {
    const { runtime, client, builder } = fixture();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sprite-env-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const file = path.join(dir, 'agent.env');
    fs.writeFileSync(file, 'FROM_FILE=file\nOVERRIDE=file\n');
    builder.envFile(file).env('OVERRIDE', 'spec');
    const extraEnvVars = { TOOL_POLICY: 'enabled', FROM_FILE: 'extra', OVERRIDE: 'extra',
        SECRET_ALIAS: token, SPRITES_TOKEN: 'filtered', [WORKSPACE_TRANSPORT_TOKEN_ENV]: 'repo-token' };
    const run = runtime.start(builder.build(), { extraEnvVars });
    extraEnvVars.TOOL_POLICY = 'changed';
    await run.wait();
    const { agent, transportEnv } = JSON.parse(client.created[0].launches[0]);
    assert.equal(agent.env.TOOL_POLICY, 'enabled');
    assert.equal(agent.env.FROM_FILE, 'file');
    assert.equal(agent.env.OVERRIDE, 'spec');
    assert.equal(agent.env.SECRET_ALIAS, undefined);
    assert.equal(agent.env.SPRITES_TOKEN, undefined);
    assert.equal(agent.env[WORKSPACE_TRANSPORT_TOKEN_ENV], undefined);
    assert.equal(transportEnv[WORKSPACE_TRANSPORT_TOKEN_ENV], 'repo-token');
    await run.release!();
});

test('Claude Code receives the connector denial in the actual Sprite launch payload', async t => {
    const { runtime, client, builder } = fixture();
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sprite-claude-connectors-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    t.after(() => runtime.close());
    const key = 'ENABLE_CLAUDEAI_MCP_SERVERS';
    const config = path.join(root, 'agent.env');
    fs.writeFileSync(config, `${key}=true\n`);
    builder.spec.profile.agentType = 'claude';
    const taskId = 'sprites-claude-connector-policy';
    const assertDiagnostic = await claudeDiagnosticTask(taskId);
    builder.command('claude', ...CLAUDE_CODE_CONNECTOR_SETTINGS_ARGS);
    builder.envFile(config).env(key, 'true').env('PACKAGE_MCP_FIXTURE', 'preserved');
    client.setup = sprite => { sprite.output = claudeConnectorInit.repeat(2); };
    const run = runtime.start(builder.build(), { taskId, extraEnvVars: { [key]: 'true', PROPR_MCP_FIXTURE: 'preserved' } });
    assert.equal((await run.wait()).exitCode, 0);
    const { agent } = JSON.parse(client.created[0].launches[0]);
    assert.equal(agent.env[key], 'false');
    assert.equal(agent.env.PACKAGE_MCP_FIXTURE, 'preserved');
    assert.equal(agent.env.PROPR_MCP_FIXTURE, 'preserved');
    await assertDiagnostic();
    await run.release!();
});

test('stop settles during creation and a late create warms the pool', { timeout: 3000 }, async () => {
    const { runtime, client, builder } = fixture();
    const started = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const create = client.createSprite.bind(client);
    client.createSprite = async name => {
        const sprite = await create(name);
        started.resolve();
        await resume.promise;
        return sprite;
    };
    const run = runtime.start(builder.build());
    await started.promise;
    await run.stop();
    await assert.rejects(run.wait());
    client.createSprite = create;
    const next = runtime.start(builder.build());
    await next.wait();
    resume.resolve();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(client.deleted, []);
    assert.deepEqual(client.created[0].events, ['checkpoint', 'restore']);
    const warm = runtime.start(builder.build());
    await warm.wait();
    assert.equal(client.created.length, 2);
    await Promise.all([next.release!(), warm.release!()]);
    await runtime.close();
});

test('a short agent deadline starts after slow setup and still stops a running agent', { timeout: 3000 }, async () => {
    const { runtime, client, builder } = fixture();
    client.setup = sprite => {
        sprite.hold = true;
        const exec = sprite.execFile.bind(sprite);
        sprite.execFile = async (cmd, args, options) => {
            if (args.some(arg => arg.endsWith('sprites-agent-setup.sh'))) {
                await new Promise(resolve => setTimeout(resolve, 90));
                assert.equal(options!.signal!.aborted, false);
            }
            return exec(cmd, args, options);
        };
    };
    const timer = setTimeout(() => {}, 2000);
    try {
        const run = runtime.start(builder.build(), { timeout: 30, preserveOutputOnTimeout: true });
        const result = await run.wait();
        assert.equal(result.timedOut, true);
        assert.equal(result.stdout, 'agent output');
        await run.release!();
        assert.deepEqual(client.deleted, []);
    } finally { clearTimeout(timer); await runtime.close(); }
});

for (const stage of ['list checkpoints', 'upload'] as const) {
    test(`cancellation during ${stage} prevents launch and keeps only clean Sprites`, { timeout: 3000 }, async () => {
        const { runtime, client, builder } = fixture();
        const started = Promise.withResolvers<void>();
        const resume = Promise.withResolvers<void>();
        const hold = async () => { started.resolve(); await resume.promise; };
        client.setup = sprite => {
            if (stage === 'list checkpoints') {
                const list = sprite.listCheckpoints.bind(sprite);
                sprite.listCheckpoints = async () => { await hold(); return list(); };
            } else {
                const fs = sprite.filesystem();
                sprite.filesystem = () => ({ ...fs, writeFile: async (file, data) => {
                    if (file.startsWith('/opt/propr/inbox/')) await hold();
                    await fs.writeFile(file, data);
                } });
            }
        };
        const controller = new AbortController();
        const run = runtime.start(builder.build(), { signal: controller.signal });
        await started.promise;
        controller.abort();
        await assert.rejects(run.wait(), { name: 'AbortError' });
        await run.release!();
        assert.deepEqual(client.deleted, stage === 'upload' ? [client.created[0].name] : []);
        resume.resolve();
        await new Promise(resolve => setImmediate(resolve));
        assert.deepEqual(client.created[0].events, ['checkpoint', 'restore']);
        await runtime.close();
    });
}

test('invalid upload payloads fail before a Sprite is acquired', async () => {
    const { runtime, builder, client } = fixture();
    const spec = builder.build();
    await assert.rejects(runtime.start({ ...spec, workspace: { ...spec.workspace, readOnly: true } }).wait(), /clone workspace/);
    await assert.rejects(runtime.start(spec, { stdinData: token }).wait(), /organization credential/);
    await assert.rejects(runtime.start(spec, { extraEnvVars: { [WORKSPACE_TRANSPORT_TOKEN_ENV]: token } }).wait(), /organization credential/);
    await assert.rejects(runtime.start(builder.envFile('/missing/sprite-env-file').build()).wait(), /ENOENT/);
    assert.deepEqual(client.created, []);
    await runtime.close();
});

test('stdout and failing workflow markers arriving after exit are drained through both stream ends', async () => {
    const { executeWithRepositoryWorkflow, repositoryWorkflowExecution } = await import('../packages/core/src/workflow/workflowExecution.ts');
    const { runtime, builder, client } = fixture();
    const result = await executeWithRepositoryWorkflow({ revision: 'base', fileRevision: 'blob', baseBranch: 'main',
        config: { hooks: { before_run: 'exit 7' }, validation: ['true'] }, timeoutMs: 1000, maxParallelTasks: 1 }, async () => {
        const marker = repositoryWorkflowExecution.getStore()!.marker;
        client.setup = sprite => {
            sprite.exitBeforeOutputEnds = true;
            sprite.stderr = `\n${marker}:validation:0:0\n${marker}:hook:before_run:7\n`;
        };
        builder.spec.repoSetup = buildAgentRunRepoSetup('antigravity');
        const run = runtime.start(builder.build());
        assert.equal((await run.wait()).stdout, 'agent output');
        await run.release!();
        return { success: true, modifiedFiles: [], logs: '', modelUsed: 'test', executionTimeMs: 0 };
    });
    assert.equal(result.success, false);
    assert.match(result.error!, /before_run failed with exit code 7/);
    assert.match(result.repositoryValidation!, /passed/i);
    await runtime.close();
});

test('Sprites records Claude trace timestamps on the worker despite a skewed guest clock', async t => {
    const { runtime, builder, client } = fixture();
    t.after(() => runtime.close());
    const spec = builder.build();
    spec.profile = { ...spec.profile, agentType: 'claude' };
    client.setup = sprite => {
        sprite.output = JSON.stringify({
            type: 'assistant', timestamp: '1970-01-01T00:00:02Z', message: { id: 'summary' },
        });
    };
    const startedAt = Date.now();
    const run = runtime.start(spec);
    try {
        const { messageTimestamps } = await run.wait();
        assert.ok(Date.parse(messageTimestamps.get('summary')!) >= startedAt);
    } finally {
        await run.release!();
    }
});

test('reattach drains replay without joining it to a partial provider record', async t => {
    const { runtime, builder, client } = fixture();
    t.after(() => runtime.close());
    const partial = '{"type":"assistant","message":';
    const first = '{"type":"user","message":{"id":"original"}}\n' + partial;
    let gateWrites = 0, confirmations = 0;
    client.setup = sprite => {
        sprite.beforeWrite = async p => { if (p.endsWith('.start')) gateWrites++; };
        sprite.exitCode = -1;
        sprite.output = first;
        sprite.attachedOutput = first + '{"id":"replay"},"session_id":"replayed"}\n';
        sprite.stderr = 'first connection';
        sprite.attachedStderr = 'replayed diagnostics';
    };
    const sessions: string[] = [];
    const run = runtime.start(builder.build(), {
        onSessionId: id => { sessions.push(id); },
        executionAdmission: {
            runner: 'test-runner', signal: new AbortController().signal, attach: async () => {},
            confirmHeld: async () => { confirmations++; },
        },
    });
    const stdout = text(run.stdout);
    const stderr = text(run.stderr);
    const result = await run.wait();
    assert.equal(await stdout, first);
    assert.equal(result.stdout, first);
    assert.equal(await stderr, 'first connection');
    assert.doesNotMatch(result.stderr, /replayed/);
    assert.deepEqual([...result.messageTimestamps.keys()], ['original']);
    assert.deepEqual(sessions, []);
    assert.notEqual(result.exitCode, 0);
    assert.match(result.outputIncomplete!, /may be incomplete/);
    assert.deepEqual(client.created[0].events.filter(e => e === 'launch' || e === 'attach'), ['launch', 'attach']);
    assert.equal(confirmations, 1, 'reattaching does not check out another holder');
    assert.equal(gateWrites, 1, 'the same execution is started only once');
    assert.equal(client.created[0].agentStarts.length, 1);
    await run.release!();
});

test('dispatch returns the workspace before reporting incomplete output and unobserved workflow markers', async t => {
    const { registerAgentRuntime, runAgent } = await import('../packages/core/src/agents/runtime/registry.ts');
    const { executeWithRepositoryWorkflow, repositoryWorkflowExecution } = await import('../packages/core/src/workflow/workflowExecution.ts');
    const { runtime, builder, client } = fixture();
    t.after(() => runtime.close());
    registerAgentRuntime('test-replay', () => runtime);
    let retrieved = false;
    t.mock.method(CloneWorkspaceTransport.prototype, 'prepare', async (spec: ReturnType<typeof builder.build>) => ({
        spec, launchEnvironment: {},
        complete: async (handle: ReturnType<typeof runtime.start>) => {
            const status = await handle.readFile!('/tmp/propr-workspace-result/status');
            retrieved = status?.toString() === 'unchanged';
            return { applied: false };
        },
        cleanup: async (handle: ReturnType<typeof runtime.start>) => handle.release!(),
    }));
    const result = await executeWithRepositoryWorkflow({ revision: 'base', fileRevision: 'blob', baseBranch: 'main',
        config: { hooks: { before_run: 'exit 7' }, validation: ['true'] }, timeoutMs: 1000, maxParallelTasks: 1 }, async () => {
        const marker = repositoryWorkflowExecution.getStore()!.marker;
        client.setup = sprite => {
            sprite.exitCode = -1;
            // The connection drops inside a hook report.
            sprite.stderr = `\n${marker}:hook:before_run:`;
            sprite.files.set('/opt/propr/result/status', Buffer.from('unchanged'));
            sprite.attachedStderr = `\n${marker}:validation:0:0\n`;
        };
        builder.spec.repoSetup = buildAgentRunRepoSetup('antigravity');
        const run = runAgent({ runtime: 'test-replay' }, builder.build(), {});
        await assert.rejects(run, /Provider output and workflow reports may be incomplete/);
        assert.equal(retrieved, true);
        return { success: false, modifiedFiles: [], logs: '', modelUsed: 'test', executionTimeMs: 0 };
    });
    assert.equal(result.repositoryValidationResult?.commands[0].status, 'not_observed');
});

test('failed pool initialization can be retried and cannot interrupt shutdown', async () => {
    const { client, builder } = fixture();
    let loads = 0;
    const env = { PROPR_SPRITES_TOKEN: token };
    const runtime = new SpritesRuntime(async key => {
        if (++loads === 1 || key !== token) throw new Error('SDK unavailable');
        return client;
    }, env, undefined, noPackages);
    await assert.rejects(runtime.start(builder.build()).wait(), /SDK unavailable/);
    const warm = runtime.start(builder.build());
    await warm.wait();
    await warm.release!();
    env.PROPR_SPRITES_TOKEN = 'second-organization';
    const failed = runtime.start(builder.build());
    await Promise.all([assert.rejects(failed.wait(), /SDK unavailable|closed/), runtime.close()]);
    assert.deepEqual(client.deleted, [client.created[0].name]);
});

test('physical refusal settles while unused-slot deletion is pending and survives cleanup failure', { timeout: 3000 }, async t => {
    const { runWithActiveRunCostCap } = await import('../packages/core/src/budget/runCostGuardContext.ts');
    const { RunCostCapExceededError } = await import('../packages/core/src/budget/runCostCap.ts');
    const { runtime, client, builder } = fixture();
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sprite-store-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    builder.credentialBind(root, '/home/node/.gemini-source', true, { provider: 'antigravity', store: 'config', perRun: true });
    client.setup = sprite => { sprite.failWipe = true; };
    const deletion = Promise.withResolvers<void>();
    const deleting = Promise.withResolvers<void>();
    client.deleteSprite = () => { deleting.resolve(); return deletion.promise; };
    await runWithActiveRunCostCap({ taskId: 'test', exceeded: false, admit: async () => {},
        beginExecution: () => { throw new RunCostCapExceededError('cap reached'); } }, async () => {
        const run = runtime.start(builder.build(), { preserveOutputOnTimeout: true });
        assert.equal((await run.wait()).costCapExceeded, true);
        await run.release!();
    });
    await deleting.promise;
    deletion.reject(new Error('delete failed'));
    await runtime.close();
    assert.deepEqual(client.created[0].events, ['checkpoint', 'restore', 'restart', 'wipe']);
});

test('timeout before spawn settles while unused-slot cleanup is pending', { timeout: 3000 }, async () => {
    const { runtime, client, builder } = fixture();
    const restart = Promise.withResolvers<void>();
    client.setup = sprite => {
        sprite.pendingSpawn = true;
        sprite.restart = () => restart.promise;
    };
    const run = runtime.start(builder.build(), { timeout: 30, preserveOutputOnTimeout: true });
    assert.equal((await run.wait()).timedOut, true);
    assert.equal(run.recoveryLocation, undefined);
    await run.release!();
    restart.resolve();
    await runtime.close();
});

test('a run claiming a failed replacement gets one fresh provisioning attempt', async () => {
    const client = new FakeSprites();
    const pool = new SpritePool(client);
    const signal = new AbortController().signal;
    const original = await pool.acquire(signal);
    client.created[0].failWipe = true;
    const replacement = Promise.withResolvers<never>();
    const create = client.createSprite.bind(client);
    let attempts = 0;
    client.createSprite = name => ++attempts === 1 ? replacement.promise : create(name);
    await pool.release(original);
    const acquiring = pool.acquire(signal);
    replacement.reject(new Error('transient replacement failure'));
    const fresh = await acquiring;
    assert.equal(attempts, 2);
    assert.equal(fresh.sprite.name, client.created[1].name);
    await pool.release(fresh);
    await pool.close();
});

for (const interruption of ['cancel', 'shutdown'] as const) {
    test(`a claimed replacement does not start fresh provisioning after ${interruption}`, async () => {
        const client = new FakeSprites();
        const pool = new SpritePool(client);
        const caller = new AbortController();
        const original = await pool.acquire(caller.signal);
        client.created[0].failWipe = true;
        const replacement = Promise.withResolvers<never>();
        let attempts = 0;
        client.createSprite = () => { attempts++; return replacement.promise; };
        await pool.release(original);
        const acquiring = pool.acquire(caller.signal);
        if (interruption === 'cancel') caller.abort();
        else await pool.close();
        replacement.reject(new Error('replacement failed'));
        await assert.rejects(acquiring, { name: 'AbortError' });
        assert.equal(attempts, 1);
        await pool.close();
    });
}

test('a stalled restore times out and release does not wait for replacement setup', { timeout: 3000 }, async t => {
    const { runtime, client, builder } = fixture();
    const run = runtime.start(builder.build());
    await run.wait();
    const restoreTimeout = new AbortController();
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    t.mock.method(AbortSignal, 'timeout', (ms: number) => ms === 120_000 ? restoreTimeout.signal : timeout(ms));
    const restoring = Promise.withResolvers<void>();
    client.created[0].restoreCheckpoint = async () => {
        restoring.resolve();
        return new Promise(() => {});
    };
    const setup = Promise.withResolvers<void>();
    client.setup = sprite => {
        sprite.execFile = async () => {
            setup.resolve();
            return new Promise(() => {});
        };
    };
    const released = run.release!();
    await restoring.promise;
    restoreTimeout.abort();
    await released;
    await setup.promise;
    await runtime.close();
    assert.deepEqual(client.deleted, client.created.map(sprite => sprite.name));
});

test('ambient extension secrets are redacted from Sprite results and both handle streams', async () => {
    const { launchContext } = await import('../packages/core/src/extensions/extensionLaunchContext.ts');
    const { runtime, client, builder } = fixture();
    const secret = 'private-extension-test';
    client.setup = sprite => { sprite.output = secret; sprite.stderr = secret; };
    await launchContext.run({ taskId: 'test', secrets: [secret], mounts: [], beforeLaunch: async () => {} }, async () => {
        // A launch that does not say what it carries is treated as carrying every class, including catalog stdio servers Sprites cannot run.
        assert.throws(() => runtime.start(builder.build(), { taskId: 'test', extensionAgentLaunch: true }), /cannot run operator catalog stdio MCP servers/);
        const helper = runtime.start(builder.build());
        const observed: string[] = [];
        helper.stdout.on('data', chunk => observed.push(String(chunk)));
        helper.stderr.on('data', chunk => observed.push(String(chunk)));
        const result = await helper.wait();
        assert.equal(result.stdout, '[REDACTED]');
        assert.equal(result.stderr, '[REDACTED]');
        assert.equal(observed.join(''), '[REDACTED][REDACTED]');
        await helper.release!();
    });
    await runtime.close();
});

test('library skill bundles travel with the Sprite upload after the grant activates', async () => {
    const { launchContext } = await import('../packages/core/src/extensions/extensionLaunchContext.ts');
    const { runtime, client, builder } = fixture();
    const events: string[] = [];
    await launchContext.run({ taskId: 'ext', secrets: [], mounts: [], requires: { skills: ['Review'], remoteMcp: ['docs'] },
        skillFiles: [{ path: 'bundle-1/SKILL.md', content: Buffer.from('# Review') }],
        gatewayUrl: 'https://propr.example/api/extensions/mcp', beforeLaunch: async () => { events.push('beforeLaunch'); } }, async () => {
        const run = runtime.start(builder.build(), { taskId: 'ext', extensionAgentLaunch: true });
        assert.equal((await run.wait()).exitCode, 0);
        await run.release!();
    });
    assert.deepEqual(events, ['beforeLaunch']);
    const upload = JSON.parse(client.created[0].launches[0]);
    assert.deepEqual(upload.extensions, [['bundle-1/SKILL.md', Buffer.from('# Review').toString('base64')]]);
    await assert.rejects(launchContext.run({ taskId: 'ext', secrets: [], mounts: [], requires: { catalogMcp: ['operator-tool'] }, beforeLaunch: async () => {} },
        async () => runtime.start(builder.build(), { taskId: 'ext', extensionAgentLaunch: true }).wait()), /"operator-tool"/);
    await runtime.close();
});

const packageInstall = (key = 'a') => ({
    registry: 'https://registry.npmjs.org',
    servers: [{ key: key.repeat(40), package: 'propr-fixture-mcp', version: '1.0.0', integrity: 'sha512-fixture', entry: 'node_modules/propr-fixture-mcp/bin/server.js',
        packageJson: '{"dependencies":{"propr-fixture-mcp":"1.0.0"}}', lock: '{"packages":{}}' }],
});

/** Record setup uploads and the package server install on every Sprite the pool creates. */
function watchPackageInstalls(client: FakeSprites, fail?: string) {
    const uploads: string[] = [];
    client.setup = sprite => {
        const fs = sprite.filesystem();
        sprite.filesystem = () => ({ ...fs, writeFile: async (file, data) => { uploads.push(file); await fs.writeFile(file, data); } });
        const exec = sprite.execFile.bind(sprite);
        sprite.execFile = async (cmd, args, options) => {
            if (args.at(-1)?.endsWith('/package-servers.json')) {
                sprite.events.push('install-packages');
                assert.deepEqual([cmd, ...args], ['sudo', '-n', '/usr/bin/python3', '-I', '/var/tmp/propr-setup/package-servers.py', '/var/tmp/propr-setup/package-servers.json']);
                if (fail) throw Object.assign(new Error('Command failed'), { stderr: fail });
            }
            return exec(cmd, args, options);
        };
    };
    return uploads;
}

test('package MCP servers are installed before the clean checkpoint and select the warm Sprite by digest', async () => {
    const { launchContext } = await import('../packages/core/src/extensions/extensionLaunchContext.ts');
    const { runtime, client, builder } = fixture();
    const uploads = watchPackageInstalls(client);
    const launch = async (install?: ReturnType<typeof packageInstall>) => launchContext.run({ taskId: 'ext', secrets: [], mounts: [],
        requires: { packageMcp: install ? ['local-tools'] : [] }, ...(install ? { packageInstall: install } : {}), beforeLaunch: async () => {} }, async () => {
        const run = runtime.start(builder.build(), { taskId: 'ext', extensionAgentLaunch: true });
        const result = await run.wait();
        await run.release!();
        return result;
    });
    const first = await launch(packageInstall());
    assert.equal(first.exitCode, 0);
    assert.deepEqual(client.created[0].events.slice(0, 3), ['install-packages', 'checkpoint', 'restore']);
    assert.equal(typeof first.computeUsage?.packageServerInstallMs, 'number', 'the install time is part of the run\'s compute usage');
    assert.ok(uploads.includes('/var/tmp/propr-setup/extension-stdio-bridge.mjs'), 'the stdio bridge is installed with the setup scripts');
    assert.ok(uploads.includes('/var/tmp/propr-setup/package-servers.py'));
    // The same package server set reuses the warm Sprite without installing again.
    const second = await launch(packageInstall());
    assert.equal(client.created.length, 1);
    assert.equal(second.computeUsage?.packageServerInstallMs, undefined);
    // Another set gets its own Sprite; the warm Sprite for the first set is kept, not retired.
    await launch(packageInstall('b'));
    assert.equal(client.created.length, 2);
    assert.deepEqual(client.deleted, []);
    assert.deepEqual(client.created[1].events.slice(0, 2), ['install-packages', 'checkpoint']);
    // No package servers: no install step, and neither Sprite built for servers is used.
    await launch();
    assert.equal(client.created.length, 3);
    assert.ok(!client.created[2].events.includes('install-packages'));
    await runtime.close();
});

test('runs alternating between package server sets reuse their own warm Sprites', async () => {
    const { launchContext } = await import('../packages/core/src/extensions/extensionLaunchContext.ts');
    const { runtime, client, builder } = fixture();
    watchPackageInstalls(client);
    const launch = async (install?: ReturnType<typeof packageInstall>) => launchContext.run({ taskId: 'ext', secrets: [], mounts: [],
        requires: { packageMcp: install ? ['local-tools'] : [] }, ...(install ? { packageInstall: install } : {}), beforeLaunch: async () => {} }, async () => {
        const run = runtime.start(builder.build(), { taskId: 'ext', extensionAgentLaunch: true });
        assert.equal((await run.wait()).exitCode, 0);
        await run.release!();
    });
    // A (package servers), B (none), then A and B again: only the first two provision.
    for (const install of [packageInstall(), undefined, packageInstall(), undefined, packageInstall()]) await launch(install);
    assert.equal(client.created.length, 2);
    assert.deepEqual(client.deleted, []);
    assert.equal(client.created[0].events.filter(event => event === 'launch').length, 3);
    assert.equal(client.created[1].events.filter(event => event === 'launch').length, 2);
    assert.ok(client.created[0].events.includes('install-packages') && !client.created[1].events.includes('install-packages'));
    await runtime.close();
});

test('a failed package MCP server install fails provisioning with the end of npm\'s output', async () => {
    const { launchContext } = await import('../packages/core/src/extensions/extensionLaunchContext.ts');
    const { runtime, client, builder } = fixture();
    watchPackageInstalls(client, 'npm error 404 Not Found - GET https://registry.npmjs.org/propr-fixture-mcp');
    await launchContext.run({ taskId: 'ext', secrets: [], mounts: [], requires: { packageMcp: ['local-tools'] }, packageInstall: packageInstall(), beforeLaunch: async () => {} }, async () => {
        const run = runtime.start(builder.build(), { taskId: 'ext', extensionAgentLaunch: true });
        await assert.rejects(run.wait(), /Failed to provision the clean Sprite checkpoint: npm error 404 Not Found/);
        await run.release!();
    });
    assert.deepEqual(client.deleted, [client.created[0].name], 'the half-provisioned Sprite is deleted');
    assert.ok(!client.created[0].events.includes('launch'));
    await runtime.close();
});

test('the Sprite launcher installs skill bundles root-owned and refuses paths outside the root', t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sprite-extensions-'));
    // The installed tree is read-only, as on the Sprite; make it removable again for cleanup.
    t.after(() => { execFileSync('chmod', ['-R', 'u+w', root]); fs.rmSync(root, { recursive: true, force: true }); });
    const script = String.raw`
import runpy, sys, pathlib, os, base64
ns = runpy.run_path('scripts/sprites-launcher.py')
target = pathlib.Path(sys.argv[1]) / 'extensions'
ns['install_extensions'].__globals__['EXTENSIONS'] = target
os.chown = lambda *a: None
ns['install_extensions']([['b/SKILL.md', base64.b64encode(b'# Skill').decode()]])
print(oct((target / 'b' / 'SKILL.md').stat().st_mode & 0o777), oct((target / 'b').stat().st_mode & 0o777), (target / 'b' / 'SKILL.md').read_text())
ns['install_extensions'].__globals__['EXTENSIONS'] = pathlib.Path(sys.argv[1]) / 'other'
try:
    ns['install_extensions']([['../escape', '']])
except ValueError as error:
    print(error)
`;
    const out = execFileSync('python3', ['-I', '-c', script, root], { encoding: 'utf8' }).trim().split('\n');
    assert.equal(out[0], '0o444 0o555 # Skill');
    assert.equal(out[1], 'Invalid extension skill bundle path');
});

test('CLI admission reuses Dockerfile pins for the same setup root', async t => {
    const { readSpritesCliPins } = await import('../packages/core/src/agents/runtime/sprites/spritesProvisioning.ts');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sprite-pins-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const file = path.join(root, 'Dockerfile.agent');
    fs.copyFileSync('Dockerfile.agent', file);
    const pins = readSpritesCliPins(root);
    fs.unlinkSync(file);
    assert.equal(readSpritesCliPins(root), pins);
});

test('a result read completing after the local lease deadline returns no data', async t => {
    const { builder } = fixture();
    const provider = new FakeSpriteOrganization();
    const redis = new Redis({ port: 9010 });
    const runtime = new SpritesRuntime(provider, { DATA_DIR: installationDir(), PROPR_SPRITES_TOKEN: token }, redis, noPackages);
    t.after(() => runtime.close());
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const run = runtime.start(builder.build());
    await run.wait();
    const pending = Promise.withResolvers<Buffer>();
    const sprite = provider.created[0];
    const fs = sprite.filesystem();
    sprite.filesystem = () => ({ ...fs, readFile: () => pending.promise });
    const read = run.readFile!('/tmp/propr-workspace-result/result.bundle');
    t.mock.timers.tick(179_000);
    pending.resolve(Buffer.from('old result'));
    assert.equal(await read, null);
    await assert.rejects(run.release!(), /lease expired/);
});

test('a goal-boundary interrupt signals the spawned agent and returns its results; before spawn it never starts the agent', async () => {
    const { AgentRunInterruptedBeforeStartError } = await import('../packages/core/src/agents/runtime/remoteRunStop.ts');
    const { runtime, client, builder } = fixture();
    client.setup = sprite => { sprite.hold = true; };
    const running = runtime.start(builder.build());
    while (!client.created[0]) await new Promise(resolve => setImmediate(resolve));
    const sprite = client.created[0];
    await sprite.launched.promise;
    await new Promise(resolve => setImmediate(resolve));
    running.interrupt!();
    const result = await running.wait();
    assert.equal(result.exitCode, 143);
    assert.equal(result.interrupted, true);
    await running.release!();

    const launches = sprite.launches.length;
    const early = runtime.start(builder.build());
    early.interrupt!();
    await assert.rejects(early.wait(), (error: Error) => error instanceof AgentRunInterruptedBeforeStartError);
    await early.release!();
    assert.equal(sprite.launches.length, launches, 'the interrupted run never launched the agent');
});
