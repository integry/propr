import { spawnSync } from 'node:child_process';
import { createHash, scryptSync } from 'node:crypto';
import { mkdtemp, mkdir, writeFile, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildClaudeRefreshScript } from '../packages/core/src/services/agentTankClaudeOAuthRefresh.js';
import { UNVERIFIED_DOCKER_USAGE, usageTokenDigest, verifiedCredentialBootstrap } from '../packages/core/src/services/agentTankBundledProof.js';

const hash = (value: string) => createHash('sha256').update(value).digest('hex');
test('the bootstrap refuses a rotated mount and passes only the exact verified login bytes to the old image wrapper', async t => {
  const temp = await mkdtemp(path.join(tmpdir(), 'propr-probe-proof-'));
  t.after(() => rm(temp, { force: true, recursive: true }));
  const mount = path.join(temp, 'source');
  const config = path.join(temp, 'config.json');
  const file = 'auth.json';
  await mkdir(mount);
  const actual = 'fixture-mounted-login-B';
  await writeFile(path.join(mount, file), actual);
  const run = async (expected: string) => {
    await writeFile(config, JSON.stringify({ agents: [{ provider: 'codex', configPath: mount }] }));
    return spawnSync(process.execPath, ['-e', verifiedCredentialBootstrap(), config], {
      input: JSON.stringify({ kind: 'file', file, digest: hash(expected) }), encoding: 'utf8',
    });
  };
  const rejected = await run('fixture-local-old-login-A');
  assert.equal(rejected.status, 78);
  assert.equal(rejected.stderr.trim(), UNVERIFIED_DOCKER_USAGE);
  assert.equal(rejected.stdout, '');

  assert.equal((await run(actual)).status, 0);
  const pinned = JSON.parse(await readFile(config, 'utf8')).agents[0].configPath;
  assert.notEqual(pinned, mount);
  await writeFile(path.join(mount, file), 'fixture-switch-after-bootstrap');
  assert.equal(await readFile(path.join(pinned, file), 'utf8'), actual);
  assert.equal((await stat(path.join(pinned, file))).mode & 0o777, 0o600);
});

test('Claude explicit OAuth overrides mounted settings and a pasted token cannot switch invisibly', async t => {
  const temp = await mkdtemp(path.join(tmpdir(), 'propr-claude-probe-proof-'));
  t.after(() => rm(temp, { force: true, recursive: true }));
  const mount = path.join(temp, 'source');
  const config = path.join(temp, 'config.json');
  const settings = { env: { CLAUDE_CODE_OAUTH_TOKEN: 'fixture-pasted-b', ANTHROPIC_API_KEY: 'never-stage-me' } };
  await mkdir(mount);
  await writeFile(path.join(mount, 'settings.json'), JSON.stringify(settings));
  await writeFile(path.join(mount, '.credentials.json'), 'fixture-file-c');
  const run = async (kind: 'configured' | 'pasted' | 'file', expected: string, explicit = '') => {
    await writeFile(config, JSON.stringify({ agents: [{ provider: 'claude', configPath: mount }] }));
    return spawnSync(process.execPath, ['-e', verifiedCredentialBootstrap(), config], {
      input: JSON.stringify({ kind, file: kind === 'file' ? '.credentials.json' : 'settings.json', digest: kind === 'file' ? hash(expected) : usageTokenDigest(scryptSync, expected) }),
      env: { ...process.env, CLAUDE_CODE_OAUTH_TOKEN: explicit }, encoding: 'utf8',
    });
  };
  assert.equal((await run('configured', 'fixture-env-a', 'fixture-env-a')).status, 0);
  assert.equal((await run('file', 'fixture-file-c')).status, 78);
  assert.equal((await run('pasted', 'fixture-pasted-a')).status, 78);
  assert.equal((await run('pasted', 'fixture-pasted-b')).status, 0);
  const pinned = JSON.parse(await readFile(config, 'utf8')).agents[0].configPath;
  assert.deepEqual(JSON.parse(await readFile(path.join(pinned, 'settings.json'), 'utf8')),
    { env: { CLAUDE_CODE_OAUTH_TOKEN: 'fixture-pasted-b' } });
  await assert.rejects(readFile(path.join(pinned, '.credentials.json')), { code: 'ENOENT' });
});

test('the actual scoped Claude host preflight composes correctly and will not spend another mounted credential', async t => {
  const temp = await mkdtemp(path.join(tmpdir(), 'propr-claude-preflight-proof-'));
  t.after(() => rm(temp, { force: true, recursive: true }));
  const mounted = JSON.stringify({ claudeAiOauth: { accessToken: 'fixture-access', refreshToken: 'fixture-refresh',
    expiresAt: Date.now() + 3_600_000 } });
  await writeFile(path.join(temp, '.credentials.json'), mounted);
  const check = (expected: string) => spawnSync(process.execPath, [
    '-e', "globalThis.fetch = async () => { throw new Error('prohibited unexpected provider call'); };\n"
      + buildClaudeRefreshScript(temp, temp, undefined, true),
  ], { input: JSON.stringify({ kind: 'file', digest: hash(expected), file: '.credentials.json' }), encoding: 'utf8' });
  const denied = check('fixture-different-api-visible-login');
  assert.equal(denied.status, 0, denied.stderr);
  assert.equal(JSON.parse(denied.stdout).status, 'identity_unverified');
  const matched = check(mounted);
  assert.equal(matched.status, 0, matched.stderr);
  assert.equal(JSON.parse(matched.stdout).status, 'fresh');
  await writeFile(path.join(temp, 'settings.json'), '{"env":{"CLAUDE_CODE_OAUTH_TOKEN":"fixture-mounted-override"}}');
  assert.equal(JSON.parse(check(mounted).stdout).status, 'identity_unverified');
});
