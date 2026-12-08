/**
 * Docker bind-mount helpers for the bundled Agent Tank probe: which credential
 * directories may be handed to the daemon, and how they are mounted.
 */
import fs from 'node:fs';
import logger from '../utils/logger.js';
import type { AgentConfig } from '../agents/types.js';

/**
 * Whether this process and the Docker daemon share one filesystem namespace.
 *
 * The backend normally runs in its own container against the host daemon, so
 * the two namespaces are different and a host pathname says nothing about what
 * this process can stat.
 */
export function backendSharesHostFilesystem(): boolean {
    const flag = process.env.PROPR_CONTAINERIZED?.trim().toLowerCase();
    if (flag === '1' || flag === 'true') return false;
    if (flag === '0' || flag === 'false') return true;
    return !fs.existsSync('/.dockerenv');
}

/**
 * Decide whether a resolved host credential path may be used as a bind source.
 *
 * A local `existsSync` hit is good news in either namespace. A miss only means
 * anything when this process shares the daemon's filesystem: inside the backend
 * container a credential directory that went through the deployment's host
 * mapping (`HOST_CODEX_DIR`, a non-identity `*_CONFIG_PATH`, a managed root that
 * is not mounted here) is perfectly valid for the daemon and simply invisible to
 * us. Discarding it there would silently disable bundled mode - and suppress the
 * detection banner's bundled offer - for a correctly configured install. What we
 * cannot see, the daemon checks for us: credentials are mounted with
 * `--mount type=bind`, which refuses to start the container when the source is
 * missing on the host instead of inventing an empty directory the way `-v` does.
 */
export function credentialSourceIsUsable(agent: AgentConfig, hostPath: string): boolean {
    if (fs.existsSync(hostPath)) return true;
    if (backendSharesHostFilesystem()) {
        logger.debug({ agentAlias: agent.alias },
            'Skipping agent for bundled Agent Tank: credential directory does not exist');
        return false;
    }
    logger.debug({ agentAlias: agent.alias },
        'Bundled Agent Tank credential directory is not visible to the backend; letting the Docker daemon resolve it');
    return true;
}

/**
 * Render one `--mount` field, quoting the way Docker's CSV parser expects when
 * the value contains a comma or quote (a path may legally contain either, and
 * an unquoted comma would be read as the start of another field).
 */
export function mountField(key: string, value: string): string {
    return /[",]/.test(value)
        ? `"${key}=${value.replace(/"/g, '""')}"`
        : `${key}=${value}`;
}

/**
 * Read-only bind mounts for every credential source.
 *
 * `--mount` rather than `-v` deliberately: usage inspection must never mutate
 * the credentials the real agent runs depend on, and a missing source must fail
 * the run rather than be created as an empty directory that Agent Tank would
 * report as "no usage" for a perfectly healthy account.
 */
export function buildCredentialMountArgs(sources: ReadonlyArray<{ hostPath: string; entry: { configPath: string } }>): string[] {
    return sources.flatMap(source => ['--mount', [
        'type=bind',
        mountField('source', source.hostPath),
        mountField('target', source.entry.configPath),
        'readonly',
    ].join(',')]);
}

/**
 * Host paths the daemon refused because they do not exist.
 *
 * This is the namespace-correct existence check the backend cannot perform
 * itself, read back out of the daemon's error so one unauthenticated agent
 * drops out of the run instead of taking every other agent's usage with it.
 */
export function missingBindSources(stderr: string): string[] {
    return [...stderr.matchAll(/bind source path does not exist:[ \t]*(.*?)\.?[ \t]*$/gm)]
        .map(match => match[1])
        .filter(Boolean);
}
