import { EventEmitter } from 'node:events';
import os from 'node:os';
import type { TestContext } from 'node:test';
import { PassThrough } from 'node:stream';
import { execFileSync, type ChildProcessWithoutNullStreams } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { Response } from 'express';
import type { AgentConfig } from '@propr/core';
import { AgentLoginSessionManager } from '../services/agentLoginSessionManager.js';

export const defaultCodexConfigPath = os.tmpdir();

export function agent(overrides: Partial<AgentConfig> = {}): AgentConfig {
  return {
    id: 'codex-1',
    type: 'codex',
    alias: 'codex',
    enabled: true,
    dockerImage: 'propr/agent:test',
    configPath: defaultCodexConfigPath,
    supportedModels: ['gpt-test'],
    ...overrides,
  };
}

export function fakeChild(): ChildProcessWithoutNullStreams {
  const child = new EventEmitter() as ChildProcessWithoutNullStreams;
  Object.assign(child, {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    kill: () => true,
  });
  return child;
}

export function responseRecorder() {
  const record: { status: number; body?: unknown } = { status: 200 };
  const response = {
    status(code: number) {
      record.status = code;
      return response;
    },
    json(body: unknown) {
      record.body = body;
      return response;
    },
  } as unknown as Response;
  return { response, record };
}

export const managers: AgentLoginSessionManager[] = [];

export function managerWith(child: ChildProcessWithoutNullStreams, dockerCalls: string[][] = [], notifyUsageChange: () => Promise<void> = async () => {}) {
  const manager = new AgentLoginSessionManager({
    id: () => 'session-1',
    runDocker: async args => {
      dockerCalls.push(args);
      return { stdout: '', stderr: '' };
    },
    spawnDocker: args => {
      dockerCalls.push(args);
      return child;
    },
    notifyUsageChange,
    sessionTimeoutMs: 60_000,
    sessionRetentionMs: 60_000,
  });
  managers.push(manager);
  return manager;
}

export function runGrokLoginFixture(dir: string, args: readonly string[], managed: boolean) {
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
  stub('chown', 'printf "%s\\n" "$*" >> "$CHOWN_LOG"');
  // gosu must replace the root shell so no privileged work can follow the login.
  stub('gosu', 'test "$$" = "$ENTRYPOINT_PID" || exit 98\nprintf "%s\\n" "$@"');
  const runtimeDir = path.join(dir, managed ? 'managed runtime' : 'personal runtime');
  const chownLog = path.join(dir, managed ? 'managed.log' : 'personal.log');
  const output = execFileSync('/bin/sh', ['-c', 'export ENTRYPOINT_PID=$$\n' + entrypoint, 'entrypoint', ...args], {
    encoding: 'utf8',
    env: {
      TEST_STORE: dir,
      CHOWN_LOG: chownLog,
      GROK_AGENT_HOST_RUNTIME_DIR: runtimeDir,
      PROPR_MANAGED_CREDENTIALS: managed ? '1' : '0',
    },
  });
  return {
    runtimeDir,
    gosuArgs: output.trim().split('\n'),
    chowns: fs.readFileSync(chownLog, 'utf8').trim().split('\n'),
  };
}

// Run the actual PTY wrapper with a fake CLI. A version probe must not read
// the choice intended for the interactive login.
export function runOpenCodeLoginFixture(t: TestContext, command: readonly string[], environment: Record<string, string> = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'opencode-login-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'opencode'), `#!/bin/sh
if [ "$1" = "--version" ]; then
  read -r unexpected && exit 42
  echo "$VERSION"
  exit 0
fi
read -r input
printf '%s:%s' "$*" "$input"
exit "\${LOGIN_EXIT:-0}"
`, { mode: 0o755 });
  // Records the compaction instead of running the image's helper.
  fs.writeFileSync(path.join(dir, 'python3'), '#!/bin/sh\nprintf \' | python3 %s\' "$*"\n', { mode: 0o755 });
  return (version: string, extra: Record<string, string> = {}) => execFileSync(command[0], command.slice(1), {
    input: 'choice\n', encoding: 'utf8', env: { PATH: `${dir}:/usr/bin:/bin`, VERSION: version, HOME: '/home/node', ...environment, ...extra },
  });
}
