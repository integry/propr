import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  AGENT_DEFAULTS,
  buildAgentLoginCommand,
  claudeCodeConnectorEnvironment,
  getAgentLoginDescriptor,
  getManagedAgentConfigPath,
  getManagedAgentConfigRelativePath,
  isAgentLoginSupported,
  getPiLoginProviders,
  isManagedAgentConfigPath,
  resolveAgentLoginOptions,
  type AgentLoginDescriptor,
  type AgentLoginOptions,
} from '@propr/shared';
import {
  AgentConfigPathUnavailableError,
  assertCodexConfigPathAvailable,
  resolveDefaultConfigPath,
  sizeOpenCodeLoginPty,
  type AgentConfig,
} from '@propr/core';
import type { DockerCommandResult } from './agentLoginDockerProcess.js';

const CONTAINER_WORKSPACE = '/home/node/workspace';

export class AgentLoginInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AgentLoginInputError';
  }
}

/**
 * Provider-scoped logins (Pi) default to the provider of the agent's default
 * model, and to the method that provider supports (an API key for key-only
 * providers); other agents take no options.
 */
function resolveLoginOptions(
  agent: AgentConfig,
  descriptor: AgentLoginDescriptor,
  options: AgentLoginOptions,
): AgentLoginOptions {
  if (!descriptor.providerLogin) return options;
  const provider = options.provider?.trim()
    || getPiLoginProviders(agent.supportedModels ?? [], agent.defaultModel)[0];
  if (!provider) {
    throw new AgentLoginInputError(`Choose a provider to log in to; ${agent.type} has no provider models configured`);
  }
  // The shared resolution picks the method the provider supports, so the
  // session reports the same method the command uses.
  return resolveAgentLoginOptions(descriptor, { provider, ...(options.apiKey && { apiKey: true }) });
}

/** The agent's login descriptor with the command built for the resolved login options. */
export function resolveAgentLoginDescriptor(
  agent: AgentConfig,
  options: AgentLoginOptions,
): { descriptor: AgentLoginDescriptor; loginOptions: AgentLoginOptions } {
  const baseDescriptor = getAgentLoginDescriptor(agent.type);
  if (!baseDescriptor) {
    throw new AgentLoginInputError(`${agent.type} does not support interactive login`);
  }
  const loginOptions = resolveLoginOptions(agent, baseDescriptor, options);
  try {
    return {
      descriptor: { ...baseDescriptor, command: buildAgentLoginCommand(baseDescriptor, loginOptions) },
      loginOptions,
    };
  } catch (error) {
    throw new AgentLoginInputError((error as Error).message);
  }
}

function isContainerizedApi(): boolean {
  const flag = process.env.PROPR_CONTAINERIZED?.trim().toLowerCase();
  if (flag === '1' || flag === 'true') return true;
  if (flag === '0' || flag === 'false') return false;
  return fs.existsSync('/.dockerenv');
}

function validateAbsoluteCredentialPath(value: string, label: string): string {
  const normalized = path.normalize(value);
  if (!path.isAbsolute(normalized) || normalized.includes(':') || /[\0\r\n]/.test(normalized)) {
    throw new AgentLoginInputError(`${label} must be an absolute Linux path without colons or control characters`);
  }
  if (normalized === path.parse(normalized).root) {
    throw new AgentLoginInputError(`${label} cannot be the filesystem root`);
  }
  return normalized;
}

function assertCodexLoginPathAvailable(credentialPath: string): string {
  try {
    assertCodexConfigPathAvailable(credentialPath);
    return credentialPath;
  } catch (error) {
    if (error instanceof AgentConfigPathUnavailableError) {
      throw new AgentLoginInputError(error.message);
    }
    throw error;
  }
}

/**
 * Expand a saved config path into the absolute path understood by the host
 * Docker daemon. ProPR-managed paths resolve below the deployment's managed
 * credential root; existing default paths use a type-specific host mapping.
 */
export function resolveAgentLoginConfigPath(agent: AgentConfig): string {
  const configured = agent.configPath || AGENT_DEFAULTS[agent.type].configPath;
  const managedRelativePath = getManagedAgentConfigRelativePath(configured);
  if (managedRelativePath) {
    if (!isAgentLoginSupported(agent.type)) {
      throw new AgentLoginInputError(`${agent.type} does not support ProPR-managed interactive login`);
    }
    let expectedPath: string;
    try {
      expectedPath = getManagedAgentConfigPath(agent.id, agent.type);
    } catch {
      throw new AgentLoginInputError('Managed agent credentials require a safe agent id');
    }
    if (configured !== expectedPath) {
      throw new AgentLoginInputError('Managed agent credential path does not match this agent');
    }
    const configuredRoot = process.env.PROPR_MANAGED_CREDENTIALS_DIR;
    if (!configuredRoot && isContainerizedApi()) {
      throw new AgentLoginInputError(
        'ProPR-managed credentials are not mounted in this API container; restart the stack with managed credential storage enabled',
      );
    }
    const managedRoot = configuredRoot
      ? validateAbsoluteCredentialPath(configuredRoot, 'PROPR_MANAGED_CREDENTIALS_DIR')
      : path.join(os.homedir(), '.propr', 'agent-credentials');
    return validateAbsoluteCredentialPath(
      path.join(managedRoot, managedRelativePath),
      'Agent credential path',
    );
  }

  let resolved = configured;
  if (configured === AGENT_DEFAULTS[agent.type].configPath) {
    // The exact provider default resolves through the same shared contract as
    // health, usage and task execution, so login updates the store they read.
    try {
      resolved = resolveDefaultConfigPath(agent.type);
    } catch (error) {
      if (error instanceof AgentConfigPathUnavailableError) {
        throw new AgentLoginInputError(error.message);
      }
      throw error;
    }
  } else if (configured === '~' || configured.startsWith('~/')) {
    throw new AgentLoginInputError('Custom agent credential paths must be absolute; "~" is only supported for the default path');
  }
  const credentialPath = validateAbsoluteCredentialPath(resolved, 'Agent credential path');
  if (agent.type === 'codex') return assertCodexLoginPathAvailable(credentialPath);
  return credentialPath;
}

export function resolveOpenCodeDataPath(configPath: string, managedCredentials = false): string {
  const configured = process.env.HOST_OPENCODE_DATA_DIR;
  if (configured && !managedCredentials) {
    return validateAbsoluteCredentialPath(configured, 'HOST_OPENCODE_DATA_DIR');
  }
  const suffix = path.join('.config', 'opencode');
  return configPath.endsWith(suffix)
    ? path.join(configPath.slice(0, -suffix.length), '.local', 'share', 'opencode')
    : path.join(path.dirname(configPath), 'opencode-data');
}

export function resolveAgentLoginImage(agent: AgentConfig): string {
  const image = agent.dockerImage || AGENT_DEFAULTS[agent.type].dockerImage;
  if (!image || image.startsWith('-') || /\s/.test(image)) {
    throw new AgentLoginInputError('Agent Docker image is not configured correctly');
  }
  return image;
}

export function buildAgentLoginCreateArgs(
  agent: AgentConfig,
  descriptor: AgentLoginDescriptor,
  credentialPath: string,
  ...container: [containerName: string, scope?: string]
): string[] {
  const [containerName, scope = 'propr'] = container;
  const image = resolveAgentLoginImage(agent);
  if (!/^[a-zA-Z0-9_.-]{1,128}$/.test(scope)) {
    throw new AgentLoginInputError('Agent login container scope is not configured correctly');
  }

  const managedCredentials = isManagedAgentConfigPath(agent.configPath);
  const environment = Object.entries({ ...descriptor.environment, ...claudeCodeConnectorEnvironment(agent.type) })
    .flatMap(([key, value]) => ['-e', `${key}=${value}`]);
  const additionalMounts = descriptor.additionalCredentialStore === 'opencode-data'
    ? ['-v', `${resolveOpenCodeDataPath(credentialPath, managedCredentials)}:/home/node/.local/share/opencode:rw`]
    : [];

  return [
    'create',
    '--name', containerName,
    '--label', 'propr.agent-login=true',
    '--label', `propr.agent-login.scope=${scope}`,
    '-i',
    '-t',
    '--security-opt', 'no-new-privileges',
    '--cap-add', 'CHOWN',
    '--network', 'bridge',
    // The allowlisted agent entrypoint prepares mounted credential ownership,
    // then drops to the node user before executing the provider CLI.
    '--user', '0:0',
    '--tmpfs', `${CONTAINER_WORKSPACE}:rw,nosuid,nodev,size=16m`,
    '-v', `${credentialPath}:${descriptor.containerConfigPath}:rw`,
    ...additionalMounts,
    '-e', `PROPR_AGENT_TYPE=${agent.type}`,
    ...(managedCredentials ? ['-e', 'PROPR_MANAGED_CREDENTIALS=1'] : []),
    ...environment,
    '-w', CONTAINER_WORKSPACE,
    image,
    ...(agent.type === 'opencode' ? sizeOpenCodeLoginPty(descriptor.command) : descriptor.command),
  ];
}

type RunDocker = (args: string[]) => Promise<DockerCommandResult>;

/** Make the agent image available to the local Docker daemon, pulling it when it is missing. */
export async function ensureAgentLoginImage(runDocker: RunDocker, image: string, output: (chunk: string) => void, cancelled?: () => boolean): Promise<void> {
  try {
    await runDocker(['image', 'inspect', image]);
  } catch {
    if (cancelled?.()) return;
    output(`Agent image ${image} is not available locally; pulling it now…\n`);
    try {
      await runDocker(['pull', image]);
    } catch (pullError) {
      throw new AgentLoginInputError(
        `Agent image "${image}" is unavailable and could not be pulled: ${(pullError as Error).message}`,
      );
    }
  }
}

/** Remove the login containers labelled with this stack's scope; returns how many were removed. */
export async function removeOrphanedAgentLoginContainers(runDocker: RunDocker, scope: string): Promise<number> {
  const { stdout } = await runDocker([
    'ps',
    '-aq',
    '--filter', 'label=propr.agent-login=true',
    '--filter', `label=propr.agent-login.scope=${scope}`,
  ]);
  const containerIds = stdout
    .split(/\s+/)
    .map(value => value.trim())
    .filter(value => /^[a-fA-F0-9]{12,64}$/.test(value));
  if (containerIds.length === 0) return 0;
  await runDocker(['rm', '-f', ...containerIds]);
  return containerIds.length;
}
