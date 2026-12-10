import assert from 'node:assert/strict';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { after, afterEach, describe, test } from 'node:test';
import type { FlatRequest } from '../requestTypes.js';
import { closeConnection, shutdownQueue } from '@propr/core';
import {
  AGENT_LOGIN_DESCRIPTORS,
  getManagedAgentConfigPath,
} from '@propr/shared';
import { createAgentLoginRoutes } from '../routes/agentLoginRoutes.js';
import {
  AgentLoginInputError,
  AgentLoginConflictError,
  AgentLoginSessionManager,
} from '../services/agentLoginSessionManager.js';
import {
  buildAgentLoginCreateArgs,
  resolveAgentLoginConfigPath,
} from '../services/agentLoginDocker.js';
import {
  agent,
  defaultCodexConfigPath,
  fakeChild,
  managers,
  managerWith,
  responseRecorder,
} from './agentLoginTestHelpers.js';

afterEach(async () => {
  await Promise.all(managers.splice(0).map(manager => manager.close()));
});

after(async () => {
  await closeConnection();
  await shutdownQueue();
});

describe('agent login session manager', () => {
  test('builds an allowlisted Docker login container without forwarding host secrets', () => {
    const args = buildAgentLoginCreateArgs(
      agent(),
      AGENT_LOGIN_DESCRIPTORS.codex,
      defaultCodexConfigPath,
      'propr-agent-login-test',
    );

    assert.deepEqual(args.slice(-3), ['codex', 'login', '--device-auth']);
    assert.ok(args.includes(`${defaultCodexConfigPath}:/home/node/.codex:rw`));
    assert.ok(args.includes('PROPR_AGENT_TYPE=codex'));
    assert.equal(args.some(value => value.includes('GH_TOKEN')), false);
    assert.equal(args.some(value => value.includes('ANTHROPIC_API_KEY')), false);
  });

  test('launches Grok device login with the selected account mounted writable', () => {
    const config = agent({ type: 'grok', configPath: '/tmp/grok-account' });
    const args = buildAgentLoginCreateArgs(config, AGENT_LOGIN_DESCRIPTORS.grok, resolveAgentLoginConfigPath(config), 'grok-login');
    assert.deepEqual(args.slice(-3), ['grok', 'login', '--device-auth']);
    assert.ok(args.includes('/tmp/grok-account:/home/node/.grok:rw'));
    assert.ok(args.includes('PROPR_AGENT_TYPE=grok'));
  });

  test('Grok personal login uses the mounted directory owner without changing private files', t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-login-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    fs.writeFileSync(path.join(dir, 'auth.json'), '{}', { mode: 0o600 });
    fs.writeFileSync(path.join(dir, 'config.toml'), '', { mode: 0o600 });
    // Exercise the root entrypoint branch without requiring host root or Docker.
    const entrypoint = fs.readFileSync(new URL('../../../scripts/grok-entrypoint.sh', import.meta.url), 'utf8')
      .replace('/usr/bin/id -u', 'echo 0')
      .replace('store=/home/node/.grok', 'store="$TEST_STORE"')
      .replace('export PATH=', 'export PATH="$TEST_STORE":');
    const stub = (name: string, command: string) =>
      fs.writeFileSync(path.join(dir, name), '#!/bin/sh\n' + command, { mode: 0o755 });
    stub('stat', 'test "$1" = -c && test "$2" = "%u:%g" && test "$3" = "$TEST_STORE" && echo 2301:2302');
    stub('chown', 'exit 99');
    // gosu must replace the root shell so no privileged work can follow the login.
    stub('gosu', 'test "$$" = "$ENTRYPOINT_PID" || exit 98\nprintf "%s\\n" "$@"');
    const args = AGENT_LOGIN_DESCRIPTORS.grok.command;
    const output = execFileSync('/bin/sh', ['-c', 'export ENTRYPOINT_PID=$$\n' + entrypoint, 'entrypoint', ...args], { encoding: 'utf8', env: { TEST_STORE: dir } });
    assert.deepEqual(output.trim().split('\n'), ['2301:2302', 'env', 'HOME=/home/node', ...args]);
    const chownLog = path.join(dir, 'chown.log');
    stub('chown', 'printf "%s\\n" "$*" >> "$CHOWN_LOG"');
    const managedOutput = execFileSync('/bin/sh', ['-c', 'export ENTRYPOINT_PID=$$\n' + entrypoint, 'entrypoint', ...args], { encoding: 'utf8', env: { TEST_STORE: dir, PROPR_MANAGED_CREDENTIALS: '1', CHOWN_LOG: chownLog } });
    assert.deepEqual(managedOutput.trim().split('\n'), ['node', 'env', 'HOME=/home/node', ...args]);
    assert.deepEqual(fs.readFileSync(chownLog, 'utf8').trim().split('\n'), [`-h node:node ${dir}`, `-h node:node ${path.join(dir, 'auth.json')}`, `-h node:node ${path.join(dir, 'config.toml')}`]);
  });

  test('maps a ProPR-managed account to the managed host root and marks its container ownership as safe to normalize', () => {
    const previousRoot = process.env.PROPR_MANAGED_CREDENTIALS_DIR;
    try {
      process.env.PROPR_MANAGED_CREDENTIALS_DIR = '/var/lib/propr/agent-credentials';
      const managedAgent = agent({
        configPath: getManagedAgentConfigPath('codex-1', 'codex'),
      });
      const credentialPath = resolveAgentLoginConfigPath(managedAgent);
      assert.equal(
        credentialPath,
        '/var/lib/propr/agent-credentials/codex-1/.codex',
      );

      const args = buildAgentLoginCreateArgs(
        managedAgent,
        AGENT_LOGIN_DESCRIPTORS.codex,
        credentialPath,
        'propr-agent-login-test',
        'test-stack',
      );
      assert.ok(args.includes('PROPR_MANAGED_CREDENTIALS=1'));
      assert.ok(args.includes('propr.agent-login.scope=test-stack'));
    } finally {
      if (previousRoot === undefined) delete process.env.PROPR_MANAGED_CREDENTIALS_DIR;
      else process.env.PROPR_MANAGED_CREDENTIALS_DIR = previousRoot;
    }
  });

  test('creates a ProPR-managed credential directory before starting Docker', async () => {
    const previousRoot = process.env.PROPR_MANAGED_CREDENTIALS_DIR;
    const managedRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'propr-agent-login-'));
    try {
      process.env.PROPR_MANAGED_CREDENTIALS_DIR = managedRoot;
      const manager = managerWith(fakeChild());
      const managedAgent = agent({
        configPath: getManagedAgentConfigPath('codex-1', 'codex'),
      });

      const started = await manager.start(managedAgent, 'owner');
      assert.equal(started.status, 'running');
      assert.equal(
        fs.statSync(path.join(managedRoot, 'codex-1', '.codex')).isDirectory(),
        true,
      );
    } finally {
      if (previousRoot === undefined) delete process.env.PROPR_MANAGED_CREDENTIALS_DIR;
      else process.env.PROPR_MANAGED_CREDENTIALS_DIR = previousRoot;
      fs.rmSync(managedRoot, { recursive: true, force: true });
    }
  });

  test('fails clearly instead of resolving a default home path inside a containerized API', () => {
    const previousContainerized = process.env.PROPR_CONTAINERIZED;
    const previousCodexPath = process.env.CODEX_CONFIG_PATH;
    const previousHostCodexPath = process.env.HOST_CODEX_DIR;
    try {
      process.env.PROPR_CONTAINERIZED = '1';
      delete process.env.CODEX_CONFIG_PATH;
      delete process.env.HOST_CODEX_DIR;
      assert.throws(
        () => resolveAgentLoginConfigPath(agent({ configPath: '~/.codex' })),
        /has no host mapping/,
      );
    } finally {
      if (previousContainerized === undefined) delete process.env.PROPR_CONTAINERIZED;
      else process.env.PROPR_CONTAINERIZED = previousContainerized;
      if (previousCodexPath === undefined) delete process.env.CODEX_CONFIG_PATH;
      else process.env.CODEX_CONFIG_PATH = previousCodexPath;
      if (previousHostCodexPath === undefined) delete process.env.HOST_CODEX_DIR;
      else process.env.HOST_CODEX_DIR = previousHostCodexPath;
    }
  });

  test('uses the same Codex host mapping for login when backend HOME differs', () => {
    const previousHome = process.env.HOME;
    const previousContainerized = process.env.PROPR_CONTAINERIZED;
    const previousCodexPath = process.env.CODEX_CONFIG_PATH;
    const previousHostCodexPath = process.env.HOST_CODEX_DIR;
    try {
      process.env.HOME = '/root';
      process.env.PROPR_CONTAINERIZED = '1';
      process.env.CODEX_CONFIG_PATH = defaultCodexConfigPath;
      process.env.HOST_CODEX_DIR = '/home/wrong-account/.codex';

      assert.equal(
        resolveAgentLoginConfigPath(agent({ configPath: '~/.codex' })),
        defaultCodexConfigPath,
      );
      assert.equal(resolveAgentLoginConfigPath(agent({ configPath: os.tmpdir() })), os.tmpdir());
    } finally {
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
      if (previousContainerized === undefined) delete process.env.PROPR_CONTAINERIZED;
      else process.env.PROPR_CONTAINERIZED = previousContainerized;
      if (previousCodexPath === undefined) delete process.env.CODEX_CONFIG_PATH;
      else process.env.CODEX_CONFIG_PATH = previousCodexPath;
      if (previousHostCodexPath === undefined) delete process.env.HOST_CODEX_DIR;
      else process.env.HOST_CODEX_DIR = previousHostCodexPath;
    }
  });

  test('rejects unavailable non-managed Codex directories before Docker can create them', () => {
    const previousCodexPath = process.env.CODEX_CONFIG_PATH;
    const missingPath = path.join(os.tmpdir(), `propr-agent-login-missing-${process.pid}`);
    try {
      process.env.CODEX_CONFIG_PATH = missingPath;
      const isUnavailableInputError = (error: unknown) => error instanceof AgentLoginInputError
        && /credential directory is unavailable/.test(error.message);
      assert.throws(
        () => resolveAgentLoginConfigPath(agent({ configPath: '~/.codex' })),
        isUnavailableInputError,
      );
    } finally {
      if (previousCodexPath === undefined) delete process.env.CODEX_CONFIG_PATH;
      else process.env.CODEX_CONFIG_PATH = previousCodexPath;
    }
  });

  test('rejects unsafe credential roots and option-like image names', () => {
    assert.throws(
      () => resolveAgentLoginConfigPath(agent({ configPath: '/' })),
      AgentLoginInputError,
    );
    assert.throws(
      () => buildAgentLoginCreateArgs(
        agent({ dockerImage: '--privileged' }),
        AGENT_LOGIN_DESCRIPTORS.codex,
        '/tmp/propr-test-codex',
        'propr-agent-login-test',
      ),
      AgentLoginInputError,
    );
  });

  test('streams sanitized output, accepts input, and records successful completion', async () => {
    const child = fakeChild();
    let stdin = '';
    child.stdin.on('data', chunk => {
      stdin += chunk.toString();
    });
    const dockerCalls: string[][] = [];
    const manager = managerWith(child, dockerCalls);

    const started = await manager.start(agent(), 'owner');
    assert.equal(started.status, 'running');
    assert.deepEqual(dockerCalls[0], ['image', 'inspect', 'propr/agent:test']);
    assert.equal(dockerCalls[1][0], 'create');
    assert.deepEqual(dockerCalls[2], ['start', '-a', '-i', 'propr-agent-login-session-1']);

    (child.stdout as PassThrough).write('\u001b[');
    (child.stdout as PassThrough).write('32mOpen https://example.test/device\u001b[0m\r');
    (child.stdout as PassThrough).write('\n\u001b]0;private title');
    (child.stdout as PassThrough).write(' payload\u0007Ready\n');
    const running = manager.write(started.id, 'owner', 'ABCD-1234\n');
    assert.match(running.output, /Open https:\/\/example\.test\/device/);
    assert.match(running.output, /Ready/);
    assert.equal(running.output.includes('32m'), false);
    assert.equal(running.output.includes('private title'), false);
    assert.equal(running.output.includes('payload'), false);
    assert.equal(running.output.includes('\u001b'), false);
    assert.equal(stdin, 'ABCD-1234\n');

    child.emit('close', 0);
    assert.equal(manager.get(started.id, 'owner').status, 'succeeded');
  });

  test('sizes the OpenCode container PTY and forwards raw-mode Enter', async () => {
    const child = fakeChild();
    const dockerCalls: string[][] = [];
    const manager = managerWith(child, dockerCalls);
    const started = await manager.start(agent({ type: 'opencode', configPath: '/tmp/propr-test-opencode' }), 'owner');
    assert.deepEqual(dockerCalls[1].slice(-7), [
      '/bin/sh', '-c', 'stty cols 1000 rows 40 2>/dev/null; exec "$@"', 'sh', 'opencode', 'auth', 'login',
    ]);
    const input: string[] = [];
    child.stdin.on('data', chunk => input.push(chunk.toString()));
    for (const byte of Buffer.from('┌  Connect an integration\r\n│  ● OpenCode\r\n└')) {
      child.stdout.write(Buffer.from([byte]));
    }
    assert.equal(manager.write(started.id, 'owner', '\u001b[B').output, '┌  Connect an integration\n│  ● OpenCode\n└');
    manager.write(started.id, 'owner', '\n');
    assert.deepEqual(input, ['\u001b[B', '\r']);
  });

  test('prevents concurrent logins that write the same credential directory', async () => {
    const manager = managerWith(fakeChild());
    await manager.start(agent(), 'owner');

    await assert.rejects(
      manager.start(agent({ id: 'codex-2', alias: 'codex-2' }), 'owner'),
      AgentLoginConflictError,
    );
  });

  test('pulls a missing agent image before creating the login container', async () => {
    const child = fakeChild();
    const dockerCalls: string[][] = [];
    const manager = new AgentLoginSessionManager({
      id: () => 'session-pull',
      runDocker: async args => {
        dockerCalls.push(args);
        if (args[0] === 'image') throw new Error('No such image');
        return { stdout: '', stderr: '' };
      },
      spawnDocker: args => {
        dockerCalls.push(args);
        return child;
      },
      sessionTimeoutMs: 60_000,
      sessionRetentionMs: 60_000,
    });
    managers.push(manager);

    const started = await manager.start(agent(), 'owner');
    assert.equal(started.status, 'running');
    assert.deepEqual(dockerCalls[0], ['image', 'inspect', 'propr/agent:test']);
    assert.deepEqual(dockerCalls[1], ['pull', 'propr/agent:test']);
    assert.equal(dockerCalls[2][0], 'create');
    assert.match(started.output, /pulling it now/);
  });

  test('renews the session deadline when the user sends input', async () => {
    let now = 1_000;
    const child = fakeChild();
    const manager = new AgentLoginSessionManager({
      id: () => 'session-renew',
      now: () => now,
      runDocker: async () => ({ stdout: '', stderr: '' }),
      spawnDocker: () => child,
      sessionTimeoutMs: 10_000,
      sessionRetentionMs: 60_000,
    });
    managers.push(manager);

    const started = await manager.start(agent(), 'owner');
    assert.equal(started.expiresAt, new Date(11_000).toISOString());
    now = 9_000;
    const renewed = manager.write(started.id, 'owner', '\n');
    assert.equal(renewed.updatedAt, new Date(9_000).toISOString());
    assert.equal(renewed.expiresAt, new Date(19_000).toISOString());
  });

  test('sweeps only orphaned login containers from the current stack scope', async () => {
    const dockerCalls: string[][] = [];
    const manager = new AgentLoginSessionManager({
      scope: 'stack-a',
      runDocker: async args => {
        dockerCalls.push(args);
        return {
          stdout: args[0] === 'ps' ? 'abcdef123456\n123456abcdef\n' : '',
          stderr: '',
        };
      },
    });
    managers.push(manager);

    assert.equal(await manager.cleanupOrphanedContainers(), 2);
    assert.deepEqual(dockerCalls[0], [
      'ps',
      '-aq',
      '--filter', 'label=propr.agent-login=true',
      '--filter', 'label=propr.agent-login.scope=stack-a',
    ]);
    assert.deepEqual(dockerCalls[1], ['rm', '-f', 'abcdef123456', '123456abcdef']);
  });
});

describe('agent login routes', () => {
  test('starts and returns only the requesting user login session', async () => {
    const child = fakeChild();
    const manager = managerWith(child);
    const routes = createAgentLoginRoutes({
      sessionManager: manager,
      resolveAgent: async id => id === 'codex-1' ? agent() : undefined,
    });
    const startedResponse = responseRecorder();

    await routes.startLogin({
      params: { agentId: 'codex-1' },
      user: { username: 'owner' },
    } as unknown as FlatRequest, startedResponse.response);

    assert.equal(startedResponse.record.status, 202);
    const session = startedResponse.record.body as { id: string; status: string };
    assert.equal(session.status, 'running');

    const otherResponse = responseRecorder();
    await routes.getLogin({
      params: { agentId: 'codex-1', sessionId: session.id },
      user: { username: 'other-user' },
    } as unknown as FlatRequest, otherResponse.response);

    assert.equal(otherResponse.record.status, 404);
    assert.deepEqual(otherResponse.record.body, { error: 'Agent login session not found' });
  });

  test('accepts the same agent alias on start and follow-up calls, including while disabled', async () => {
    const manager = managerWith(fakeChild());
    const disabledAgent = agent({ enabled: false, alias: 'codex-work' });
    const routes = createAgentLoginRoutes({
      sessionManager: manager,
      resolveAgent: async id => (
        id === disabledAgent.id || id === disabledAgent.alias ? disabledAgent : undefined
      ),
    });
    const startedResponse = responseRecorder();

    await routes.startLogin({
      params: { agentId: disabledAgent.alias },
      user: { username: 'owner' },
    } as unknown as FlatRequest, startedResponse.response);
    const session = startedResponse.record.body as { id: string; status: string };
    assert.equal(session.status, 'running');

    const getResponse = responseRecorder();
    await routes.getLogin({
      params: { agentId: disabledAgent.alias, sessionId: session.id },
      user: { username: 'owner' },
    } as unknown as FlatRequest, getResponse.response);
    assert.equal(getResponse.record.status, 200);
    assert.equal((getResponse.record.body as { agentId: string }).agentId, disabledAgent.id);
  });

  test('rejects interactive login for an unsupported agent type', async () => {
    const manager = managerWith(fakeChild());
    const routes = createAgentLoginRoutes({
      sessionManager: manager,
      resolveAgent: async () => agent({
        id: 'vibe-1',
        type: 'vibe',
        alias: 'vibe',
        configPath: '/tmp/propr-test-vibe',
      }),
    });
    const { response, record } = responseRecorder();

    await routes.startLogin({
      params: { agentId: 'vibe-1' },
      user: { username: 'owner' },
    } as unknown as FlatRequest, response);

    assert.equal(record.status, 400);
    assert.deepEqual(record.body, { error: 'vibe does not support interactive login' });
  });
});
