/**
 * A stored Claude login with a refresh token looks usable from its file alone.
 * Once a run or the usage probe has seen that very login rejected, it reports
 * `expired` until the stored login changes or a later run succeeds.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, afterEach, beforeEach, test } from 'node:test';
import {
  claudeCredentialsDir,
  claudeLoginFingerprint,
  closeConnection,
  memoryAgentAuthFailureStore,
  recordClaudeLoginRejected,
  noteClaudeRunAuthOutcome,
  shutdownQueue,
  setAgentAuthFailureStore,
  withClaudeRunLogin,
  type AgentAuthFailure,
  type AgentAuthFailureStore,
  type AgentConfig,
} from '@propr/core';
import { getManagedAgentConfigPath } from '@propr/shared';
import { readStoredAgentAuth, remoteCredentialProblem } from '../services/agentCredentialStore.js';
import { claudeProbeLoginExpired } from '../services/agentTankUsageResponse.js';

const OAUTH_EXPIRED = 'Failed to authenticate: OAuth session expired and could not be refreshed';

after(async () => { await shutdownQueue(); await closeConnection(); });

let root: string;
/** Failures in force by agent and login fingerprint, as the store reported them. */
let failures: Map<string, AgentAuthFailure>;
/** When set, the next write signals `held`, then waits on `until` before it is applied. */
let holdNextSet: { held: () => void; until: Promise<void> } | undefined;
const previousRoot = process.env.PROPR_MANAGED_CREDENTIALS_DIR;

const failureKey = (id: string, fingerprint: string) => `${id}\0${fingerprint}`;

/** Core's in-process store, with a hold on writes and a view of the failures in force. */
function memoryStore(): AgentAuthFailureStore {
  const store = memoryAgentAuthFailureStore();
  const hold = async () => {
    const next = holdNextSet;
    holdNextSet = undefined;
    if (next) { next.held(); await next.until; }
  };
  return {
    get: (id, fingerprint) => store.get(id, fingerprint),
    set: async (id, failure, ttlMs) => {
      await hold();
      const inForce = await store.set(id, failure, ttlMs);
      if (inForce) failures.set(failureKey(id, failure.fingerprint), failure);
      return inForce;
    },
    clear: async id => {
      await store.clear(id);
      for (const key of failures.keys()) if (key.startsWith(`${id}\0`)) failures.delete(key);
    },
    clearLogin: async (id, fingerprint, succeededAt, ttlMs) => {
      await hold();
      const lifted = await store.clearLogin(id, fingerprint, succeededAt, ttlMs);
      if (!await store.get(id, fingerprint)) failures.delete(failureKey(id, fingerprint));
      return lifted;
    },
  };
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'propr-auth-failure-'));
  process.env.PROPR_MANAGED_CREDENTIALS_DIR = root;
  failures = new Map();
  holdNextSet = undefined;
  setAgentAuthFailureStore(memoryStore());
});

afterEach(() => {
  setAgentAuthFailureStore(undefined);
  fs.rmSync(root, { recursive: true, force: true });
  if (previousRoot === undefined) delete process.env.PROPR_MANAGED_CREDENTIALS_DIR;
  else process.env.PROPR_MANAGED_CREDENTIALS_DIR = previousRoot;
});

function claudeAgent(id = 'claude-1'): AgentConfig {
  return {
    id, type: 'claude', alias: 'claude', enabled: true, dockerImage: 'propr/agent:test',
    configPath: getManagedAgentConfigPath(id, 'claude'), supportedModels: ['model'],
  };
}

function storeLogin(agent: AgentConfig, refreshToken: string): void {
  const dir = path.join(root, agent.id, '.claude');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, '.credentials.json'), JSON.stringify({
    claudeAiOauth: { accessToken: 'sk-ant-oat01-access', refreshToken, expiresAt: Date.now() - 60_000 },
  }));
}

/** A run of `agent` that ends with `outcome`, after `during` ran while it was in flight. */
async function run(
  agent: AgentConfig, outcome: { success: boolean; error?: string }, during?: () => void | Promise<void>,
): Promise<void> {
  const { result, login } = await withClaudeRunLogin(agent, async () => { await during?.(); return outcome; });
  await noteClaudeRunAuthOutcome(agent, result, login);
}

test('a refresh failure recorded for the stored login reports it expired until the login changes', async () => {
  const agent = claudeAgent();
  storeLogin(agent, 'sk-ant-ort01-rotated-away');
  assert.equal((await readStoredAgentAuth(agent)).status, 'ready');

  await run(agent, { success: false, error: OAUTH_EXPIRED });
  const auth = await readStoredAgentAuth(agent);
  assert.equal(auth.status, 'expired');
  assert.match(await remoteCredentialProblem(agent) ?? '', /stored Claude login has expired/);
  assert.ok(!JSON.stringify([...failures.values()]).includes('rotated-away'), 'only a fingerprint is recorded');

  // A re-login (or a write-back of a rotated token) stores another refresh token.
  storeLogin(agent, 'sk-ant-ort01-new-login');
  assert.equal((await readStoredAgentAuth(agent)).status, 'ready');
});

test('a later successful run clears the recorded failure', async () => {
  const agent = claudeAgent();
  storeLogin(agent, 'sk-ant-ort01-flaky');
  await run(agent, { success: false, error: OAUTH_EXPIRED });
  assert.equal((await readStoredAgentAuth(agent)).status, 'expired');

  await run(agent, { success: true });
  assert.equal((await readStoredAgentAuth(agent)).status, 'ready');
});

test('a run that succeeded with an earlier login keeps the rejection of the login stored since', async () => {
  const agent = claudeAgent();
  storeLogin(agent, 'sk-ant-ort01-login-a');
  // Run A uses login A. While it is in flight a re-login stores login B, and
  // another run sees B rejected. Then run A finishes successfully.
  await run(agent, { success: true }, async () => {
    storeLogin(agent, 'sk-ant-ort01-login-b');
    const loginB = claudeLoginFingerprint(fs.readFileSync(path.join(root, agent.id, '.claude', '.credentials.json')));
    await recordClaudeLoginRejected(agent.id, claudeCredentialsDir(agent), { source: 'run', login: loginB });
  });
  assert.equal(failures.size, 1);
  assert.equal((await readStoredAgentAuth(agent)).status, 'expired', 'success with login A says nothing of login B');

  // A run that succeeds with login B itself clears it.
  await run(agent, { success: true });
  assert.equal(failures.size, 0);
  assert.equal((await readStoredAgentAuth(agent)).status, 'ready');
});

test('a delayed rejection of an earlier login keeps the rejection of the login stored since', async () => {
  const agent = claudeAgent();
  storeLogin(agent, 'sk-ant-ort01-login-a');
  let release!: () => void;
  let held!: () => void;
  const writeHeld = new Promise<void>(resolve => { held = resolve; });
  holdNextSet = { held, until: new Promise(resolve => { release = resolve; }) };
  // Run A fails with login A, which is still stored, so its failure is
  // recorded; that write is slow to land.
  const runA = run(agent, { success: false, error: OAUTH_EXPIRED });
  await writeHeld;
  // Meanwhile a re-login stores login B, and a run sees B rejected too.
  storeLogin(agent, 'sk-ant-ort01-login-b');
  await run(agent, { success: false, error: OAUTH_EXPIRED });
  assert.equal((await readStoredAgentAuth(agent)).status, 'expired');

  release();
  await runA;
  assert.equal(failures.size, 2);
  assert.equal((await readStoredAgentAuth(agent)).status, 'expired', 'login A\'s late write leaves login B rejected');
});

test('a delayed failure of a login does not undo a later successful run with it', async () => {
  const agent = claudeAgent();
  storeLogin(agent, 'sk-ant-ort01-login-l');
  let release!: () => void;
  let held!: () => void;
  const writeHeld = new Promise<void>(resolve => { held = resolve; });
  holdNextSet = { held, until: new Promise(resolve => { release = resolve; }) };
  // Run A fails with login L; its failure passes the file check, then its write is slow to land.
  const runA = run(agent, { success: false, error: OAUTH_EXPIRED });
  await writeHeld;
  // A later run succeeds with the same login L.
  await run(agent, { success: true });
  assert.equal((await readStoredAgentAuth(agent)).status, 'ready');

  release();
  await runA;
  assert.equal(failures.size, 0);
  assert.equal((await readStoredAgentAuth(agent)).status, 'ready', 'run A\'s late write leaves login L ready');
});

test('the usage probe reports Claude expired by the account it inspects, not by another one', async () => {
  const selected = claudeAgent('claude-1');
  const other = claudeAgent('claude-2');
  storeLogin(selected, 'sk-ant-ort01-rejected');
  storeLogin(other, 'sk-ant-ort01-usable');
  await run(selected, { success: false, error: OAUTH_EXPIRED });
  assert.equal((await readStoredAgentAuth(selected)).status, 'expired');
  assert.equal((await readStoredAgentAuth(other)).status, 'ready');

  // The first enabled Claude agent is the one a bundled probe inspects.
  assert.equal(await claudeProbeLoginExpired([selected, other]), true);
  assert.equal(await claudeProbeLoginExpired([other, selected]), false);
  assert.equal(await claudeProbeLoginExpired([{ ...other, enabled: false }, selected]), true);
});

test('other run failures record nothing', async () => {
  const agent = claudeAgent();
  storeLogin(agent, 'sk-ant-ort01-still-good');
  for (const error of [
    'Claude AI usage limit reached|1765000000',
    'API Error: 429 rate_limit_error: Number of request tokens has exceeded your per-minute rate limit',
    'API Error: Connection error. getaddrinfo ENOTFOUND api.anthropic.com',
    'Failed to authenticate. API Error: 403 Attention Required! | Cloudflare',
    'The run timed out',
  ]) {
    await run(agent, { success: false, error });
  }
  assert.equal(failures.size, 0);
  assert.equal((await readStoredAgentAuth(agent)).status, 'ready');
});

test('a failure recorded for another agent or another login does not apply', async () => {
  const first = claudeAgent('claude-1');
  const second = claudeAgent('claude-2');
  storeLogin(first, 'sk-ant-ort01-first');
  storeLogin(second, 'sk-ant-ort01-second');
  await run(first, { success: false, error: OAUTH_EXPIRED });
  assert.equal((await readStoredAgentAuth(first)).status, 'expired');
  assert.equal((await readStoredAgentAuth(second)).status, 'ready');
});

test('a failure of a login the store has since replaced records nothing', async () => {
  const agent = claudeAgent();
  storeLogin(agent, 'sk-ant-ort01-login-a');
  // The run starts with login A; a re-login (or another run's write-back, or
  // crash recovery) stores login B before the run's failure is noted.
  await run(agent, { success: false, error: OAUTH_EXPIRED }, () => storeLogin(agent, 'sk-ant-ort01-login-b'));
  assert.equal(failures.size, 0);
  assert.equal((await readStoredAgentAuth(agent)).status, 'ready');
});

test('a failure whose login is unknown records nothing', async () => {
  const agent = claudeAgent();
  storeLogin(agent, 'sk-ant-ort01-unknown');
  await noteClaudeRunAuthOutcome(agent, { success: false, error: OAUTH_EXPIRED }, undefined);
  assert.equal(failures.size, 0);
  assert.equal((await readStoredAgentAuth(agent)).status, 'ready');
});
