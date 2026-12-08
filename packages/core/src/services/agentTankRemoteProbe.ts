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
 * (0600) copies, with the same config and the agent image's environment
 * (see `agentTankBundledConfig.ts`). Nothing the probe does (a token Claude
 * refreshes, Codex's SQLite state) comes back: the store is refreshed in-process before the probe, so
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
import {
    AGENT_TANK_AGY_ONBOARDING,
    AGENT_TANK_CLAUDE_PROFILE_KEYS,
    AGENT_TANK_PROVIDER_FILES,
    AGENT_TANK_RUNTIME_ENVIRONMENT,
    buildRuntimeAgentTankConfig,
    type BundledAgentTankEntry,
} from './agentTankBundledConfig.js';
import logger from '../utils/logger.js';

/** Where the probe's config, credential copies and output live on the Sprite or Machine. */
export const REMOTE_AGENT_TANK_DIR = `${REMOTE_LOGIN_HOME}/.propr-agent-tank`;
const CONFIG_FILE = `${REMOTE_AGENT_TANK_DIR}/config.json`;
const OUTPUT_FILE = `${REMOTE_AGENT_TANK_DIR}/status.json`;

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

/**
 * Provider -> the account preparation left out of the probe (its credential
 * file is missing, not a regular file or oversized) and why. The account is
 * still configured: its last measurement is kept and shown stale with the reason.
 */
export type RemoteAgentTankSkipped = Record<string, { alias: string; issue: string }>;

export type RemoteAgentTankOutcome =
    | { status: 'ok'; stdout: string; aliases: Record<string, string>; skipped: RemoteAgentTankSkipped }
    /** No slot was free: nothing ran, nothing was spent. */
    | { status: 'capacity'; message: string }
    /** No source had credentials to copy. */
    | { status: 'empty'; skipped: RemoteAgentTankSkipped }
    | { status: 'failed'; message: string };

interface PreparedProbe {
    files: RemoteLoginFile[];
    aliases: Record<string, string>;
    skipped: RemoteAgentTankSkipped;
}

function credentialFileIssue(alias: string, relative: string, oversized: boolean): string {
    return oversized
        ? `The credential file ${relative} of ${alias} is larger than ${MAX_FILE_BYTES / (1024 * 1024)} MiB, so its usage was not measured this time.`
        : `The credential file ${relative} of ${alias} is missing or not a regular file, so its usage was not measured this time.`;
}

/** The private credential copies and the generated config for `sources`. */
export function prepareRemoteAgentTankFiles(sources: readonly RemoteAgentTankSource[]): PreparedProbe {
    const files: RemoteLoginFile[] = [];
    const aliases: Record<string, string> = {};
    const skipped: RemoteAgentTankSkipped = {};
    const entries: BundledAgentTankEntry[] = [];
    sources.forEach(source => {
        const allowed = AGENT_TANK_PROVIDER_FILES[source.provider];
        if (!allowed || aliases[source.provider]) return;
        const home = `${REMOTE_AGENT_TANK_DIR}/${entries.length}`;
        const copied: RemoteLoginFile[] = [];
        let credentialOversized = false;
        for (const relative of allowed) {
            const read = readRegularFileInside(source.hostPath, relative, MAX_FILE_BYTES);
            if (read === 'oversized' && relative === allowed[0]) credentialOversized = true;
            if (!read || read === 'oversized') continue;
            // Private to the agent user, like the Docker probe's copies (mode 0600 is the default).
            copied.push({ path: path.posix.join(home, relative), content: read.content, mode: 0o600 });
        }
        if (source.provider === 'claude') {
            const profile = readRegularFileInside(source.hostPath, '.claude.json', MAX_FILE_BYTES);
            if (profile && profile !== 'oversized') {
                try {
                    const parsed = JSON.parse(profile.content.toString('utf8')) as Record<string, unknown>;
                    const kept = Object.fromEntries(AGENT_TANK_CLAUDE_PROFILE_KEYS.filter(key => key in parsed).map(key => [key, parsed[key]]));
                    copied.push({ path: `${home}/.claude.json`, content: Buffer.from(JSON.stringify(kept)), mode: 0o600 });
                } catch {
                    logger.debug({ agentAlias: source.alias }, 'Claude profile is not JSON; probing without it');
                }
            }
        }
        // Without its credential file a provider reports nothing but an error.
        // The account stays configured: the caller keeps its last measurement, stale with this reason.
        if (!copied.some(file => file.path === path.posix.join(home, allowed[0]))) {
            logger.debug({ agentAlias: source.alias }, 'Skipping agent for remote Agent Tank: no credential file in the store');
            skipped[source.provider] = { alias: source.alias, issue: credentialFileIssue(source.alias, allowed[0], credentialOversized) };
            return;
        }
        // Without onboarding state agy stops at its first-run wizard and never becomes ready.
        const onboarding = path.posix.join(home, AGENT_TANK_AGY_ONBOARDING.path);
        if (source.provider === 'agy' && !copied.some(file => file.path === onboarding)) {
            copied.push({ path: onboarding, content: Buffer.from(AGENT_TANK_AGY_ONBOARDING.content), mode: 0o600 });
        }
        files.push(...copied);
        aliases[source.provider] = source.alias;
        delete skipped[source.provider];
        entries.push({ provider: source.provider, alias: source.alias, configPath: home });
    });
    if (entries.length === 0) return { files: [], aliases, skipped };
    // The config `scripts/agent-tank-runtime.mjs` gives Agent Tank on the
    // Docker path, `claudeApi` included whenever Claude is probed.
    files.push({ path: CONFIG_FILE, content: Buffer.from(buildRuntimeAgentTankConfig(entries)), mode: 0o600 });
    return { files, aliases, skipped };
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
    if (prepared.files.length === 0) return { status: 'empty', skipped: prepared.skipped };
    const agentType = sources.find(source => prepared.aliases[source.provider] === source.alias)?.agentType ?? sources[0].agentType;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), options.timeoutMs);
    timer.unref?.();
    let probe: RemoteLoginProcess | undefined;
    try {
        probe = await backend.start({
            agentType,
            command: remoteAgentTankCommand(),
            // The agent image's environment, as on the Docker path (the runtime starts the command with `env -i`).
            environment: AGENT_TANK_RUNTIME_ENVIRONMENT,
            directories: [REMOTE_AGENT_TANK_DIR],
            files: prepared.files,
            signal: controller.signal,
            slotWaitMs: PROBE_SLOT_WAIT_MS,
            spareMachines: 1,
            // The Machine's backstop ends with the probe, not after an interactive login's 15 minutes.
            timeLimitMs: options.timeoutMs,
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
        return { status: 'ok', stdout: output?.toString('utf8') ?? '', aliases: prepared.aliases, skipped: prepared.skipped };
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
