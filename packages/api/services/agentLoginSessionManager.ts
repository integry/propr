import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { isManagedAgentConfigPath, type AgentLoginDescriptor, type AgentLoginOptions, type AgentType } from '@propr/shared';
import { redactSecrets, type AgentConfig, type RemoteLoginProcess } from '@propr/core';
import { announceUsageChange, clearPastedAuthenticationAfterLogin, notifyUsageCredentialsChanged } from './agentCredentialStore.js';
import {
  AgentLoginInputError,
  buildAgentLoginCreateArgs,
  ensureAgentLoginImage,
  removeOrphanedAgentLoginContainers,
  resolveAgentLoginConfigPath,
  resolveAgentLoginDescriptor,
  resolveAgentLoginImage,
  resolveOpenCodeDataPath,
} from './agentLoginDocker.js';
import { defaultRunDocker, defaultSpawnDocker, type DockerCommandResult } from './agentLoginDockerProcess.js';

import {
  collectRemoteLoginForAgent,
  createDefaultRemoteLoginResolver,
  localDockerAvailable,
  runRemoteLoginSession,
  type RemoteLoginBackend,
  type RemoteLoginResolver,
} from './agentLoginRemote.js';
import { AgentLoginTerminal, limitTerminalOutput, sanitizeTerminalChunk, type TerminalSanitizerState } from './agentLoginTerminal.js';

import { PendingLoginCleanup, dockerRemoval } from './agentLoginControl.js';
import { AgentLoginConflictError, AgentLoginSessionNotFoundError, type AgentLoginStartControl } from './agentLoginErrors.js';
export { AgentLoginConflictError, AgentLoginSessionNotFoundError, type AgentLoginStartControl } from './agentLoginErrors.js';

export { AgentLoginInputError } from './agentLoginDocker.js';

const DEFAULT_SESSION_TIMEOUT_MS = 10 * 60 * 1000;
const DEFAULT_SESSION_RETENTION_MS = 5 * 60 * 1000;
const MAX_OUTPUT_LENGTH = 128 * 1024;
const MAX_INPUT_LENGTH = 4096;

export type AgentLoginSessionStatus = 'starting' | 'running' | 'succeeded'
  | 'failed' | 'cancelled' | 'timed_out';

const TERMINAL_STATUSES = new Set<AgentLoginSessionStatus>([
  'succeeded',
  'failed',
  'cancelled',
  'timed_out',
]);

export interface AgentLoginSessionSnapshot {
  id: string;
  agentId: string;
  agentType: AgentType;
  /** Provider a provider-scoped login (Pi) signs in to. */
  provider?: string;
  /** Whether the login saves an API key instead of an account sign-in. */
  apiKey?: boolean;
  status: AgentLoginSessionStatus;
  output: string;
  createdAt: string;
  updatedAt: string;
  expiresAt: string;
  exitCode?: number;
  error?: string;
}

function loginReservations(agent: AgentConfig, descriptor: AgentLoginDescriptor): string[] {
  const credentialPath = resolveAgentLoginConfigPath(agent);
  if (descriptor.additionalCredentialStore !== 'opencode-data') return [credentialPath];
  return [credentialPath, resolveOpenCodeDataPath(credentialPath, isManagedAgentConfigPath(agent.configPath))];
}

interface AgentLoginSession extends AgentLoginSessionSnapshot, TerminalSanitizerState {
  owner: string;
  credentialPaths: string[];
  takeoverToken: string;
  preparing?: Promise<RemoteLoginBackend | undefined>;
  background?: Promise<void>;
  removing?: Promise<void>;
  retired?: Promise<void>;
  dockerCreated?: boolean;
  containerName: string;
  process?: ChildProcessWithoutNullStreams;
  /** Set when the login runs on Sprites or Fly Machines instead of a local container. */
  remote?: RemoteLoginProcess;
  remoteAbort?: AbortController;
  /** Cancels a local login's settings cleanup while it waits for the store lock. */
  localAbort?: AbortController;
  timeout?: ReturnType<typeof setTimeout>;
  retentionTimeout?: ReturnType<typeof setTimeout>;
  terminal?: AgentLoginTerminal;
}

export type { DockerCommandResult } from './agentLoginDockerProcess.js';

export interface AgentLoginSessionManagerDeps {
  runDocker?: (args: string[]) => Promise<DockerCommandResult>;
  spawnDocker?: (args: string[]) => ChildProcessWithoutNullStreams;
  now?: () => number;
  id?: () => string;
  sessionTimeoutMs?: number;
  sessionRetentionMs?: number;
  scope?: string;
  /** Selects a remote runtime for agents that run on one when no local Docker is usable. */
  resolveRemoteLogin?: RemoteLoginResolver;
  /** Whether a local Docker daemon exists (login containers to sweep). */
  dockerAvailable?: () => boolean;
  notifyUsageChange?: (agent: AgentConfig) => Promise<void>;
  /** Copies the login files from the remote runtime into the agent's store; returns how many were stored. */
  collectRemoteLogin?: (agent: AgentConfig, process: RemoteLoginProcess, signal: AbortSignal) => Promise<number>;
}

function unrefTimer(timer: ReturnType<typeof setTimeout>): void {
  timer.unref?.();
}

function isTerminal(status: AgentLoginSessionStatus): boolean {
  return TERMINAL_STATUSES.has(status);
}

function normalizeScope(value: string): string {
  const normalized = value.replace(/[^a-zA-Z0-9_.-]/g, '-').slice(0, 128);
  return normalized || 'propr';
}

export class AgentLoginSessionManager {
  private readonly sessions = new Map<string, AgentLoginSession>();
  private readonly activeCredentialPaths = new Map<string, AgentLoginSession>();
  private closing = false;
  private readonly pending = new PendingLoginCleanup();
  private readonly runDocker: NonNullable<AgentLoginSessionManagerDeps['runDocker']>;
  private readonly spawnDocker: NonNullable<AgentLoginSessionManagerDeps['spawnDocker']>;
  private readonly now: NonNullable<AgentLoginSessionManagerDeps['now']>;
  private readonly id: NonNullable<AgentLoginSessionManagerDeps['id']>;
  private readonly sessionTimeoutMs: number;
  private readonly sessionRetentionMs: number;
  private readonly scope: string;
  private readonly resolveRemoteLogin: RemoteLoginResolver;
  private readonly notifyUsageChange: (agent: AgentConfig) => Promise<void>;
  private readonly collectRemoteLogin: NonNullable<AgentLoginSessionManagerDeps['collectRemoteLogin']>;
  private readonly closeRemote: () => Promise<void>;
  private readonly dockerAvailable: () => boolean;

  constructor(deps: AgentLoginSessionManagerDeps = {}) {
    this.runDocker = deps.runDocker ?? defaultRunDocker;
    this.spawnDocker = deps.spawnDocker ?? defaultSpawnDocker;
    this.now = deps.now ?? Date.now;
    this.id = deps.id ?? randomUUID;
    this.sessionTimeoutMs = deps.sessionTimeoutMs ?? DEFAULT_SESSION_TIMEOUT_MS;
    this.sessionRetentionMs = deps.sessionRetentionMs ?? DEFAULT_SESSION_RETENTION_MS;
    this.scope = normalizeScope(deps.scope ?? process.env.PROPR_STACK ?? 'propr');
    // An injected Docker runner (tests, embedders) keeps every login local unless a resolver is injected too.
    this.dockerAvailable = deps.dockerAvailable ?? (deps.runDocker ? () => true : () => localDockerAvailable());
    const remote = deps.resolveRemoteLogin || deps.runDocker
      ? { resolve: deps.resolveRemoteLogin ?? (async () => undefined), close: async () => {} }
      : createDefaultRemoteLoginResolver();
    this.resolveRemoteLogin = remote.resolve;
    this.closeRemote = remote.close;
    this.collectRemoteLogin = deps.collectRemoteLogin ?? collectRemoteLoginForAgent;
    this.notifyUsageChange = deps.notifyUsageChange ?? notifyUsageCredentialsChanged;
  }

  /**
   * Remove login containers left behind by an API crash. The stack-scoped
   * label avoids interrupting an active login owned by another ProPR stack on
   * the same Docker daemon.
   */
  async cleanupOrphanedContainers(): Promise<number> {
    // Sprites-only and Fly-only instances have no Docker daemon to sweep.
    if (!this.dockerAvailable()) return 0;
    return removeOrphanedAgentLoginContainers(this.runDocker, this.scope);
  }

  async start(agent: AgentConfig, owner: string, options: AgentLoginOptions = {}, control: AgentLoginStartControl = {}): Promise<AgentLoginSessionSnapshot> {
    const { descriptor, loginOptions } = resolveAgentLoginDescriptor(agent, options);
    const credentialPaths = loginReservations(agent, descriptor);
    const current = () => credentialPaths.map(key => this.activeCredentialPaths.get(key)).find(Boolean);
    if (!current() && this.pending.has(credentialPaths)) await this.pending.recheck(credentialPaths);
    const open = current();
    if (open) {
      if (!control.takeOver || control.takeoverToken !== open.takeoverToken || isTerminal(open.status)) {
        throw new AgentLoginConflictError(open.createdAt, isTerminal(open.status) ? undefined : open.takeoverToken);
      }
      this.appendOutput(open, 'Taken over by a new login.\n');
      this.finish(open, 'cancelled', undefined, 'Taken over by a new login');
      await open.retired;
      // Another start may already have reserved a different overlapping store.
      const other = current();
      if (other) throw new AgentLoginConflictError(other.createdAt, isTerminal(other.status) ? undefined : other.takeoverToken);
    }
    if (this.pending.has(credentialPaths)) throw new AgentLoginConflictError();
    if (this.closing) throw new AgentLoginInputError('Agent login service is stopping');

    const id = this.id();
    const containerName = `propr-agent-login-${id.replace(/[^a-zA-Z0-9_.-]/g, '').slice(0, 48)}`;
    const timestamp = this.now();
    const session: AgentLoginSession = {
      id,
      agentId: agent.id,
      agentType: agent.type,
      ...(loginOptions.provider && { provider: loginOptions.provider }),
      ...(descriptor.providerLogin && { apiKey: loginOptions.apiKey === true }),
      owner,
      credentialPaths,
      takeoverToken: randomUUID(),
      containerName,
      status: 'starting',
      output: '',
      escapeState: 'text',
      createdAt: new Date(timestamp).toISOString(),
      updatedAt: new Date(timestamp).toISOString(),
      expiresAt: new Date(timestamp + this.sessionTimeoutMs).toISOString(),
    };
    this.sessions.set(id, session);
    for (const key of credentialPaths) this.activeCredentialPaths.set(key, session);
    this.scheduleTimeout(session, timestamp);

    session.preparing = this.prepare(session, agent, descriptor);
    const remote = await session.preparing;
    if (remote && !isTerminal(session.status)) this.startRemote(session, agent, descriptor, remote);
    if (isTerminal(session.status)) await session.retired;
    return this.snapshot(session);
  }

  private async prepare(session: AgentLoginSession, agent: AgentConfig, descriptor: AgentLoginDescriptor): Promise<RemoteLoginBackend | undefined> {
    let failure = 'Could not select the agent login runtime';
    try {
      const remote = await this.resolveRemoteLogin(agent);
      if (remote || isTerminal(session.status)) return remote;
      failure = 'Could not start the agent login container';
      const [credentialPath] = session.credentialPaths;
      if (isManagedAgentConfigPath(agent.configPath)) mkdirSync(credentialPath, { recursive: true, mode: 0o755 });
      const image = resolveAgentLoginImage(agent);
      const createArgs = buildAgentLoginCreateArgs(agent, descriptor, credentialPath, session.containerName, this.scope);
      await ensureAgentLoginImage(this.runDocker, image, chunk => this.appendOutput(session, chunk), () => isTerminal(session.status));
      if (isTerminal(session.status)) return;
      // Even if create times out it may have allocated a container. Remove it only after create settles.
      session.dockerCreated = true;
      await this.runDocker(createArgs);
      if (!isTerminal(session.status)) this.attach(session, agent);
    } catch (error) {
      if (!isTerminal(session.status)) {
        this.appendOutput(session, `${(error as Error).message}\n`);
        this.finish(session, 'failed', undefined, (error as Error).message || failure);
      }
    }
    return undefined;
  }

  get(sessionId: string, owner: string): AgentLoginSessionSnapshot {
    return this.snapshot(this.requireSession(sessionId, owner));
  }

  write(sessionId: string, owner: string, input: string): AgentLoginSessionSnapshot {
    const session = this.requireSession(sessionId, owner);
    // A remote login takes input through its runtime; a local one through the container's stdin.
    const remote = session.status === 'running' ? session.remote : undefined;
    if (!remote && (session.status !== 'running' || !session.process?.stdin.writable)) {
      throw new AgentLoginInputError('Agent login session is not accepting input');
    }
    if (!input || input.length > MAX_INPUT_LENGTH) {
      throw new AgentLoginInputError(`Input must contain between 1 and ${MAX_INPUT_LENGTH} characters`);
    }
    // OpenCode's raw-mode prompt expects the PTY Enter key (CR).
    const terminalInput = session.agentType === 'opencode' ? input.replace(/(?<!\r)\n$/u, '\r') : input;
    if (remote) remote.write(terminalInput).catch(error => this.appendOutput(session, `${(error as Error).message}\n`));
    else session.process?.stdin.write(terminalInput);
    const timestamp = this.now();
    this.touch(session, timestamp);
    this.scheduleTimeout(session, timestamp);
    return this.snapshot(session);
  }

  async cancel(sessionId: string, owner: string): Promise<AgentLoginSessionSnapshot> {
    const session = this.requireSession(sessionId, owner);
    if (!isTerminal(session.status)) {
      this.finish(session, 'cancelled', undefined, 'Login cancelled');
    }
    // A cancelled store write may be waiting on an unrelated lock. Do not block dismissal
    // on that lock; retirement keeps the reservation until it has unwound.
    await session.removing;
    return this.snapshot(session);
  }

  async close(): Promise<void> {
    this.closing = true;
    const sessions = [...this.sessions.values()];
    await Promise.all(sessions.map(async session => {
      if (!isTerminal(session.status)) this.finish(session, 'cancelled');
      await session.retired;
      if (session.retentionTimeout) clearTimeout(session.retentionTimeout);
    }));
    this.sessions.clear();
    this.activeCredentialPaths.clear();
    await this.closeRemote();
  }

  private attach(session: AgentLoginSession, agent: AgentConfig): void {
    const child = this.spawnDocker(['start', '-a', '-i', session.containerName]);
    session.process = child;
    session.status = 'running';
    this.touch(session);
    child.stdout.setEncoding('utf8').on('data', chunk => this.appendOutput(session, chunk, 'pty'));
    child.stderr.setEncoding('utf8').on('data', chunk => this.appendOutput(session, chunk));
    child.stdin.on('error', () => {
      // A provider can close stdin as it transitions to browser polling.
    });
    child.on('error', error => {
      if (isTerminal(session.status)) return;
      this.appendOutput(session, `${error.message}\n`);
      this.finish(session, 'failed', undefined, 'Agent login process failed');
    });
    child.on('close', code => {
      if (isTerminal(session.status)) return;
      if (code === 0) {
        session.background = this.completeLocalLogin(session, agent);
        return;
      }
      this.finish(session, 'failed', code ?? undefined, `Agent login exited with code ${code ?? 'unknown'}`);
    });
  }

  /**
   * A local login container wrote its files into the store itself, so a
   * pasted credential that would override them is removed (as a remote
   * login's collection does) before the session reports success. A session
   * cancelled or timed out meanwhile aborts the cleanup before it publishes.
   */
  private async completeLocalLogin(session: AgentLoginSession, agent: AgentConfig): Promise<void> {
    const abort = new AbortController();
    session.localAbort = abort;
    try {
      await clearPastedAuthenticationAfterLogin(agent, abort.signal);
      if (!isTerminal(session.status)) announceUsageChange(agent, this.notifyUsageChange);
      if (!isTerminal(session.status)) this.finish(session, 'succeeded', 0);
    } catch (error) {
      if (!isTerminal(session.status)) {
        const message = redactSecrets((error as Error).message);
        this.appendOutput(session, `${message}\n`);
        this.finish(session, 'failed', 0, `Could not save the login: ${message}`);
      }
    }
  }

  private finish(
    session: AgentLoginSession,
    status: AgentLoginSessionStatus,
    exitCode?: number,
    error?: string,
  ): void {
    if (isTerminal(session.status)) return;
    session.status = status;
    session.exitCode = exitCode;
    session.error = error;
    this.touch(session);
    if (status === 'cancelled' || status === 'timed_out') this.stopProcess(session);
    session.removing = this.removeResources(session);
    session.retired = this.retire(session);
    if (session.timeout) {
      clearTimeout(session.timeout);
      session.timeout = undefined;
    }
  }

  private async retire(session: AgentLoginSession): Promise<void> {
    await Promise.all([session.removing, session.background]);
    if (this.pending.has(session.credentialPaths)) session.error = 'Could not confirm login cleanup. Check the runtime and retry.';
    for (const key of session.credentialPaths) {
      if (this.activeCredentialPaths.get(key) === session) this.activeCredentialPaths.delete(key);
    }
    if (!this.closing) {
      session.retentionTimeout = setTimeout(() => {
        if (this.sessions.get(session.id) === session) this.sessions.delete(session.id);
      }, this.sessionRetentionMs);
      unrefTimer(session.retentionTimeout);
    }
  }

  private appendOutput(session: AgentLoginSession, chunk: string, source: 'status' | 'pty' = 'status'): void {
    if (source === 'pty' && session.agentType === 'opencode') {
      if (!session.terminal) {
        session.terminal = new AgentLoginTerminal(MAX_OUTPUT_LENGTH, session.output);
        session.output = '';
      }
      session.terminal.append(chunk);
    } else {
      session.output = limitTerminalOutput(session.output + sanitizeTerminalChunk(session, chunk), MAX_OUTPUT_LENGTH);
    }
    this.touch(session);
  }

  private touch(session: AgentLoginSession, timestamp = this.now()): void {
    session.updatedAt = new Date(timestamp).toISOString();
  }

  private scheduleTimeout(session: AgentLoginSession, timestamp = this.now()): void {
    if (session.timeout) clearTimeout(session.timeout);
    session.expiresAt = new Date(timestamp + this.sessionTimeoutMs).toISOString();
    session.timeout = setTimeout(() => {
      this.finish(session, 'timed_out', undefined, 'Agent login timed out');
    }, this.sessionTimeoutMs);
    unrefTimer(session.timeout);
  }

  private requireSession(sessionId: string, owner: string): AgentLoginSession {
    const session = this.sessions.get(sessionId);
    if (!session || session.owner !== owner) throw new AgentLoginSessionNotFoundError();
    return session;
  }

  private stopProcess(session: AgentLoginSession): void {
    session.process?.kill();
    session.localAbort?.abort();
    session.remoteAbort?.abort();
    session.remote?.kill();
  }

  /** A login on Sprites or Fly Machines; see {@link runRemoteLoginSession}. */
  private startRemote(
    session: AgentLoginSession,
    agent: AgentConfig,
    descriptor: AgentLoginDescriptor,
    backend: RemoteLoginBackend,
  ): void {
    const abort = new AbortController();
    session.remoteAbort = abort;
    session.background = runRemoteLoginSession({
      agent, descriptor, backend, signal: abort.signal,
      output: chunk => this.appendOutput(session, chunk),
      processOutput: chunk => this.appendOutput(session, chunk, 'pty'),
      terminal: () => isTerminal(session.status),
      dispose: remote => this.pending.remove(session.credentialPaths, remote.close.bind(remote)),
      pending: retry => this.pending.remember(session.credentialPaths, retry),
      attach: remote => {
        session.remote = remote;
        session.status = 'running';
        this.touch(session);
      },
      finish: (status, exitCode, error) => this.finish(session, status, exitCode, error),
      collect: async (remote, signal) => {
        const written = await this.collectRemoteLogin(agent, remote, signal);
        if (written > 0) announceUsageChange(agent, this.notifyUsageChange);
        return written;
      },
    }).catch(() => this.finish(session, 'failed', undefined, 'Could not complete the remote login'));
  }

  private async removeResources(session: AgentLoginSession): Promise<void> {
    await session.preparing;
    if (session.remote) await this.pending.remove(session.credentialPaths, session.remote.close.bind(session.remote));
    else if (session.dockerCreated) await this.pending.remove(session.credentialPaths, dockerRemoval(this.runDocker, session.containerName));
  }

  private snapshot(session: AgentLoginSession): AgentLoginSessionSnapshot {
    const { id, agentId, agentType, provider, apiKey, status, output, terminal, createdAt, updatedAt, expiresAt, exitCode, error } = session;
    return {
      id, agentId, agentType,
      ...(provider === undefined ? {} : { provider }),
      ...(apiKey === undefined ? {} : { apiKey }),
      status, output: terminal?.snapshot(output) ?? output,
      createdAt, updatedAt, expiresAt,
      ...(exitCode === undefined ? {} : { exitCode }),
      ...(error === undefined ? {} : { error }),
    };
  }
}

export const agentLoginSessionManager = new AgentLoginSessionManager();
