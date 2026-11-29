import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ANTIGRAVITY_FORMAT, refreshCases, warnings } from './fixtures/oauthRefreshCases.js';

// Agent entrypoints start as root, run the task as node, and then copy a few
// task-written files back to host mounts. scripts/task-file-transfer.py is the
// only way those copies may happen: it reads as node and writes with the
// entrypoint's privileges, never following a symlink and never committing a
// partial or oversized file. scripts/privileged-post-task.sh wraps every such
// step in a fixed PATH. These tests drive both directly.

const TRANSFER = path.join(process.cwd(), 'scripts/task-file-transfer.py');
const HELPER = path.join(process.cwd(), 'scripts/privileged-post-task.sh');
// Agent-image entrypoints only. fly-launch-entrypoint.sh is the control-plane (app image) entry for
// Fly dashboard launches: it starts ProPR and Valkey, never runs a task, and ships in Dockerfile.app.prod.
const APP_IMAGE_ENTRYPOINTS = new Set(['fly-launch-entrypoint.sh']);
const ENTRYPOINTS = fs.readdirSync(path.join(process.cwd(), 'scripts')).filter(name => name.endsWith('-entrypoint.sh') && !APP_IMAGE_ENTRYPOINTS.has(name));

function withSandbox(body: (dir: string) => void): void {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'propr-post-task-')));
    try {
        body(dir);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
}

const transfer = (args: string[], input?: Buffer | string) => spawnSync('/usr/bin/python3', ['-I', TRANSFER, ...args], { input });

/** read | write, as propr_copy_task_file_back runs them. */
function copy(sourceRoot: string, sourceRel: string, destRoot: string, destRel: string, max = 1024, mode = '0600', ...flags: string[]) {
    const reader = transfer([sourceRel.startsWith('match:') ? 'read-match' : 'read', sourceRoot, sourceRel.replace(/^match:/, ''), String(max)]);
    const writer = transfer(['write', destRoot, destRel, String(max), mode, ...flags], reader.stdout);
    return { reader: reader.status, writer: writer.status, stderr: `${reader.stderr}${writer.stderr}` };
}

describe('task-file-transfer.py', { skip: fs.existsSync('/usr/bin/python3') ? false : 'needs /usr/bin/python3' }, () => {
    test('copies a regular file, keeps the destination mode and leaves no temp file', () => {
        withSandbox(dir => {
            fs.mkdirSync(path.join(dir, 'runtime'));
            fs.mkdirSync(path.join(dir, 'host'));
            fs.writeFileSync(path.join(dir, 'runtime', 'auth.json'), 'refreshed', { mode: 0o644 });
            fs.writeFileSync(path.join(dir, 'host', 'auth.json'), 'seeded', { mode: 0o640 });
            assert.deepEqual(copy(path.join(dir, 'runtime'), 'auth.json', path.join(dir, 'host'), 'auth.json'), { reader: 0, writer: 0, stderr: '' });
            assert.equal(fs.readFileSync(path.join(dir, 'host', 'auth.json'), 'utf8'), 'refreshed');
            assert.equal(fs.statSync(path.join(dir, 'host', 'auth.json')).mode & 0o777, 0o640);
            assert.deepEqual(fs.readdirSync(path.join(dir, 'host')), ['auth.json']);
        });
    });

    test('a new destination gets the given mode, and --parents creates its directories', () => {
        withSandbox(dir => {
            fs.mkdirSync(path.join(dir, 'runtime', 'cli'), { recursive: true });
            fs.mkdirSync(path.join(dir, 'host'));
            fs.writeFileSync(path.join(dir, 'runtime', 'cli', 'token'), 'token');
            assert.equal(copy(path.join(dir, 'runtime'), 'cli/token', path.join(dir, 'host'), 'cli/token').writer, 2, 'missing parents are refused without --parents');
            assert.equal(copy(path.join(dir, 'runtime'), 'cli/token', path.join(dir, 'host'), 'cli/token', 1024, '0600', '--parents').writer, 0);
            assert.equal(fs.readFileSync(path.join(dir, 'host', 'cli', 'token'), 'utf8'), 'token');
            assert.equal(fs.statSync(path.join(dir, 'host', 'cli', 'token')).mode & 0o777, 0o600);
        });
    });

    test('digest prints a host file\'s SHA-256, or "absent", and refuses a symlinked one', () => {
        withSandbox(dir => {
            fs.mkdirSync(path.join(dir, 'host', 'cli'), { recursive: true });
            fs.writeFileSync(path.join(dir, 'host', 'cli', 'token'), 'token-1');
            fs.writeFileSync(path.join(dir, 'secret'), 'secret');
            fs.symlinkSync(path.join(dir, 'secret'), path.join(dir, 'host', 'link'));
            const digest = (rel: string) => transfer(['digest', path.join(dir, 'host'), rel, '1024']);
            assert.equal(String(digest('cli/token').stdout).trim(), createHash('sha256').update('token-1').digest('hex'));
            assert.equal(String(digest('cli/missing').stdout).trim(), 'absent');
            assert.equal(String(digest('missing-dir/token').stdout).trim(), 'absent');
            assert.equal(digest('link').status, 2);
            assert.equal(String(digest('link').stdout), '');
        });
    });

    test('snapshot copies a host file for the run and prints the digest of exactly the copied bytes', () => {
        withSandbox(dir => {
            const host = path.join(dir, 'host');
            const runtime = path.join(dir, 'runtime');
            fs.mkdirSync(path.join(host, 'cli'), { recursive: true });
            fs.mkdirSync(path.join(runtime, 'cli'), { recursive: true });
            fs.writeFileSync(path.join(host, 'cli', 'token'), 'token-1', { mode: 0o640 });
            fs.writeFileSync(path.join(dir, 'secret'), 'secret');
            fs.symlinkSync(path.join(dir, 'secret'), path.join(host, 'link'));
            const snapshot = (rel: string, max = 1024) => transfer(['snapshot', host, rel, String(max), runtime]);

            const result = snapshot('cli/token');
            assert.equal(result.status, 0, String(result.stderr));
            assert.equal(String(result.stdout).trim(), createHash('sha256').update('token-1').digest('hex'));
            assert.equal(fs.readFileSync(path.join(runtime, 'cli', 'token'), 'utf8'), 'token-1');
            assert.equal(fs.statSync(path.join(runtime, 'cli', 'token')).mode & 0o777, 0o640, 'keeps the mode, like cp -p');
            assert.deepEqual(fs.readdirSync(path.join(runtime, 'cli')), ['token'], 'no temp file left behind');
            // The baseline matches the copy, so a run that did not refresh writes nothing back.
            assert.deepEqual(copy(runtime, 'cli/token', host, 'cli/token', 1024, '0600', `--if-unchanged=${String(result.stdout).trim()}`), { reader: 0, writer: 0, stderr: '' });

            // No host file: "absent", nothing copied.
            assert.equal(String(snapshot('cli/missing').stdout).trim(), 'absent');
            assert.equal(String(snapshot('missing-dir/token').stdout).trim(), 'absent');
            assert.equal(fs.existsSync(path.join(runtime, 'cli', 'missing')), false);
            // Symlinked or oversized: refused, nothing copied, no baseline.
            for (const [rel, max] of [['link', 1024], ['cli/token', 3]] as const) {
                fs.rmSync(path.join(runtime, rel), { force: true });
                const refused = snapshot(rel, max);
                assert.equal(refused.status, 2);
                assert.equal(String(refused.stdout), '');
                assert.equal(fs.existsSync(path.join(runtime, rel)), false);
            }
        });
    });

    test('--if-unchanged writes only while the destination still matches the baseline, under a directory lock', () => {
        withSandbox(dir => {
            const runtime = path.join(dir, 'runtime');
            const host = path.join(dir, 'host');
            fs.mkdirSync(runtime);
            fs.mkdirSync(host, { mode: 0o700 });
            const hostToken = path.join(host, 'token');
            fs.writeFileSync(hostToken, 'token-1', { mode: 0o640 });
            const baseline = String(transfer(['digest', host, 'token', '1024']).stdout).trim();
            const copyIfUnchanged = (expected = baseline) => copy(runtime, 'token', host, 'token', 1024, '0600', `--if-unchanged=${expected}`);

            // Nothing refreshed: the host file is not even replaced.
            fs.writeFileSync(path.join(runtime, 'token'), 'token-1');
            const inode = fs.statSync(hostToken).ino;
            assert.deepEqual(copyIfUnchanged(), { reader: 0, writer: 0, stderr: '' });
            assert.equal(fs.statSync(hostToken).ino, inode);

            // A host login since the baseline wins (status 4) and leaves no temp file.
            fs.writeFileSync(path.join(runtime, 'token'), 'token-2');
            fs.writeFileSync(hostToken, 'host-login');
            assert.deepEqual(copyIfUnchanged(), { reader: 0, writer: 4, stderr: '' });
            assert.equal(fs.readFileSync(hostToken, 'utf8'), 'host-login');
            assert.deepEqual(fs.readdirSync(host), ['token']);

            // A refresh against an unchanged host is written, keeping the mode.
            fs.writeFileSync(hostToken, 'token-1');
            assert.deepEqual(copyIfUnchanged(), { reader: 0, writer: 0, stderr: '' });
            assert.equal(fs.readFileSync(hostToken, 'utf8'), 'token-2');
            assert.equal(fs.statSync(hostToken).mode & 0o777, 0o640);

            // A host logout since the baseline wins too; "absent" creates a first login.
            fs.rmSync(hostToken);
            assert.equal(copyIfUnchanged().writer, 4);
            assert.equal(fs.existsSync(hostToken), false);
            assert.equal(copyIfUnchanged('absent').writer, 0);
            assert.equal(fs.readFileSync(hostToken, 'utf8'), 'token-2');

            // A destination replaced by a symlink is refused, not written through.
            fs.writeFileSync(path.join(dir, 'secret'), 'secret');
            fs.rmSync(hostToken);
            fs.symlinkSync(path.join(dir, 'secret'), hostToken);
            fs.writeFileSync(path.join(runtime, 'token'), 'token-3');
            assert.equal(copyIfUnchanged(createHash('sha256').update('secret').digest('hex')).writer, 2);
            assert.equal(fs.readFileSync(path.join(dir, 'secret'), 'utf8'), 'secret');

            // Malformed baselines are usage errors.
            assert.equal(copyIfUnchanged('not-a-digest').writer, 2);
        });
    });

    // Antigravity's token: the task can rewrite it too, so only a change that
    // looks like a genuine OAuth refresh is written (scripts/oauth_refresh_policy.py).
    describe('--oauth-refresh=antigravity', () => {
        const cases = refreshCases(ANTIGRAVITY_FORMAT);
        /** The same moment as the UTC timestamp `iso`, written as wall time at this offset ("+hh:mm", minutes up to 99). */
        const withOffset = (iso: string, offset: string) => {
            const minutes = (offset[0] === '-' ? -1 : 1) * (Number(offset.slice(1, 3)) * 60 + Number(offset.slice(4, 6)));
            return new Date(Date.parse(iso) + minutes * 60_000).toISOString().replace(/Z$/, offset);
        };
        // A Go oauth2.Token as agy stores it: token_type is no token field.
        const seededToken = { ...cases.seeded, token_type: 'Bearer' };
        function withToken(body: (paths: { runtime: string; host: string; hostToken: string; copyRefresh: () => ReturnType<typeof copy> }) => void): void {
            withSandbox(dir => {
                const runtime = path.join(dir, 'runtime');
                const host = path.join(dir, 'host');
                fs.mkdirSync(runtime);
                fs.mkdirSync(host, { mode: 0o700 });
                const hostToken = path.join(host, 'token');
                fs.writeFileSync(hostToken, JSON.stringify(seededToken), { mode: 0o640 });
                const baseline = String(transfer(['digest', host, 'token', '1024']).stdout).trim();
                body({
                    runtime, host, hostToken,
                    copyRefresh: () => copy(runtime, 'token', host, 'token', 4096, '0600', `--if-unchanged=${baseline}`, '--oauth-refresh=antigravity'),
                });
            });
        }

        test('accepts a genuine-looking refresh whose expiry has a valid non-UTC offset', () => {
            withToken(({ runtime, hostToken, copyRefresh }) => {
                const refreshed = { ...cases.genuine, expiry: withOffset(String(cases.genuine.expiry), '-23:59') };
                fs.writeFileSync(path.join(runtime, 'token'), JSON.stringify(refreshed));
                assert.deepEqual(copyRefresh(), { reader: 0, writer: 0, stderr: '' });
                assert.deepEqual(JSON.parse(fs.readFileSync(hostToken, 'utf8')), { ...seededToken, ...refreshed });
            });
        });

        test('accepts a genuine-looking refresh, merging only the token fields into the host token', () => {
            withToken(({ runtime, host, hostToken, copyRefresh }) => {
                fs.writeFileSync(path.join(runtime, 'token'), JSON.stringify({ ...cases.genuine, token_type: 'task-edit', extra: 'task' }));
                assert.deepEqual(copyRefresh(), { reader: 0, writer: 0, stderr: '' });
                assert.deepEqual(JSON.parse(fs.readFileSync(hostToken, 'utf8')), { ...seededToken, ...cases.genuine });
                assert.equal(fs.statSync(hostToken).mode & 0o777, 0o640);
                assert.deepEqual(fs.readdirSync(host), ['token']);
            });
        });

        const refused = [
            ...cases.refused.map(({ name, entry, rule }) => ({ name, content: JSON.stringify(entry), rule })),
            { name: 'the refreshed file is not JSON', content: 'token-2', rule: /the refreshed token is not a JSON object/ },
            { name: 'the refresh token was removed', content: JSON.stringify({ ...cases.genuine, refresh_token: undefined }), rule: /refresh_token was removed/ },
            // Out-of-range offsets that timedelta would normalize into the genuine expiry
            // (+00:99 as +01:39), but that Go cannot read back.
            ...['+00:99', '-00:60', '+24:00'].map(offset => ({
                name: `the expiry has the invalid RFC 3339 offset ${offset}`,
                content: JSON.stringify({ ...cases.genuine, expiry: withOffset(String(cases.genuine.expiry), offset) }),
                rule: /expiry is not a valid RFC 3339 timestamp/,
            })),
            // The same genuine instant in spellings Python's int() and RFC 3339
            // accept but Go's time.Time JSON decoding does not: the expiry is
            // persisted unnormalized, so a later agy run could not read the login.
            ...[
                { spelling: 'a lowercase t separator', edit: (iso: string) => iso.replace('T', 't') },
                { spelling: 'a lowercase z zone', edit: (iso: string) => iso.replace(/Z$/, 'z') },
                { spelling: 'lowercase t and z', edit: (iso: string) => iso.replace('T', 't').replace(/Z$/, 'z') },
                { spelling: 'a lowercase t with a numeric offset', edit: (iso: string) => withOffset(iso, '+02:00').replace('T', 't') },
                // Arabic-Indic, fullwidth and Devanagari digits in the year, seconds and fraction.
                { spelling: 'Unicode digits in the year', edit: (iso: string) => iso.replace(/^\d/, digit => String.fromCodePoint(0x660 + Number(digit))) },
                { spelling: 'Unicode digits in the seconds', edit: (iso: string) => iso.replace(/(\d)\./, (_, digit: string) => `${String.fromCodePoint(0xff10 + Number(digit))}.`) },
                { spelling: 'Unicode digits in the fraction', edit: (iso: string) => iso.replace(/\.(\d)/, (_, digit: string) => `.${String.fromCodePoint(0x966 + Number(digit))}`) },
            ].map(({ spelling, edit }) => ({
                name: `the expiry has ${spelling}`,
                content: JSON.stringify({ ...cases.genuine, expiry: edit(String(cases.genuine.expiry)) }),
                rule: /expiry is not a valid RFC 3339 timestamp/,
            })),
        ];
        for (const { name, content, rule } of refused) {
            test(`refuses a change where ${name}, keeps the host token and warns once (status 5)`, () => {
                withToken(({ runtime, host, hostToken, copyRefresh }) => {
                    const before = fs.readFileSync(hostToken);
                    const inode = fs.statSync(hostToken).ino;
                    fs.writeFileSync(path.join(runtime, 'token'), content);
                    const result = copyRefresh();
                    assert.equal(result.writer, 5, result.stderr);
                    assert.deepEqual(fs.readFileSync(hostToken), before);
                    assert.equal(fs.statSync(hostToken).ino, inode, 'not replaced');
                    assert.deepEqual(fs.readdirSync(host), ['token'], 'no temp file left behind');
                    const lines = warnings(result.stderr);
                    assert.equal(lines.length, 1, result.stderr);
                    assert.match(lines[0], /^Warning: not writing Antigravity OAuth credentials back for Google: /);
                    assert.match(lines[0], rule);
                });
            });
        }

        test('refuses a first login where the host had no token, and needs --if-unchanged', () => {
            withSandbox(dir => {
                fs.mkdirSync(path.join(dir, 'runtime'));
                fs.mkdirSync(path.join(dir, 'host'));
                fs.writeFileSync(path.join(dir, 'runtime', 'token'), JSON.stringify(cases.genuine));
                const absent = copy(path.join(dir, 'runtime'), 'token', path.join(dir, 'host'), 'token', 4096, '0600', '--if-unchanged=absent', '--oauth-refresh=antigravity');
                assert.equal(absent.writer, 5, absent.stderr);
                assert.match(absent.stderr, /the host token is not a JSON object/);
                assert.equal(fs.existsSync(path.join(dir, 'host', 'token')), false);
                assert.equal(copy(path.join(dir, 'runtime'), 'token', path.join(dir, 'host'), 'token', 4096, '0600', '--oauth-refresh=antigravity').writer, 2);
                assert.equal(copy(path.join(dir, 'runtime'), 'token', path.join(dir, 'host'), 'token', 4096, '0600', '--if-unchanged=absent', '--oauth-refresh=unknown').writer, 2);
            });
        });
    });

    test('--if-unchanged gives up, leaving the destination alone, while another writer holds the directory lock', () => {
        withSandbox(dir => {
            fs.mkdirSync(path.join(dir, 'runtime'));
            fs.mkdirSync(path.join(dir, 'host'));
            fs.writeFileSync(path.join(dir, 'runtime', 'token'), 'token-2');
            fs.writeFileSync(path.join(dir, 'host', 'token'), 'token-1');
            const baseline = String(transfer(['digest', path.join(dir, 'host'), 'token', '1024']).stdout).trim();
            const reader = transfer(['read', path.join(dir, 'runtime'), 'token', '1024']);
            // Hold the host directory's lock from this python3, then run the writer as a
            // child: it opens its own descriptor, so the flock conflicts. No shell involved.
            const holder = [
                'import fcntl, os, subprocess, sys',
                'fd = os.open(sys.argv[1], os.O_RDONLY | os.O_DIRECTORY)',
                'fcntl.flock(fd, fcntl.LOCK_EX)',
                'with open(sys.argv[4], "rb") as frame:',
                '    status = subprocess.run(["/usr/bin/python3", "-I", sys.argv[2], "write", sys.argv[1], "token", "1024", "0600", "--if-unchanged=" + sys.argv[3]], stdin=frame).returncode',
                'sys.exit(status)',
            ].join('\n');
            const frame = path.join(dir, 'frame');
            fs.writeFileSync(frame, reader.stdout);
            const result = spawnSync('/usr/bin/python3', ['-I', '-c', holder, path.join(dir, 'host'), TRANSFER, baseline, frame], { encoding: 'utf8' });
            assert.equal(result.status, 2, result.stderr);
            assert.match(result.stderr, /stayed locked/);
            assert.equal(fs.readFileSync(path.join(dir, 'host', 'token'), 'utf8'), 'token-1');
            assert.deepEqual(fs.readdirSync(path.join(dir, 'host')), ['token']);
        });
    });

    test('a missing source is reported as nothing to copy and leaves the destination alone', () => {
        withSandbox(dir => {
            fs.mkdirSync(path.join(dir, 'host'));
            fs.writeFileSync(path.join(dir, 'host', 'auth.json'), 'seeded');
            assert.deepEqual(copy(path.join(dir, 'runtime'), 'auth.json', path.join(dir, 'host'), 'auth.json'), { reader: 3, writer: 3, stderr: '' });
            assert.equal(fs.readFileSync(path.join(dir, 'host', 'auth.json'), 'utf8'), 'seeded');
        });
    });

    test('refuses a source that is a symlink, a hard link, sits under a symlinked directory, is not regular, or is too large', () => {
        withSandbox(dir => {
            const runtime = path.join(dir, 'runtime');
            fs.mkdirSync(path.join(runtime, 'real'), { recursive: true });
            fs.mkdirSync(path.join(dir, 'host'));
            fs.writeFileSync(path.join(dir, 'secret'), 'secret');
            fs.writeFileSync(path.join(dir, 'host', 'auth.json'), 'seeded');
            fs.symlinkSync(path.join(dir, 'secret'), path.join(runtime, 'symlink'));
            fs.linkSync(path.join(dir, 'secret'), path.join(runtime, 'hardlink'));
            fs.writeFileSync(path.join(runtime, 'real', 'auth.json'), 'via a linked directory');
            fs.symlinkSync(path.join(runtime, 'real'), path.join(runtime, 'linked'));
            fs.mkdirSync(path.join(runtime, 'directory'));
            fs.writeFileSync(path.join(runtime, 'large'), 'x'.repeat(2048));
            for (const [name, reason] of [['symlink', /symbolic link/], ['hardlink', /hard links/], ['linked/auth.json', /symbolic link/], ['directory', /not a regular file/], ['large', /larger than/]] as const) {
                const result = copy(runtime, name, path.join(dir, 'host'), 'auth.json');
                assert.equal(result.reader, 2, name);
                assert.notEqual(result.writer, 0, name);
                assert.match(result.stderr, reason, name);
                assert.equal(fs.readFileSync(path.join(dir, 'host', 'auth.json'), 'utf8'), 'seeded', `${name}: the host keeps its file`);
            }
        });
    });

    test('refuses a symlink in the destination path and replaces a destination symlink without writing through it', () => {
        withSandbox(dir => {
            fs.mkdirSync(path.join(dir, 'runtime'));
            fs.mkdirSync(path.join(dir, 'elsewhere'));
            fs.mkdirSync(path.join(dir, 'host'));
            fs.writeFileSync(path.join(dir, 'runtime', 'token'), 'token');
            fs.symlinkSync(path.join(dir, 'elsewhere'), path.join(dir, 'host', 'cli'));
            const linkedParent = copy(path.join(dir, 'runtime'), 'token', path.join(dir, 'host'), 'cli/token', 1024, '0600', '--parents');
            assert.equal(linkedParent.writer, 2);
            assert.match(linkedParent.stderr, /symbolic link or not a directory/);
            assert.deepEqual(fs.readdirSync(path.join(dir, 'elsewhere')), []);
            fs.symlinkSync(path.join(dir, 'host'), path.join(dir, 'linked-host'));
            assert.equal(copy(path.join(dir, 'runtime'), 'token', path.join(dir, 'linked-host'), 'token').writer, 2, 'a symlinked destination root is refused');

            fs.writeFileSync(path.join(dir, 'victim'), 'untouched');
            fs.symlinkSync(path.join(dir, 'victim'), path.join(dir, 'host', 'token'));
            assert.equal(copy(path.join(dir, 'runtime'), 'token', path.join(dir, 'host'), 'token', 1024, '0644', '--force-mode').writer, 0);
            assert.equal(fs.lstatSync(path.join(dir, 'host', 'token')).isFile(), true);
            assert.equal(fs.readFileSync(path.join(dir, 'host', 'token'), 'utf8'), 'token');
            assert.equal(fs.statSync(path.join(dir, 'host', 'token')).mode & 0o777, 0o644);
            assert.equal(fs.readFileSync(path.join(dir, 'victim'), 'utf8'), 'untouched');
        });
    });

    test('commits only a complete frame: truncated, padded, oversized or malformed input leaves the destination alone', () => {
        withSandbox(dir => {
            fs.mkdirSync(path.join(dir, 'host'));
            fs.writeFileSync(path.join(dir, 'host', 'auth.json'), 'seeded');
            for (const input of ['propr-task-file-v1 10\nshort', 'propr-task-file-v1 2\nok!', 'propr-task-file-v1 4096\n', 'garbage\n', 'propr-task-file-v1 -1\n']) {
                const result = transfer(['write', path.join(dir, 'host'), 'auth.json', '1024', '0600'], input);
                assert.equal(result.status, 2, JSON.stringify(input));
                assert.equal(fs.readFileSync(path.join(dir, 'host', 'auth.json'), 'utf8'), 'seeded');
                assert.deepEqual(fs.readdirSync(path.join(dir, 'host')), ['auth.json'], 'no temp file left behind');
            }
            assert.equal(transfer(['write', path.join(dir, 'host'), 'auth.json', '1024', '0600'], '').status, 3, 'empty input is nothing to copy');
            assert.equal(transfer(['write', path.join(dir, 'host'), '../auth.json', '1024', '0600'], 'propr-task-file-v1 0\n').status, 2, '.. is refused');
        });
    });

    test('read-match finds the transcript without following symlinked directories', () => {
        withSandbox(dir => {
            const brain = path.join(dir, 'brain');
            fs.mkdirSync(path.join(dir, 'outside', '.system_generated', 'logs'), { recursive: true });
            fs.writeFileSync(path.join(dir, 'outside', '.system_generated', 'logs', 'transcript.jsonl'), 'outside');
            fs.mkdirSync(brain);
            fs.symlinkSync(path.join(dir, 'outside'), path.join(brain, 'a-linked'));
            fs.mkdirSync(path.join(dir, 'out'));
            assert.equal(copy(brain, 'match:.system_generated/logs/transcript.jsonl', path.join(dir, 'out'), 'transcript.jsonl').reader, 3);
            fs.mkdirSync(path.join(brain, 'b-conversation', '.system_generated', 'logs'), { recursive: true });
            fs.writeFileSync(path.join(brain, 'b-conversation', '.system_generated', 'logs', 'transcript.jsonl'), '{"step":1}\n');
            assert.equal(copy(brain, 'match:.system_generated/logs/transcript.jsonl', path.join(dir, 'out'), 'transcript.jsonl').writer, 0);
            assert.equal(fs.readFileSync(path.join(dir, 'out', 'transcript.jsonl'), 'utf8'), '{"step":1}\n');
        });
    });
});

describe('privileged-post-task.sh', () => {
    test('run_privileged_post_task fixes PATH, empties the exported environment and keeps shell variables', () => {
        withSandbox(dir => {
            // A planted `env` first on PATH must not run: the step names /usr/bin/env.
            fs.writeFileSync(path.join(dir, 'env'), '#!/bin/sh\necho planted\n', { mode: 0o755 });
            // The parent shell sources BASH_ENV at startup, so it must stay silent; the step's
            // environment listing still proves BASH_ENV is not passed on to the step. stdin is
            // /dev/null because bash skips BASH_ENV (sourcing ~/.bashrc instead) when stdin is a
            // socket, which Node's default stdin pipe is.
            fs.writeFileSync(path.join(dir, 'bash-env'), ':\n');
            const script = [
                // The helper path arrives as $1, and bash runs the script from a file rather
                // than `-c`, so no path is spliced into a shell command string.
                '. "$1"',
                'shift',
                'shell_only=kept',
                'step() { printf "%s|%s|" "$shell_only" "$PWD"; /usr/bin/env | /usr/bin/sort | /usr/bin/tr "\\n" " "; }',
                'run_privileged_post_task WANTED=yes step',
            ].join('\n');
            const scriptPath = path.join(dir, 'privileged-post-task-test.sh');
            fs.writeFileSync(scriptPath, `${script}\n`);
            const result = spawnSync('/bin/bash', [scriptPath, HELPER], {
                env: { PATH: `${dir}:/usr/bin:/bin`, SECRET_TOKEN: 'leak', BASH_ENV: path.join(dir, 'bash-env'), LD_PRELOAD: 'nope' }, encoding: 'utf8', cwd: dir, stdio: ['ignore', 'pipe', 'pipe'],
            });
            assert.equal(result.status, 0, result.stderr);
            const [shellOnly, cwd, environment] = result.stdout.split('|');
            assert.equal(shellOnly, 'kept');
            assert.equal(cwd, '/');
            assert.deepEqual(environment.trim().split(' ').filter(entry => !entry.startsWith('_=')).sort(), ['LC_ALL=C', 'PATH=/usr/sbin:/usr/bin:/sbin:/bin', 'WANTED=yes']);
        });
    });

    test('every entrypoint with work after the task sources the helper by its root-owned path and runs that work through it', () => {
        const supervisedEntrypoints = [];
        for (const name of ENTRYPOINTS) {
            const script = fs.readFileSync(path.join(process.cwd(), 'scripts', name), 'utf8');
            if (name === 'pi-entrypoint.sh') {
                // Pi supervises its task itself (backgrounded exec_as_node + wait loop) and hardens
                // its post-task section inline; piCredentials.test.ts covers that behaviour.
                const postTask = script.slice(script.indexOf('# ---- Post-task privileged steps'));
                assert.match(script, /^POST_TASK_PATH=\/usr\/sbin:\/usr\/bin:\/sbin:\/bin$/m, `${name} fixes the post-task PATH`);
                assert.match(postTask, /^export PATH="\$POST_TASK_PATH"$/m, `${name} resets PATH before post-task steps`);
                assert.match(postTask, /^cd \/$/m, `${name} leaves the task-writable cwd before post-task steps`);
                continue;
            }
            const call = /^\s*run_supervised_task .*$/m.exec(script);
            if (!call) {
                // Without supervision every task launch must replace the shell, leaving nothing to run after it.
                for (const line of script.split('\n').filter(candidate => /\b(?:su-exec|gosu) node\b/.test(candidate) && !/^\s*#/.test(candidate))) {
                    assert.match(line, /\bexec (?:su-exec|gosu) node\b|\$\(su-exec node|! su-exec node test /, `${name}: ${line.trim()}`);
                }
                continue;
            }
            supervisedEntrypoints.push(name);
            assert.match(script, /^\. \/opt\/propr\/privileged-post-task\.sh$/m, `${name} must source the shared helper`);
            const afterTask = script.slice(call.index + call[0].length, script.indexOf('exit "$command_status"', call.index));
            const steps = afterTask.split('\n').map(line => line.trim()).filter(line => line && !line.startsWith('#') && !/^(?:if \[ -n "\$\w+" \]; then|fi)$/.test(line));
            assert.ok(steps.length > 0, `${name} has post-task steps`);
            for (const step of steps) assert.match(step, /^run_privileged_post_task \S/, `${name}: post-task step outside run_privileged_post_task: ${step}`);
            for (const trap of script.match(/^\s*trap '.*' EXIT$/gm) ?? []) assert.match(trap, /trap 'run_privileged_post_task /, `${name}: ${trap.trim()}`);
        }
        assert.deepEqual(supervisedEntrypoints.sort(), ['antigravity-entrypoint.sh', 'opencode-entrypoint.sh']);
    });

    test('the image installs entrypoints and the helper root-owned', () => {
        const dockerfile = fs.readFileSync(path.join(process.cwd(), 'Dockerfile.agent'), 'utf8');
        for (const name of ENTRYPOINTS) {
            const copy = dockerfile.split(/\n(?=COPY )/).find(block => block.startsWith('COPY ') && block.includes(`scripts/${name}`));
            assert.ok(copy, `${name} is copied into the image`);
            assert.doesNotMatch(copy, /--chown/, `${name} must be root-owned in the image`);
        }
        assert.match(dockerfile, /^COPY scripts\/privileged-post-task\.sh \/opt\/propr\/privileged-post-task\.sh$/m);
        assert.match(dockerfile, /^COPY scripts\/task-file-transfer\.py \/opt\/propr\/task-file-transfer\.py$/m);
    });
});
