/**
 * Docker rendering of an agent run spec, shared by the instance's local Docker
 * runtime (`@propr/core`) and the `propr runner` process (`@propr/cli`), which
 * cannot import core. The types here are the structural subset of core's
 * `AgentRunSpec` the renderer reads, so core's spec is passed as is.
 */

import { claudeCodeConnectorEnvironment } from './claudeCodeConnectors.js';
import type { AgentType } from './modelDefinitions.js';

/**
 * Inner launcher (`$0` of the clone workspace transport wrapper) of a run
 * without the repository setup wrapper. Nothing trusted between that wrapper
 * and such an entrypoint drops privileges, so the wrapper starts the
 * entrypoint and arguments that follow as the agent user itself.
 */
export const WORKSPACE_DIRECT_AGENT_LAUNCH = 'propr-workspace-transport:run-as-agent';

/**
 * Whether a run's `user` (`uid[:gid]` or `name[:group]`) starts the transport
 * wrapper as root, the one identity that can drop the setup hook and agent to
 * the agent user and keep its credential out of their reach. An unset user is
 * the image's own (`node` for ProPR agent images), so it does not.
 */
export function cloneRunStartsAsRoot(user: string | undefined): boolean {
    const uid = user?.split(':')[0]?.trim();
    return uid === '0' || uid === 'root';
}

export interface DockerRunEnvVar {
    name: string;
    /** Without a value the variable is inherited from the launching process. */
    value?: string;
    order: number;
}

export type DockerRunMount =
    | {
        type: 'bind';
        source: string;
        target: string;
        readOnly: boolean;
        order: number;
        /** Docker spelling: `-v src:dst:mode` (default) or `--mount type=bind,...`. */
        syntax?: 'volume' | 'mount';
    }
    | {
        type: 'tmpfs';
        target: string;
        options: string;
        order: number;
    };

export interface DockerRunResources {
    init: boolean;
    memory: string;
    memorySwap: string;
    cpus: string;
    pidsLimit: string;
}

export interface DockerRunSecurity {
    noNewPrivileges: boolean;
    securityOpts: string[];
    capAdd: string[];
    capDrop: string[];
    readOnlyRootFilesystem: boolean;
}

export interface DockerRunRepoSetup {
    shell: string;
    script: string;
    providerEntrypoint: string;
    env: Array<Pick<DockerRunEnvVar, 'name' | 'value'>>;
}

export interface DockerRunWorkspaceClone {
    resultDir: string;
    script: string;
}

/** What {@link renderDockerRunArgs} reads of an agent run spec. */
export interface DockerRenderableRunSpec {
    profile: { image: string; agentType?: AgentType };
    name: string;
    args: string[];
    entrypoint?: string;
    stdin: boolean;
    pull?: 'never';
    workdir: string;
    user?: string;
    workspace: { mode?: 'bind' | 'clone' | 'none'; clone?: DockerRunWorkspaceClone };
    env: DockerRunEnvVar[];
    mounts: DockerRunMount[];
    envFiles: Array<{ path: string; order: number }>;
    resources?: DockerRunResources;
    network: { name: string };
    security: DockerRunSecurity;
    labels: Record<string, string>;
    repoSetup?: DockerRunRepoSetup;
}

/** A `--mount` field, CSV-quoted when it contains a comma or quote. */
export function dockerMountField(key: string, value: string): string {
    return /[",]/.test(value)
        ? `"${key}=${value.replace(/"/g, '""')}"`
        : `${key}=${value}`;
}

export function renderDockerResourceArgs(resources: DockerRunResources): string[] {
    return [
        ...(resources.init ? ['--init'] : []),
        '--memory', resources.memory,
        '--memory-swap', resources.memorySwap,
        '--cpus', resources.cpus,
        '--pids-limit', resources.pidsLimit,
    ];
}

export function renderDockerEnvArgs(variables: ReadonlyArray<Pick<DockerRunEnvVar, 'name' | 'value'>>): string[] {
    return variables.flatMap(variable => ['-e', variable.value === undefined ? variable.name : `${variable.name}=${variable.value}`]);
}

export function renderDockerMountArgs(mount: DockerRunMount): string[] {
    if (mount.type === 'tmpfs') return ['--tmpfs', `${mount.target}:${mount.options}`];
    if (mount.syntax === 'mount') {
        return ['--mount', [
            'type=bind', dockerMountField('source', mount.source), dockerMountField('target', mount.target),
            ...(mount.readOnly ? ['readonly'] : []),
        ].join(',')];
    }
    return ['-v', `${mount.source}:${mount.target}:${mount.readOnly ? 'ro' : 'rw'}`];
}

/** Mounts, variables and env files in the order the provider declared them. */
function renderOrderedContainerOptions(spec: DockerRenderableRunSpec, fixedEnv: Readonly<Record<string, string>>): string[] {
    const entries: Array<{ order: number; args: string[] }> = [
        ...spec.mounts.map(mount => ({ order: mount.order, args: renderDockerMountArgs(mount) })),
        ...spec.env.filter(variable => !Object.hasOwn(fixedEnv, variable.name))
            .map(variable => ({ order: variable.order, args: renderDockerEnvArgs([variable]) })),
        ...spec.envFiles.map(file => ({ order: file.order, args: ['--env-file', file.path] })),
    ];
    return entries.sort((a, b) => a.order - b.order).flatMap(entry => entry.args);
}

function renderLabelArgs(labels: Record<string, string>): string[] {
    return Object.entries(labels).flatMap(([key, value]) => ['--label', `${key}=${value}`]);
}

/**
 * Entrypoint and the arguments between the image and the provider CLI. A
 * clone-mode workspace adds its transport wrapper outside the repository
 * setup wrapper: `bash -lc <transport> <setup> <provider entrypoint> ...`.
 * Without a setup wrapper the transport wrapper starts the explicit
 * entrypoint as the unprivileged agent user itself.
 */
export function renderAgentEntrypoint(spec: DockerRenderableRunSpec): { entrypoint?: string; wrapperArgs: string[] } {
    const { repoSetup } = spec;
    const clone = spec.workspace.mode === 'clone' ? spec.workspace.clone : undefined;
    if (spec.workspace.mode === 'clone' && !clone) throw new Error(`Agent run ${spec.name} uses the clone workspace transport but was not prepared by it`);
    // The transport wrapper holds a repository token; it must not share a user ID with the agent.
    if (clone && !cloneRunStartsAsRoot(spec.user)) throw new Error(`Agent run ${spec.name} uses the clone workspace transport but does not start as root`);
    if (!clone) {
        return { entrypoint: repoSetup ? repoSetup.shell : spec.entrypoint, wrapperArgs: repoSetup ? ['-lc', repoSetup.script, repoSetup.providerEntrypoint] : [] };
    }
    if (repoSetup) {
        // The root-started provider entrypoint drops to the agent user only to run a command;
        // without one it opens a root shell next to the credential-holding wrapper.
        if (spec.args.length === 0) throw new Error(`Agent run ${spec.name} uses the clone workspace transport but gives its provider entrypoint no command to run as the agent user`);
        return { entrypoint: repoSetup.shell, wrapperArgs: ['-lc', clone.script, repoSetup.script, repoSetup.providerEntrypoint] };
    }
    if (!spec.entrypoint) throw new Error(`Agent run ${spec.name} needs an explicit entrypoint for the clone workspace transport`);
    return { entrypoint: '/bin/bash', wrapperArgs: ['-lc', clone.script, WORKSPACE_DIRECT_AGENT_LAUNCH, spec.entrypoint] };
}

/**
 * Render an agent run spec to the `docker run` argv (without the `docker`
 * executable). Launch-time additions that belong to a particular Docker
 * transport (attempt labels, extension mounts, egress socket mounts, the
 * workflow deadline) are applied by its executor afterwards.
 */
export function renderDockerRunArgs(spec: DockerRenderableRunSpec): string[] {
    const { security, repoSetup } = spec;
    const { entrypoint, wrapperArgs } = renderAgentEntrypoint(spec);
    const fixedEnv = claudeCodeConnectorEnvironment(spec.profile.agentType);
    return [
        'run',
        ...(spec.pull ? [`--pull=${spec.pull}`] : []),
        ...(spec.resources ? renderDockerResourceArgs(spec.resources) : []),
        ...(repoSetup ? renderDockerEnvArgs(repoSetup.env) : []),
        // A clone-mode run is kept after it exits so its result files can be read; its handle removes it.
        ...(spec.workspace.mode === 'clone' ? [] : ['--rm']),
        ...(spec.stdin ? ['-i'] : []),
        '--name', spec.name,
        ...renderLabelArgs(spec.labels),
        ...(security.noNewPrivileges ? ['--security-opt', 'no-new-privileges'] : []),
        ...security.securityOpts.flatMap(option => ['--security-opt', option]),
        ...security.capAdd.flatMap(capability => ['--cap-add', capability]),
        '--network', spec.network.name,
        ...(spec.user ? ['--user', spec.user] : []),
        ...(security.readOnlyRootFilesystem ? ['--read-only'] : []),
        ...security.capDrop.map(capability => `--cap-drop=${capability}`),
        ...renderOrderedContainerOptions(spec, fixedEnv),
        // Trusted provider policy is explicit and takes precedence over the
        // image, an env file, inherited names and provider/task environment.
        ...renderDockerEnvArgs(Object.entries(fixedEnv).map(([name, value]) => ({ name, value }))),
        ...(spec.workspace.mode === 'none' ? [] : ['-w', spec.workdir]),
        ...(entrypoint ? ['--entrypoint', entrypoint] : []),
        spec.profile.image,
        ...wrapperArgs,
        ...spec.args,
    ];
}
