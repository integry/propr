import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import {
    GOAL_SESSION_CARRY_SCRIPT, GOAL_SESSION_PART_BYTES, GOAL_SESSION_PART_PREFIX, GOAL_SESSION_RETURN_FILES, GoalSessionStateError,
    REMOTE_GOAL_SESSION_DIR, REMOTE_GOAL_SESSION_SEED, goalSessionCarryCommand, packGoalSessionState, parseGoalSessionArchive,
    readReturnedGoalSessionArchive, stageRemoteGoalSession, writeGoalSessionFiles,
} from '../packages/core/src/agents/runtime/goalSessionState.ts';
import { isRemoteGoalSessionSeedMount, remoteRuntimeHome, unsupportedRemoteRunMount } from '../packages/core/src/agents/runtime/remoteRunMounts.ts';
import { unsupportedMount as unsupportedSpriteMount } from '../packages/core/src/agents/runtime/sprites/spritesRun.ts';
import { unsupportedFlyMount } from '../packages/core/src/agents/runtime/fly/launch.ts';
import type { AgentRunMount } from '../packages/core/src/agents/runtime/types.ts';

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'propr-goal-session-state-test-'));
after(() => fs.rmSync(scratch, { recursive: true, force: true }));
const dir = (name: string) => {
    const created = path.join(scratch, name);
    fs.mkdirSync(created, { recursive: true });
    return created;
};
const archiveOf = (files: unknown, version = 1) => gzipSync(JSON.stringify({ version, files }));
type Bind = Extract<AgentRunMount, { type: 'bind' }>;
const bind = (fields: Partial<Bind>): Bind => ({ type: 'bind', source: '/host', target: '/tmp/x', readOnly: false, purpose: 'data', order: 0, ...fields });

test('session state round-trips through an archive into another store', () => {
    const source = dir('round-trip-source');
    fs.writeFileSync(path.join(source, '2026-12-10_abc.jsonl'), '{"type":"session"}\n');
    fs.writeFileSync(path.join(source, 'notes.txt'), 'kept');
    // Not session files: links, directories, hidden names and returned parts.
    fs.symlinkSync('/etc/passwd', path.join(source, 'linked.jsonl'));
    fs.mkdirSync(path.join(source, 'nested'));
    fs.writeFileSync(path.join(source, '.hidden'), 'skipped');
    fs.writeFileSync(path.join(source, `${GOAL_SESSION_PART_PREFIX}0`), 'skipped');
    const archive = packGoalSessionState(source);
    assert.ok(archive);
    const files = parseGoalSessionArchive(archive);
    assert.deepEqual(files.map(file => file.name), ['2026-12-10_abc.jsonl', 'notes.txt']);
    const target = dir('round-trip-target');
    writeGoalSessionFiles(target, files);
    assert.equal(fs.readFileSync(path.join(target, '2026-12-10_abc.jsonl'), 'utf8'), '{"type":"session"}\n');
    assert.equal(fs.statSync(path.join(target, 'notes.txt')).mode & 0o777, 0o600);
});

test('an empty or missing store has nothing to carry', () => {
    assert.equal(packGoalSessionState(dir('empty')), undefined);
    assert.equal(packGoalSessionState(path.join(scratch, 'missing')), undefined);
});

test('a store over the size limits is refused with a clear reason', () => {
    const store = dir('oversized');
    fs.writeFileSync(path.join(store, 'big.jsonl'), Buffer.alloc(4096, 'a'));
    assert.throws(() => packGoalSessionState(store, { maxRawBytes: 1024 }), /over 0\.0 MiB and cannot be carried/);
    fs.writeFileSync(path.join(store, 'random.jsonl'), Buffer.from(Array.from({ length: 64 * 1024 }, () => Math.floor(Math.random() * 256))));
    assert.throws(() => packGoalSessionState(store, { maxSeedBytes: 1024 }), (error: Error) => error instanceof GoalSessionStateError && /Continue this goal on the Docker runtime/.test(error.message));
});

test('returned archives cannot write outside the session store', () => {
    for (const name of ['../escape.jsonl', '/etc/passwd', 'a/b.jsonl', '.hidden', '', `${GOAL_SESSION_PART_PREFIX}1`]) {
        assert.throws(() => parseGoalSessionArchive(archiveOf([[name, Buffer.from('x').toString('base64')]])), /Invalid goal session file name/, name);
    }
    assert.throws(() => parseGoalSessionArchive(archiveOf([['a.jsonl', 'eA=='], ['a.jsonl', 'eA==']])), /Invalid goal session file name/);
    assert.throws(() => parseGoalSessionArchive(archiveOf([['a.jsonl', 'not base64!']])), /Invalid goal session file content/);
    assert.throws(() => parseGoalSessionArchive(archiveOf([], 2)), /Invalid goal session archive/);
    assert.throws(() => parseGoalSessionArchive(Buffer.from('not gzip')), /Invalid goal session archive/);
    assert.throws(() => parseGoalSessionArchive(archiveOf([['a.jsonl', Buffer.alloc(2048).toString('base64')]]), 1024), /over/);
    // A bomb is cut off while decompressing.
    assert.throws(() => parseGoalSessionArchive(gzipSync(Buffer.alloc(8 * 1024 * 1024, ' ')), 1024), /Invalid goal session archive/);
});

test('returned files replace a link at their name instead of following it', () => {
    const store = dir('link-store');
    const outside = path.join(dir('outside'), 'target.jsonl');
    fs.writeFileSync(outside, 'untouched');
    fs.symlinkSync(outside, path.join(store, 'session.jsonl'));
    writeGoalSessionFiles(store, [{ name: 'session.jsonl', content: Buffer.from('new') }]);
    assert.equal(fs.readFileSync(outside, 'utf8'), 'untouched');
    assert.equal(fs.lstatSync(path.join(store, 'session.jsonl')).isSymbolicLink(), false);
    assert.equal(fs.readFileSync(path.join(store, 'session.jsonl'), 'utf8'), 'new');
});

test('returned parts are joined in order and stop at the first missing part', () => {
    const out = dir('parts');
    const archive = archiveOf([['s.jsonl', Buffer.from('hello').toString('base64')]]);
    fs.writeFileSync(path.join(out, GOAL_SESSION_RETURN_FILES[0]), archive.subarray(0, 10));
    fs.writeFileSync(path.join(out, GOAL_SESSION_RETURN_FILES[1]), archive.subarray(10));
    fs.writeFileSync(path.join(out, GOAL_SESSION_RETURN_FILES[3]), 'ignored after a gap');
    assert.deepEqual(readReturnedGoalSessionArchive(out), archive);
    assert.equal(readReturnedGoalSessionArchive(dir('no-parts')), undefined);
});

test('remote runtimes provide the goal session seed and directory mounts', () => {
    const home = bind({ purpose: 'runtime-home', target: REMOTE_GOAL_SESSION_DIR, source: '/host/out' });
    const seed = bind({ purpose: 'prompt', target: REMOTE_GOAL_SESSION_SEED, readOnly: true, source: '/host/seed.gz' });
    assert.deepEqual(remoteRuntimeHome(home), { target: REMOTE_GOAL_SESSION_DIR, source: '/host/out', returnFiles: GOAL_SESSION_RETURN_FILES });
    assert.equal(isRemoteGoalSessionSeedMount(seed), true);
    for (const mount of [home, seed]) {
        assert.equal(unsupportedRemoteRunMount(mount), undefined);
        assert.equal(unsupportedSpriteMount(mount), undefined);
        assert.equal(unsupportedFlyMount(mount), undefined);
    }
    // A read-only runtime home or another directory is not one.
    assert.ok(unsupportedRemoteRunMount({ ...home, readOnly: true }));
    assert.ok(unsupportedRemoteRunMount({ ...home, target: '/tmp/other-home' }));
    assert.equal(GOAL_SESSION_RETURN_FILES.length * GOAL_SESSION_PART_BYTES < 16 * 1024 * 1024, true);
});

const python = spawnSync('python3', ['--version']).status === 0;

test('the in-run wrapper unpacks the seed, runs the provider and returns the session', { skip: !python && 'python3 is not installed' }, () => {
    const store = dir('carry-store');
    fs.writeFileSync(path.join(store, 'old_session.jsonl'), 'line 1\n');
    const stage = stageRemoteGoalSession(store, dir('carry-staging'));
    try {
        assert.ok(stage.seedPath);
        // Stand in for the remote run: the runtime home is the session directory.
        const command = goalSessionCarryCommand(['/bin/sh', '-c', 'cat >> "$0/old_session.jsonl" && echo created > "$0/new_session.jsonl"', stage.outDir]);
        assert.equal(command[3], GOAL_SESSION_CARRY_SCRIPT);
        const args = [...command.slice(1, 4), stage.outDir, stage.seedPath!, ...command.slice(6)];
        execFileSync('python3', args, { input: 'line 2\n' });
        assert.deepEqual(stage.collect(), { files: ['new_session.jsonl', 'old_session.jsonl'], changed: ['new_session.jsonl', 'old_session.jsonl'] });
        assert.equal(fs.readFileSync(path.join(store, 'old_session.jsonl'), 'utf8'), 'line 1\nline 2\n');
        assert.equal(fs.readFileSync(path.join(store, 'new_session.jsonl'), 'utf8'), 'created\n');
    } finally {
        stage.cleanup();
    }
    assert.equal(fs.existsSync(path.dirname(stage.outDir)), false);
});

test('the in-run wrapper keeps the provider exit status and returns state for a first step', { skip: !python && 'python3 is not installed' }, () => {
    const store = dir('carry-first-step');
    const stage = stageRemoteGoalSession(store, dir('carry-first-staging'));
    try {
        assert.equal(stage.seedPath, undefined);
        const command = goalSessionCarryCommand(['/bin/sh', '-c', 'echo s > "$0/first.jsonl"; exit 3', stage.outDir]);
        const result = spawnSync('python3', [...command.slice(1, 4), stage.outDir, path.join(stage.outDir, 'missing-seed.gz'), ...command.slice(6)]);
        assert.equal(result.status, 3);
        assert.deepEqual(stage.collect(), { files: ['first.jsonl'], changed: ['first.jsonl'] });
        assert.equal(fs.readFileSync(path.join(store, 'first.jsonl'), 'utf8'), 's\n');
    } finally {
        stage.cleanup();
    }
});

test('a run that returns no session state is reported as such', () => {
    const stage = stageRemoteGoalSession(dir('carry-none'), dir('carry-none-staging'));
    try { assert.equal(stage.collect(), undefined); }
    finally { stage.cleanup(); }
});

test('a run whose provider changed nothing returns its files as unchanged, and an empty archive as no files', { skip: !python && 'python3 is not installed' }, () => {
    const store = dir('carry-unchanged');
    fs.writeFileSync(path.join(store, 'old_session.jsonl'), 'line 1\n');
    const stage = stageRemoteGoalSession(store, dir('carry-unchanged-staging'));
    try {
        const command = goalSessionCarryCommand(['/bin/true']);
        execFileSync('python3', [...command.slice(1, 4), stage.outDir, stage.seedPath!, ...command.slice(6)]);
        assert.deepEqual(stage.collect(), { files: ['old_session.jsonl'], changed: [] });
    } finally {
        stage.cleanup();
    }
    const empty = stageRemoteGoalSession(dir('carry-empty'), dir('carry-empty-staging'));
    try {
        const command = goalSessionCarryCommand(['/bin/true']);
        execFileSync('python3', [...command.slice(1, 4), empty.outDir, path.join(empty.outDir, 'missing-seed.gz'), ...command.slice(6)]);
        assert.deepEqual(empty.collect(), { files: [], changed: [] });
    } finally {
        empty.cleanup();
    }
});
