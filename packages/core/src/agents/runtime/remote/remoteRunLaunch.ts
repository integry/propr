/**
 * What a run on a remote runner carries: the provider's run spec, rendered for
 * the runner (which accepts no host binds, host env files or inherited
 * variables), and the files uploaded with it.
 *
 * - Variables are resolved here, from the spec, the launch extras and the
 *   worker environment, exactly as the Docker runtime would pass them.
 * - The agent configuration's credential stores travel as per-run copies made
 *   by the credential broker; a root preamble ahead of the clone workspace
 *   transport installs them at the provider's paths, owned by the agent user,
 *   and removes the staged copies before anything else runs. Refreshed token
 *   files are collected after the run and written back through the broker.
 * - Prompt files are uploaded to their target (read-only, root-owned), runtime
 *   homes and scratch or log directories are created in the run, and runtime
 *   home results (Vibe's usage export) are copied back to the worker.
 * - Library skill bundles are uploaded under `/opt/propr/extensions`, and npm
 *   package MCP servers (plugin-managed ones included: they reach the run as
 *   the same verified installs) are installed by the preamble from their
 *   verified lock files before the agent starts, as on Sprites and Fly Machines.
 */
import path from 'node:path';
import type { RunnerCollectedFile, RunnerRunSpec, RunnerUploadFile } from '@propr/shared';
import { CLAUDE_BACKUPS_CONTAINER_PATH, CLAUDE_JSON_SEED_CONTAINER_PATH as SEED } from '../../../claude/docker/claudeConfigSeed.js';
import { EXTENSION_SKILLS_ROOT, type ExtensionSkillFile } from '../../../extensions/extensionLaunchContext.js';
import { PACKAGE_SERVER_INSTALLER, packageServerInstallSpec, type RemotePackageInstall } from '../../../extensions/remotePackageServers.js';
import { WORKSPACE_TRANSPORT_TOKEN_ENV } from '../../../git/workspaceTransportScript.js';
import logger from '../../../utils/logger.js';
import {
    CredentialBroker, MAX_RETURNED_CREDENTIAL_BYTES, readRegularFileInside, type CredentialBundle, type CredentialStoreBundle, type CredentialStoreRequest, type ReturnedCredentialFile,
} from '../../credentials/broker.js';
import { credentialRunRoot, envFileValues } from '../../credentials/hostCredentialStaging.js';
import type { AgentRunOptions } from '../dockerRuntime.js';
import {
    isRemoteAgentType, isRemoteCredentialStoreMount, isRemotePromptMount, readRemotePromptFile, remoteRuntimeHome, unsupportedRemoteRunMount,
    writeReturnedRuntimeFile, type RemoteRuntimeHome,
} from '../remoteRunMounts.js';
import { credentialEnvNames, redactableSecrets, storeFileSecrets } from '../remoteRunSecrets.js';
import { extensionSkillPath } from '../sprites/spritesRun.js';
import type { AgentRunMount, AgentRunSpec } from '../types.js';

type Bind = Extract<AgentRunMount, { type: 'bind' }>;

/** Root-owned staging directory of a run's uploads that the preamble installs elsewhere and then removes. */
export const REMOTE_RUN_STAGE = '/opt/propr/runner-stage';
const PACKAGE_SERVER_INSTALLER_PATH = `${REMOTE_RUN_STAGE}/package-servers.py`;
const PACKAGE_SERVER_SPEC_PATH = `${REMOTE_RUN_STAGE}/package-servers.json`;
/** Exit status of a run whose preparation (credential install, package servers) failed before the clone. */
export const REMOTE_RUN_PREPARATION_FAILURE_EXIT = 70;
/** Upper bound for one run's uploads: they travel in one protocol message. */
export const MAX_REMOTE_RUN_UPLOAD_BYTES = 48 * 1024 * 1024;

/** Why a remote runner cannot provide `mount`, or undefined when it can. */
export function unsupportedRemoteRunnerMount(mount: Bind): string | undefined {
    if (mount.target === SEED && mount.readOnly && mount.purpose === 'credential') return undefined;
    if (['scratch', 'logs'].includes(mount.purpose) && !mount.readOnly && /^\/tmp\/[\w-]+(?:\/[\w-]+)*$/.test(mount.target)) return undefined;
    return unsupportedRemoteRunMount(mount);
}

/** What the run's extension launch adds: skill bundle files, package servers to install and secrets to redact. */
export interface RemoteRunExtension { skillFiles?: readonly ExtensionSkillFile[]; secrets?: readonly string[]; packageInstall?: RemotePackageInstall }

export interface PreparedRemoteRun {
    spec: RunnerRunSpec;
    files: RunnerUploadFile[];
    stdinBase64?: string;
    /** Values redacted from the run's output. */
    secrets: string[];
    /** The repository setup script, whose workflow markers the pipeline reads. */
    markerArgs: string[];
    /** Paths in the run collected once it exited: refreshed credentials and runtime home results. */
    collectPaths: string[];
    /** Where refreshed credentials can be recovered from when write-back fails. */
    credentialPath?: string;
    packageServers: number;
    /** Writes refreshed credential files back through the broker. */
    commitCredentials(collected: readonly RunnerCollectedFile[]): Promise<void>;
    /** Copies runtime home results back into the worker's runtime home (best effort). */
    writeRuntimeFiles(collected: readonly RunnerCollectedFile[]): void;
}

const quote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;

/** The agent user owns what it must write; a store under root (Pi's source) stays root's, as its Docker bind is read by the root entrypoint. */
const ownerOf = (target: string) => (target === '/root' || target.startsWith('/root/') ? '0:0' : 'node:node');

interface StagedInstall { stage: string; target: string; mode: number; owner: string }

function resolveEnvironment(spec: AgentRunSpec, options: AgentRunOptions): Map<string, string> {
    const inherited = { ...process.env, ...options.extraEnvVars };
    const env = new Map(Object.entries(options.extraEnvVars ?? {}).filter((entry): entry is [string, string] => typeof entry[1] === 'string'));
    for (const file of [...spec.envFiles].sort((a, b) => a.order - b.order)) {
        for (const [name, value] of envFileValues(file.path, inherited)) env.set(name, value);
    }
    for (const variable of [...(spec.repoSetup?.env ?? []), ...[...spec.env].sort((a, b) => a.order - b.order)]) {
        const value = variable.value ?? inherited[variable.name];
        if (value === undefined) env.delete(variable.name);
        else env.set(variable.name, value);
    }
    return env;
}

function validate(spec: AgentRunSpec, options: AgentRunOptions) {
    if (options.extraMounts?.length) throw new Error('A remote runner cannot provide extra host mounts');
    const clone = spec.workspace.mode === 'clone' ? spec.workspace.clone : undefined;
    if (!clone || spec.workspace.readOnly) throw new Error(`Remote runner runs use the writable clone workspace transport; ${spec.name} is not prepared for it`);
    if (spec.network.restriction || spec.network.policy?.mode === 'restricted') {
        throw new Error('A remote runner cannot confine a run to a restricted network policy');
    }
    if (spec.network.mode === 'named' || spec.mcpGrant?.network || spec.mcpGrant?.transport === 'private-network') {
        throw new Error('A remote runner cannot join a private network; ProPR MCP reaches the run over the runner forward or a public URL');
    }
    if (!isRemoteAgentType(spec.profile.agentType)) throw new Error(`A remote runner cannot run ${spec.profile.agentType} agents`);
    return clone;
}

/** Prepares `spec` for the runner: the rendered spec, its uploads and what to collect after the run. */
export function prepareRemoteRun(spec: AgentRunSpec, options: AgentRunOptions, extension?: RemoteRunExtension): PreparedRemoteRun {
    const clone = validate(spec, options);
    const provider = spec.profile.agentType;
    const files: RunnerUploadFile[] = [];
    const installs: StagedInstall[] = [];
    const directories = new Map<string, string>();
    const upload = (target: string, content: Buffer | string, purpose: RunnerUploadFile['purpose'], executable = false) => {
        files.push({ path: target, contentBase64: Buffer.from(content).toString('base64'), purpose, ...(executable ? { executable } : {}) });
    };
    const stage = (target: string, content: Buffer, mode: number, purpose: RunnerUploadFile['purpose']) => {
        const staged = `${REMOTE_RUN_STAGE}/files/${installs.length}`;
        upload(staged, content, purpose);
        installs.push({ stage: staged, target, mode, owner: ownerOf(target) });
    };

    const env = resolveEnvironment(spec, options);
    const requests: CredentialStoreRequest[] = [];
    const storePaths = new Map<string, string>();
    const runtimeHomes: RemoteRuntimeHome[] = [];
    const mounts: RunnerRunSpec['mounts'] = [];
    for (const mount of spec.mounts) {
        if (mount.type === 'tmpfs') {
            mounts.push({ type: 'tmpfs', target: mount.target, options: mount.options, order: mount.order });
            continue;
        }
        const reason = unsupportedRemoteRunnerMount(mount);
        if (reason) throw new Error(`A remote runner ${reason}`);
        if (mount.credentialStore && isRemoteCredentialStoreMount(mount)) {
            const { store } = mount.credentialStore;
            if (mount.credentialStore.provider !== provider || storePaths.has(store)) throw new Error('Mismatched credential store for the remote run');
            requests.push({ provider, id: store, store, canonicalRoot: mount.source, readOnly: provider === 'pi' && mount.readOnly });
            storePaths.set(store, mount.target);
        } else if (mount.target === SEED) {
            const file = readRegularFileInside(path.dirname(mount.source), path.basename(mount.source), MAX_RETURNED_CREDENTIAL_BYTES);
            if (!file || file === 'oversized') throw new Error('Invalid Claude configuration seed');
            // Root-only, like the read-only bind the setup wrapper reads as root.
            stage(SEED, file.content, 0o600, 'credential');
            directories.set(path.posix.dirname(SEED), '0:0');
        } else if (isRemotePromptMount(mount)) {
            upload(mount.target, readRemotePromptFile(mount), 'prompt');
        } else {
            const home = remoteRuntimeHome(mount);
            if (home) runtimeHomes.push(home);
            directories.set(mount.target, 'node:node');
        }
    }
    if (mounts.some(mount => mount.target === CLAUDE_BACKUPS_CONTAINER_PATH)) directories.set(path.posix.dirname(CLAUDE_BACKUPS_CONTAINER_PATH), 'node:node');

    const broker = new CredentialBroker({ lock: { lockRoot: path.join(credentialRunRoot(), '.locks') } });
    const bundle: CredentialBundle = broker.materialize(requests, { definedEnv: [...env].filter(([, value]) => value).map(([name]) => name) });
    const storeSecrets: string[] = [];
    const storePath = (store: CredentialStoreBundle) => storePaths.get(store.id)!;
    for (const store of bundle.stores) {
        const root = storePath(store);
        directories.set(root, ownerOf(root));
        for (const directory of store.directories) directories.set(path.posix.join(root, directory), ownerOf(root));
        for (const file of store.files) {
            const target = path.posix.join(root, file.path);
            directories.set(path.posix.dirname(target), ownerOf(root));
            stage(target, file.content, file.mode & 0o111 ? 0o700 : 0o600, 'credential');
            storeSecrets.push(...storeFileSecrets(file.content, file.refresh));
        }
    }
    for (const [name, value] of Object.entries(bundle.secretEnv)) if (!env.has(name)) env.set(name, value);
    const returning = bundle.stores.filter(store => store.outputs.length);

    for (const file of extension?.skillFiles ?? []) upload(`${EXTENSION_SKILLS_ROOT}/${extensionSkillPath(file.path)}`, file.content, 'skill');
    const packageServers = extension?.packageInstall?.servers ?? [];
    if (packageServers.length) {
        upload(PACKAGE_SERVER_INSTALLER_PATH, PACKAGE_SERVER_INSTALLER, 'other');
        upload(PACKAGE_SERVER_SPEC_PATH, packageServerInstallSpec(extension!.packageInstall!), 'package-lock');
    }

    const preamble = preparationScript({ directories, installs, packageServers: packageServers.length > 0 });
    const transportToken = env.get(WORKSPACE_TRANSPORT_TOKEN_ENV);
    const credentialNames = credentialEnvNames(provider, env);
    const secrets = redactableSecrets([transportToken, ...(extension?.secrets ?? []), ...Object.values(bundle.secretEnv), ...storeSecrets, ...credentialNames.map(name => env.get(name))]);
    const multiline = [...env].find(([, value]) => /[\r\n\0]/.test(value));
    if (multiline) throw new Error(`Variable ${multiline[0]} has a multi-line value, which a remote runner cannot pass to the run`);

    const total = files.reduce((sum, file) => sum + file.contentBase64.length, 0);
    if (total > MAX_REMOTE_RUN_UPLOAD_BYTES) {
        throw new Error(`The run's uploads are ${(total / 1024 / 1024).toFixed(1)} MiB, over the ${MAX_REMOTE_RUN_UPLOAD_BYTES / 1024 / 1024} MiB a remote runner accepts in one start; remove large skill bundles or package MCP servers from the run`);
    }

    const runnerSpec: RunnerRunSpec = {
        profile: { image: spec.profile.image },
        name: spec.name,
        args: [...spec.args],
        ...(spec.entrypoint ? { entrypoint: spec.entrypoint } : {}),
        stdin: spec.stdin,
        ...(spec.pull ? { pull: spec.pull } : {}),
        workdir: spec.workdir,
        ...(spec.user ? { user: spec.user } : {}),
        workspace: { mode: 'clone', clone: { resultDir: clone.resultDir, script: `${preamble}\n${clone.script}` } },
        env: [...env].map(([name, value], order) => ({ name, value, order })),
        mounts,
        envFiles: [],
        ...(spec.resources ? { resources: { ...spec.resources } } : {}),
        network: { mode: spec.network.mode === 'none' ? 'none' : 'bridge', name: spec.network.mode === 'none' ? 'none' : 'bridge' },
        security: { ...spec.security, securityOpts: [...spec.security.securityOpts], capAdd: [...spec.security.capAdd], capDrop: [...spec.security.capDrop] },
        labels: { ...spec.labels },
        // Its variables are resolved into the run's own above (later ones win, as in Docker's flag order).
        ...(spec.repoSetup ? { repoSetup: { shell: spec.repoSetup.shell, script: spec.repoSetup.script, providerEntrypoint: spec.repoSetup.providerEntrypoint, env: [] } } : {}),
    };
    const stdin = spec.stdin ? Buffer.from(options.stdinData ?? '').toString('base64') : undefined;
    const collectPaths = [
        ...returning.flatMap(store => store.outputs.map(relative => path.posix.join(storePath(store), relative))),
        ...runtimeHomes.flatMap(home => home.returnFiles.map(relative => path.posix.join(home.target, relative))),
    ];
    return {
        spec: runnerSpec, files, ...(stdin !== undefined ? { stdinBase64: stdin } : {}), secrets,
        markerArgs: env.get('PROPR_REPO_SETUP') === '0' || !spec.repoSetup ? [] : [spec.repoSetup.script],
        collectPaths,
        ...(returning.length ? { credentialPath: returning.map(storePath).join(', ') } : {}),
        packageServers: packageServers.length,
        async commitCredentials(collected) {
            if (!bundle.stores.length) return;
            const returned: ReturnedCredentialFile[] = [];
            for (const store of returning) {
                for (const relative of store.outputs) {
                    const file = collected.find(item => item.path === path.posix.join(storePath(store), relative));
                    if (!file?.contentBase64) continue;
                    const content = Buffer.from(file.contentBase64, 'base64');
                    if (content.length > MAX_RETURNED_CREDENTIAL_BYTES) continue;
                    returned.push({ storeId: store.id, path: relative, content, mtimeMs: Date.now() });
                }
            }
            await broker.commit(bundle, returned);
        },
        writeRuntimeFiles(collected) {
            for (const home of runtimeHomes) {
                for (const relative of home.returnFiles) {
                    const file = collected.find(item => item.path === path.posix.join(home.target, relative));
                    if (!file?.contentBase64) continue;
                    try { writeReturnedRuntimeFile(home, relative, Buffer.from(file.contentBase64, 'base64')); }
                    catch (error) { logger.warn({ run: spec.name, file: file.path, err: error }, 'Could not copy a remote run file back to the worker'); }
                }
            }
        },
    };
}

/**
 * The root preamble ahead of the clone workspace transport: creates the run's
 * directories, installs the staged credential files with their owner and mode,
 * removes the staging directory, and installs the package servers. Any failure
 * ends the run before the clone, with {@link REMOTE_RUN_PREPARATION_FAILURE_EXIT}.
 */
function preparationScript({ directories, installs, packageServers }: { directories: Map<string, string>; installs: StagedInstall[]; packageServers: boolean }): string {
    const lines = ['propr_runner_prepare() {', '    set -e', '    umask 077'];
    // Parents first.
    for (const [directory, owner] of [...directories].sort(([a], [b]) => a.split('/').length - b.split('/').length || a.localeCompare(b))) {
        lines.push(`    mkdir -p ${quote(directory)} && chown ${owner} ${quote(directory)} && chmod 0700 ${quote(directory)}`);
    }
    for (const install of installs) {
        const [user, group] = install.owner.split(':');
        lines.push(`    install -m ${install.mode.toString(8).padStart(4, '0')} -o ${user} -g ${group} ${quote(install.stage)} ${quote(install.target)}`);
    }
    if (packageServers) {
        lines.push(`    /usr/bin/python3 -I ${quote(PACKAGE_SERVER_INSTALLER_PATH)} ${quote(PACKAGE_SERVER_SPEC_PATH)} >&2`);
    }
    lines.push(`    rm -rf ${quote(REMOTE_RUN_STAGE)}`, '}');
    lines.push(`if ! ( propr_runner_prepare ); then echo "ProPR runner: preparing the run (credentials, package MCP servers) failed" >&2; exit ${REMOTE_RUN_PREPARATION_FAILURE_EXIT}; fi`);
    return lines.join('\n');
}
