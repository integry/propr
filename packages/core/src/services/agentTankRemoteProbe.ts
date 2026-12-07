/**
 * Bundled Agent Tank on a remote agent runtime (Sprites, Fly Machines).
 *
 * Without a Docker daemon (a Fly-launched instance) the bundled probe cannot
 * `docker run` the agent image. It runs `agent-tank --once --json` instead in
 * a short-lived Sprite or Machine of the runtime the agents use, through the
 * same path as an interactive provider login: the login Sprite, which the
 * Sprites task pool never counts, or a Fly Machine that leaves a slot free for
 * agent runs. The Sprite or Machine is destroyed as soon as the output is read.
 *
 * Credentials travel the way the Docker probe's `agent-tank-runtime.mjs`
 * copies them: only the files Agent Tank reads, from the managed credential
 * store on this instance's volume, written for the agent user as private
 * copies. Nothing the probe does (a token Claude refreshes, Codex's SQLite
 * state) comes back: the store is refreshed in-process before the probe, so
 * the copies are already current.
 */

import path from 'node:path';
import { readRegularFileInside } from '../agents/credentials/broker.js';
import {
    REMOTE_LOGIN_HOME,
    RemoteLoginCapacityError,
    type RemoteLoginFile,
    type RemoteLoginProcess,
    type RemoteLoginRequest,
} from '../agents/runtime/remoteLogin.js';
import type { AgentType } from '../agents/types.js';
import { buildBundledAgentTankConfig, type BundledAgentTankEntry } from './agentTankBundledConfig.js';
import logger from '../utils/logger.js';

/** Where the probe's config, credential copies and output live on the Sprite or Machine. */
export const REMOTE_AGENT_TANK_DIR = `${REMOTE_LOGIN_HOME}/.propr-agent-tank`;
const CONFIG_FILE = `${REMOTE_AGENT_TANK_DIR}/config.json`;
const OUTPUT_FILE = `${REMOTE_AGENT_TANK_DIR}/status.json`;

/**
 * The only files Agent Tank reads per provider: the same allowlist as
 * `scripts/agent-tank-runtime.mjs` (sessions, SQLite databases, MCP servers
 * and plugins never leave the store).
 */
const PROVIDER_FILES: Readonly<Record<string, readonly string[]>> = Object.freeze({
    claude: ['.credentials.json'],
    codex: ['auth.json'],
    agy: ['antigravity-cli/antigravity-oauth-token', 'antigravity-cli/cache/onboarding.json'],
});

/** Keys of `.claude.json` Agent Tank needs to identify the account. */
const CLAUDE_PROFILE_KEYS = ['hasCompletedOnboarding', 'lastOnboardingVersion', 'oauthAccount', 'userID'];

/** Credential and profile files are small; anything larger is not one. */
const MAX_FILE_BYTES = 1024 * 1024;

/**
 * Ceiling for a Sprite or Machine slot. The probe never queues behind agent
 * runs: when no slot is free right away it is skipped and tried again later.
 */
const PROBE_SLOT_WAIT_MS = 5_000;

/** One provider account the remote probe inspects. */
export interface RemoteAgentTankSource {
    /** Agent Tank provider key (`claude`, `codex`, `agy`). */
    provider: string;
    /** ProPR agent type of the account (the remote runtime checks it supports it). */
    agentType: AgentType;
    alias: string;
    /** The managed credential store directory on this instance's filesystem. */
    hostPath: string;
}

/** Starts the command on the runtime: `SpritesRuntime.startLogin` / `FlyMachinesRuntime.startLogin`. */
export interface RemoteAgentTankBackend {
    runtime: string;
    start(request: RemoteLoginRequest): Promise<RemoteLoginProcess>;
}

export type RemoteAgentTankOutcome =
    | { status: 'ok'; stdout: string; aliases: Record<string, string> }
    /** No slot was free: nothing ran, nothing was spent. */
    | { status: 'capacity'; message: string }
    /** No source had credentials to copy. */
    | { status: 'empty' }
    | { status: 'failed'; message: string };

interface PreparedProbe {
    files: RemoteLoginFile[];
    aliases: Record<string, string>;
}

/** The private credential copies and the generated config for `sources`. */
export function prepareRemoteAgentTankFiles(sources: readonly RemoteAgentTankSource[]): PreparedProbe {
    const files: RemoteLoginFile[] = [];
    const aliases: Record<string, string> = {};
    const entries: BundledAgentTankEntry[] = [];
    sources.forEach(source => {
        const allowed = PROVIDER_FILES[source.provider];
        if (!allowed || aliases[source.provider]) return;
        const home = `${REMOTE_AGENT_TANK_DIR}/${entries.length}`;
        const copied: RemoteLoginFile[] = [];
        for (const relative of allowed) {
            const read = readRegularFileInside(source.hostPath, relative, MAX_FILE_BYTES);
            if (!read || read === 'oversized') continue;
            copied.push({ path: path.posix.join(home, relative), content: read.content });
        }
        if (source.provider === 'claude') {
            const profile = readRegularFileInside(source.hostPath, '.claude.json', MAX_FILE_BYTES);
            if (profile && profile !== 'oversized') {
                try {
                    const parsed = JSON.parse(profile.content.toString('utf8')) as Record<string, unknown>;
                    const kept = Object.fromEntries(CLAUDE_PROFILE_KEYS.filter(key => key in parsed).map(key => [key, parsed[key]]));
                    copied.push({ path: `${home}/.claude.json`, content: Buffer.from(JSON.stringify(kept)) });
                } catch {
                    logger.debug({ agentAlias: source.alias }, 'Claude profile is not JSON; probing without it');
                }
            }
        }
        // Without its credential file a provider reports nothing but an error.
        if (!copied.some(file => file.path === path.posix.join(home, allowed[0]))) {
            logger.debug({ agentAlias: source.alias }, 'Skipping agent for remote Agent Tank: no credential file in the store');
            return;
        }
        files.push(...copied);
        aliases[source.provider] = source.alias;
        entries.push({ provider: source.provider, alias: source.alias, configPath: home });
    });
    if (entries.length === 0) return { files: [], aliases };
    // The Docker probe's config builder: Claude, like every provider, is read
    // through its CLI's `/usage` in a pseudo-terminal, never Agent Tank's
    // `claudeApi` mode. The CLIs are on the Sprite (provisioning installs them)
    // and in the Fly Machine image; `.claude.json`'s account fields sit in the
    // config home the CLI reads them from.
    files.push({ path: CONFIG_FILE, content: Buffer.from(buildBundledAgentTankConfig(entries)) });
    return { files, aliases };
}

/** The probe command: Agent Tank's JSON goes to a file, so terminal noise never mixes into it. */
export function remoteAgentTankCommand(): string[] {
    return ['/bin/sh', '-c', 'exec agent-tank --once --json --config "$1" > "$2"', 'propr-agent-tank', CONFIG_FILE, OUTPUT_FILE];
}

/**
 * Run one probe for `sources` on the backend's runtime and return Agent Tank's
 * JSON. Never throws; the Sprite or Machine is always destroyed.
 */
export async function runRemoteAgentTankProbe(
    backend: RemoteAgentTankBackend,
    sources: readonly RemoteAgentTankSource[],
    options: { timeoutMs: number },
): Promise<RemoteAgentTankOutcome> {
    let prepared: PreparedProbe;
    try {
        prepared = prepareRemoteAgentTankFiles(sources);
    } catch (error) {
        return { status: 'failed', message: `Could not read the agent credential store: ${(error as Error).message}` };
    }
    if (prepared.files.length === 0) return { status: 'empty' };
    const agentType = sources.find(source => prepared.aliases[source.provider] === source.alias)?.agentType ?? sources[0].agentType;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), options.timeoutMs);
    timer.unref?.();
    let probe: RemoteLoginProcess | undefined;
    try {
        probe = await backend.start({
            agentType,
            command: remoteAgentTankCommand(),
            directories: [REMOTE_AGENT_TANK_DIR],
            files: prepared.files,
            signal: controller.signal,
            slotWaitMs: PROBE_SLOT_WAIT_MS,
            spareMachines: 1,
        });
        // The terminal carries nothing the probe needs; consume it so nothing buffers.
        probe.onOutput(() => {});
        const running = probe;
        const exitCode = await new Promise<number>((resolve, reject) => {
            const abort = () => {
                running.kill();
                reject(new Error(`Agent Tank did not finish within ${Math.round(options.timeoutMs / 1000)}s`));
            };
            if (controller.signal.aborted) abort();
            controller.signal.addEventListener('abort', abort, { once: true });
            running.exited.then(resolve, reject).finally(() => controller.signal.removeEventListener('abort', abort));
        });
        if (exitCode !== 0) {
            return { status: 'failed', message: `Agent Tank exited with code ${exitCode} on ${probe.location}` };
        }
        const output = await probe.readFile(OUTPUT_FILE);
        return { status: 'ok', stdout: output?.toString('utf8') ?? '', aliases: prepared.aliases };
    } catch (error) {
        if (error instanceof RemoteLoginCapacityError) return { status: 'capacity', message: error.message };
        if (controller.signal.aborted && !probe) {
            return { status: 'failed', message: `No ${backend.runtime} sandbox started within ${Math.round(options.timeoutMs / 1000)}s` };
        }
        return { status: 'failed', message: (error as Error).message };
    } finally {
        clearTimeout(timer);
        await probe?.close().catch(error => {
            logger.warn({ runtime: backend.runtime, err: error }, 'Could not remove the Agent Tank probe sandbox');
        });
    }
}
