// Propr stack orchestrator — shared, dependency-free core.
//
// This module contains all the logic for running the Propr stack as sibling
// containers via raw `docker run` against a docker daemon. It is consumed by
// TWO callers:
//
//   1. docker/launcher/entrypoint.mjs — runs INSIDE the propr/launcher
//      container, talking to the host daemon over a mounted socket. Paths come
//      in as bind-mounted host paths (PROPR_*_DIR), and the launcher reads the
//      .env from a separate local path (PROPR_LAUNCHER_ENV_FILE / /app/.env).
//
//   2. packages/cli — runs natively ON THE HOST. Here the "local" path and the
//      "host" path for the env file collapse to the same thing, and data/logs/
//      repos live under a single root dir. resolveHostConfig() captures that.
//
// Pure Node stdlib only (child_process, fs, path, url) so the launcher image
// needs no npm install and the CLI can import it without a transpile step.
// The CLI imports this .mjs dynamically and types it via src/orchestrator/types.ts.

import { spawn, spawnSync } from 'node:child_process';
import { createECDH, timingSafeEqual } from 'node:crypto';
import {
    readFileSync, writeFileSync, renameSync, unlinkSync, lstatSync, chmodSync,
    existsSync, statSync, accessSync, constants as fsConstants, mkdtempSync, rmSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { resolve, dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));

// Hosted UI tunnel naming. These mirror the shared TypeScript constants in
// packages/shared/src/proprServiceUrls.ts (DEFAULT_LOCAL_API_PORT,
// DEFAULT_LOCAL_API_BINDING, PROPR_UI_PROXY_SUFFIX, PROPR_UI_PROXY_LABEL_PREFIX,
// DEFAULT_CLOUDFLARED_IMAGE, DEFAULT_PROPR_UI_ORIGIN) — kept as plain literals
// here because this module is dependency-free .mjs (Node stdlib only) and cannot
// import the TS package.
// Change one, change the other;
// test/orchestratorProprUrlsDrift.test.ts guards against the copies diverging.
export const PROPR_UI_PROXY_SUFFIX = 'propr.dev';
export const PROPR_UI_PROXY_LABEL_PREFIX = 't-';
// Fallback used only when the manifest has no `cloudflared` entry. Pin it to the
// same tag the manifest ships (docker/launcher/manifest.json) so the effective
// default is identical whether it comes from the manifest or this fallback —
// operator docs can then describe a single, pinned default.
export const DEFAULT_CLOUDFLARED_IMAGE = 'cloudflare/cloudflared:2024.12.2';
export const DEFAULT_PROPR_UI_ORIGIN = 'https://app.propr.dev';
// Multi-container mode stays the default; `minimal` is an explicit opt-in.
export const DEFAULT_STACK_PROFILE = 'full';
export const DEFAULT_LOCAL_API_PORT = '4000';
export const DEFAULT_LOCAL_API_BINDING = `127.0.0.1:${DEFAULT_LOCAL_API_PORT}`;

// Whether an instance id is a valid single DNS label for the proxy hostname
// (t-<id>.propr.dev): 1–61 chars (leaving room for `t-`), ASCII
// letters/digits/hyphens only, no leading/trailing hyphen.
export function isValidProprInstanceId(instanceId) {
    const id = (instanceId ?? '').trim();
    return /^[a-z0-9]([a-z0-9-]{0,59}[a-z0-9])?$/i.test(id);
}

// Derive the per-instance public API/UI URL (https://t-<instanceId>.propr.dev)
// from an instance id; returns undefined for a missing/blank or invalid id (so a
// malformed hostname is never emitted). Accepts either the bare id or the public
// t-<id> DNS label. The id is lowercased so a mixed-case PROPR_INSTANCE_ID
// yields a canonical hostname (DNS is case-insensitive).
// Mirrors proprInstanceProxyUrl() in packages/shared/src/proprServiceUrls.ts.
export function proprInstanceProxyUrl(instanceId) {
    const id = normalizeProprInstanceId(instanceId);
    return isValidProprInstanceId(id) ? `https://${PROPR_UI_PROXY_LABEL_PREFIX}${id.toLowerCase()}.${PROPR_UI_PROXY_SUFFIX}` : undefined;
}

export function canonicalProprProxyUrl(url) {
    if (!url || url !== url.trim() || /[^\x20-\x7e]/.test(url)) return undefined;
    try {
        const parsed = new URL(url);
        if (parsed.protocol !== 'https:' || parsed.username !== '' || parsed.password !== ''
            || parsed.port !== '' || parsed.pathname !== '/' || parsed.search !== '' || parsed.hash !== '') return undefined;
        const suffix = `.${PROPR_UI_PROXY_SUFFIX}`;
        if (!parsed.hostname.endsWith(suffix)) return undefined;
        const label = parsed.hostname.slice(0, -suffix.length);
        if (label.length > 63 || label.includes('.') || !label.startsWith(PROPR_UI_PROXY_LABEL_PREFIX)) return undefined;
        const id = label.slice(PROPR_UI_PROXY_LABEL_PREFIX.length);
        if (!isValidProprInstanceId(id)) return undefined;
        const canonical = `https://${PROPR_UI_PROXY_LABEL_PREFIX}${id.toLowerCase()}.${PROPR_UI_PROXY_SUFFIX}`;
        return url === canonical ? canonical : undefined;
    } catch {
        return undefined;
    }
}

// Whether a URL is a hosted per-instance proxy URL (https://t-<id>.propr.dev).
// propr-routing only forwards /api/* and /socket.io/* on these hosts, so the
// tunnel base URL must be one of them. Requires exactly one t-<instance-id>
// label before the suffix (other propr.dev hosts and nested hosts are rejected)
// and the exact lowercase ASCII bare origin (a slash/path/query/fragment is rejected so
// proprTunnelEndpoints does not double up the /api prefix). Mirrors
// isProprProxyUrl() in the shared pkg.
export function isProprProxyUrl(url) {
    return typeof url === 'string'
        && /^https:\/\/t-(?:[a-z0-9]|[a-z0-9][a-z0-9-]{0,59}[a-z0-9])\.propr\.dev$/.test(url);
}

function normalizeProprInstanceId(instanceId) {
    const id = (instanceId ?? '').trim();
    return id.toLowerCase().startsWith(PROPR_UI_PROXY_LABEL_PREFIX)
        ? id.slice(PROPR_UI_PROXY_LABEL_PREFIX.length)
        : id;
}

// The concrete endpoints the hosted UI reaches through the tunnel base URL.
// propr-routing only allows /api/* and /socket.io/*, so the base (root) URL
// itself intentionally returns 404 — it is NOT a health target; probe apiStatus
// for liveness. Mirrors proprTunnelEndpoints() in packages/shared/src/proprServiceUrls.ts.
export function proprTunnelEndpoints(baseUrl) {
    const base = baseUrl.replace(/\/+$/, '');
    return {
        apiStatus: `${base}/api/status`,
        socketIo: `${base}/socket.io/`,
        root: `${base}/`,
    };
}

// Broad truthy parse for env flags, mirroring parseTruthyEnvValue() in
// packages/shared/src/demoMode.ts so `1`/`TRUE`/whitespace are accepted like
// elsewhere in the repo (kept local because this module imports no TS package).
function parseTruthyEnvValue(value) {
    const normalized = value?.trim().toLowerCase();
    return normalized === 'true' || normalized === '1';
}

// True only for an existing regular file (guards against a path that exists but
// is a directory, which would make readFileSync throw EISDIR).
function isReadableFile(path) {
    try {
        return statSync(path).isFile();
    } catch {
        return false;
    }
}

function isDirectory(path) {
    try {
        return statSync(path).isDirectory();
    } catch {
        return false;
    }
}

function defaultHostVibePromptCacheDir() {
    return `/tmp/propr-vibe-prompts-${typeof process.getuid === 'function' ? process.getuid() : 'user'}`;
}

// ---------------------------------------------------------------------------
// .env file parsing (parameterized by the file path so it works for both the
// launcher's local env file and the host's <root>/.env)
// ---------------------------------------------------------------------------

export function parseEnvAssignment(rawLine) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) return null;
    const assignment = line.startsWith('export ') ? line.slice(7).trimStart() : line;
    const equalsIndex = assignment.indexOf('=');
    if (equalsIndex <= 0) return null;

    const name = assignment.slice(0, equalsIndex).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) return null;

    const valueSource = assignment.slice(equalsIndex + 1).trimStart();
    return { name, value: parseEnvValue(valueSource) };
}

export function parseEnvValue(valueSource) {
    if (!valueSource) return '';
    const quote = valueSource[0];
    if (quote === '"' || quote === "'") {
        let value = '';
        for (let index = 1; index < valueSource.length; index += 1) {
            const char = valueSource[index];
            if (char === quote) return quote === '"' ? unescapeDoubleQuotedEnv(value) : value;
            if (quote === '"' && char === '\\' && index + 1 < valueSource.length) {
                value += char + valueSource[index + 1];
                index += 1;
            } else {
                value += char;
            }
        }
        return quote === '"' ? unescapeDoubleQuotedEnv(value) : value;
    }
    return valueSource.replace(/\s+#.*$/, '').trimEnd();
}

function unescapeDoubleQuotedEnv(value) {
    return value.replace(/\\([\\nrt"$`])/g, (_match, escaped) => {
        if (escaped === 'n') return '\n';
        if (escaped === 'r') return '\r';
        if (escaped === 't') return '\t';
        return escaped;
    });
}

// Wrap a value in single quotes for safe copy-paste into a POSIX shell, so a
// path containing spaces or shell metacharacters in a suggested recovery command
// stays a single literal argument. Embedded single quotes are closed, escaped,
// and reopened ('\'').
function shellQuote(value) {
    return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

// Reads a single value from an env file. Re-reads the file per call (matches the
// original launcher behavior; call sites are few and startup-only).
function envFileValueFrom(envFileLocal, name) {
    if (!envFileLocal || !isReadableFile(envFileLocal)) return undefined;
    for (const rawLine of readFileSync(envFileLocal, 'utf8').split(/\r?\n/)) {
        const parsed = parseEnvAssignment(rawLine);
        if (parsed?.name === name) {
            const value = parsed.value || undefined;
            if (value && /\$\{[A-Za-z_]/.test(value)) {
                console.warn(`WARNING: ${name} in .env contains a variable reference ("${value}") that will not be expanded. Use an absolute path instead.`);
            }
            return value;
        }
    }
    return undefined;
}

// Split an --env-file the way the docker CLI reads it (left-trimmed line, split
// at the first '=', value verbatim — no quote, comment, or `export` handling).
// Each source line is kept verbatim with the variable it binds (null for blank
// and comment lines); `value` is undefined for a bare `NAME` line, which Docker
// resolves from the docker CLI's own environment. Returns undefined when the
// file cannot be read.
function dockerEnvFileLines(envFileLocal) {
    if (!envFileLocal || !isReadableFile(envFileLocal)) return undefined;
    return readFileSync(envFileLocal, 'utf8').replace(/^\uFEFF/, '').split('\n').map((raw) => {
        const line = raw.replace(/\r$/, '').trimStart();
        if (!line || line.startsWith('#')) return { raw, variable: null };
        const equalsIndex = line.indexOf('=');
        if (equalsIndex === -1) return { raw, variable: line, value: undefined };
        return { raw, variable: line.slice(0, equalsIndex).trimStart(), value: line.slice(equalsIndex + 1) };
    });
}

/**
 * Parse every assignment from an env file into a plain object. Used by the CLI
 * `check`/`init` commands to inspect HOST_*_DIR settings without re-reading.
 */
export function readEnvFile(envFilePath) {
    if (!envFilePath || !isReadableFile(envFilePath)) return {};
    return parseEnvFileContents(readFileSync(envFilePath, 'utf8'));
}

/** Parse already-authorized env bytes without reopening their pathname. */
export function parseEnvFileContents(contents) {
    const out = {};
    for (const rawLine of contents.split(/\r?\n/)) {
        const parsed = parseEnvAssignment(rawLine);
        if (parsed) out[parsed.name] = parsed.value;
    }
    return out;
}

// ---------------------------------------------------------------------------
// Config resolution
// ---------------------------------------------------------------------------

/** Host-facing port number from a Docker publish value (bare or IP-bound). */
export function publishedHostPort(binding) {
    const raw = String(binding ?? '').trim();
    const match = raw.match(/(?:^|:)(\d{1,5})$/);
    return match?.[1] ?? raw;
}

/**
 * Resolve a stack config from an environment + overrides. Works for both the
 * containerized launcher (paths are bind-mounted host paths) and the host CLI
 * (paths are real local dirs). `overrides` lets the CLI inject host-derived
 * paths without needing env vars.
 */
export function resolveConfig(env = process.env, overrides = {}) {
    const stack = overrides.stack ?? env.PROPR_STACK ?? 'propr';
    const network = overrides.network ?? env.PROPR_NETWORK ?? `${stack}-net`;
    const envFileLocal = overrides.envFileLocal ?? env.PROPR_LAUNCHER_ENV_FILE ?? '/app/.env';
    const envFileHost = overrides.envFileHost ?? env.PROPR_ENV_FILE;
    // NODE_ENV is special: Docker receives it from the stack's --env-file, not
    // from the CLI/launcher process environment. Inspect that exact source so a
    // developer's shell NODE_ENV cannot accidentally describe (or alter) the
    // packaged container runtime.
    const authorizedEnvFileValues = overrides.envFileValues;
    const envFileValues = authorizedEnvFileValues ?? readEnvFile(envFileLocal);
    const nodeEnv = envFileValues.NODE_ENV || undefined;

    // value precedence: explicit override → process env → .env file
    const get = (name) => env[name] !== undefined
        ? env[name]
        : authorizedEnvFileValues
            ? authorizedEnvFileValues[name] || undefined
            : envFileValueFrom(envFileLocal, name) || undefined;

    const hostData = overrides.hostData ?? env.PROPR_DATA_DIR;
    const hostLogs = overrides.hostLogs ?? env.PROPR_LOGS_DIR;
    const hostRepos = overrides.hostRepos ?? env.PROPR_REPOS_DIR;
    // Browser-created agent accounts use an isolated ProPR-owned root. The
    // launcher-container path derives it from the already-required host data
    // directory, so operators do not need to provide another host path.
    const managedCredentialsDir = overrides.managedCredentialsDir
        ?? get('PROPR_MANAGED_CREDENTIALS_DIR')
        ?? (overrides.validateHostPaths === true
            ? join(homedir(), '.propr', 'agent-credentials')
            : (hostData ? join(hostData, 'agent-credentials') : undefined));

    // Published service ports are host-loopback-only unless an operator chooses
    // an explicit binding. Preserve every explicit form verbatim: a bare port is
    // an intentional all-interface opt-in, while host:port supports custom binds.
    const apiPort = overrides.apiPort ?? get('API_PORT') ?? DEFAULT_LOCAL_API_BINDING;
    const uiPort = overrides.uiPort ?? get('UI_PORT') ?? '127.0.0.1:5173';
    const docsPort = overrides.docsPort ?? get('DOCS_PORT') ?? '8080';
    const redisExternalPort = overrides.redisExternalPort ?? get('REDIS_EXTERNAL_PORT') ?? '';
    const apiHostPort = publishedHostPort(apiPort);
    const uiHostPort = publishedHostPort(uiPort);
    const docsEnabled = overrides.docsEnabled ?? (get('DOCS_ENABLED') === 'true');
    const apiRateLimitMax = overrides.apiRateLimitMax ?? get('PROPR_API_RATE_LIMIT_MAX') ?? '600';
    const apiRateLimitWindowMs = overrides.apiRateLimitWindowMs ?? get('PROPR_API_RATE_LIMIT_WINDOW_MS') ?? '60000';
    const authRateLimitMax = overrides.authRateLimitMax ?? get('PROPR_AUTH_RATE_LIMIT_MAX') ?? '30';
    const authRateLimitWindowMs = overrides.authRateLimitWindowMs ?? get('PROPR_AUTH_RATE_LIMIT_WINDOW_MS') ?? '900000';
    const webhookRateLimitMax = overrides.webhookRateLimitMax ?? get('PROPR_WEBHOOK_RATE_LIMIT_MAX') ?? '300';
    const webhookRateLimitWindowMs = overrides.webhookRateLimitWindowMs ?? get('PROPR_WEBHOOK_RATE_LIMIT_WINDOW_MS') ?? '60000';
    // Web Push is automatic by default, but a partially configured VAPID pair is never
    // useful. Resolve the three values here so both the host CLI and the
    // containerized launcher validate the exact stack environment before any
    // service starts. Key material is deliberately never included in errors.
    const webPushVapidSubject = get('WEB_PUSH_VAPID_SUBJECT');
    const webPushVapidPublicKey = get('WEB_PUSH_VAPID_PUBLIC_KEY');
    const webPushVapidPrivateKey = get('WEB_PUSH_VAPID_PRIVATE_KEY');

    // Agent credential host dirs (HOST:HOST mounts so spawned agent containers
    // resolve the same path end-to-end).
    const hostClaudeDir = get('HOST_CLAUDE_DIR');
    const hostCodexDir = get('HOST_CODEX_DIR');
    const hostAntigravityDir = get('HOST_ANTIGRAVITY_DIR');
    const hostOpencodeXdgDir = get('HOST_OPENCODE_XDG_DIR');
    const hostOpencodeDataDir = get('HOST_OPENCODE_DATA_DIR');
    const hostVibeDir = get('HOST_VIBE_DIR');
    // Pi's agent dir (~/.pi/agent) holds auth.json. Agent runs copy it into a
    // disposable dir and write OAuth refreshes back, so the mount is writable.
    const hostPiDir = get('HOST_PI_DIR');
    // Claude Code keeps its account/onboarding config in the `.claude.json` file
    // next to its credential dir (~/.claude → ~/.claude.json). An explicit
    // HOST_CLAUDE_JSON is always mounted (a missing file then fails loudly); the
    // derived sibling only when it exists, because a launcher running in a
    // container cannot see host files it was not given.
    const hostClaudeJsonOverride = get('HOST_CLAUDE_JSON');
    const derivedClaudeJson = hostClaudeDir ? defaultHostClaudeJson(hostClaudeDir) : undefined;
    const hostClaudeJson = hostClaudeJsonOverride
        || (derivedClaudeJson && isReadableFile(derivedClaudeJson) ? derivedClaudeJson : undefined);
    const mistralApiKey = get('MISTRAL_API_KEY');

    const vibePromptCacheDir = get('VIBE_PROMPT_CACHE_DIR') || '/tmp/propr-vibe-prompts';
    // The host bind path defaults to a per-user private /tmp location when Vibe
    // is enabled, so prompt files are not exposed through a shared 0777 cache.
    // An explicit HOST_VIBE_PROMPT_CACHE_DIR is still honored and validated.
    const vibeEnabled = Boolean(hostVibeDir || mistralApiKey);
    const hostVibePromptCacheDir = get('HOST_VIBE_PROMPT_CACHE_DIR') || (vibeEnabled ? defaultHostVibePromptCacheDir() : undefined);

    // Host path to the GitHub App private key (.pem). When set, the key is
    // bind-mounted into the app containers (HOST:HOST, read-only) and
    // GH_PRIVATE_KEY_PATH is overridden to that path so the daemon/worker can
    // read it without the user having to stage it under data/.
    const hostGhPrivateKey = get('HOST_GH_PRIVATE_KEY');

    const manifestPath = overrides.manifestPath ?? resolve(__dirname, 'manifest.json');
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    const managedAgent = managedAgentPinFrom(manifest);
    // Like NODE_ENV, the app containers receive AGENT_DOCKER_IMAGE from the
    // stack --env-file, so inspect that exact source rather than the CLI shell.
    const agentDockerImageOverride = managedAgentImageOverride(managedAgent, envFileValues.AGENT_DOCKER_IMAGE);

    // Hosted UI tunnel: expose this local stack's UI/API to the hosted control
    // plane (https://app.propr.dev) via a Cloudflare Tunnel. A token alone is
    // enough to enable it; PROPR_UI_TUNNEL_ENABLED=true also turns it on.
    const uiTunnelToken = get('PROPR_UI_TUNNEL_TOKEN') || undefined;
    // A persisted CLI toggle (`propr tunnel on|off`) wins over the env-derived
    // default so `propr start` honors the user's last explicit choice.
    const uiTunnelEnabled = overrides.uiTunnelEnabled ?? (Boolean(uiTunnelToken) || parseTruthyEnvValue(get('PROPR_UI_TUNNEL_ENABLED')));
    // The managed cloudflared sidecar shares the API container's network
    // namespace. Trust only that namespace's own non-loopback addresses while
    // tunnel mode is on; other private-network peers remain untrusted.
    const trustedProxyPeers = overrides.trustedProxyPeers
        ?? get('PROPR_TRUSTED_PROXY_PEERS')
        ?? (uiTunnelEnabled ? 'self' : undefined);
    const proprInstanceId = get('PROPR_INSTANCE_ID') || undefined;
    // Whether the API spec may read envFileLocal as Docker will, to give the API
    // exactly one PROPR_INSTANCE_ID binding (Fleet admission rejects duplicate
    // identity bindings). Authorized pre-parsed values are not Docker-literal.
    const envFileDockerLiteral = !authorizedEnvFileValues;
    // Cloudflared image for the optional tunnel sidecar: an explicit env override
    // wins, then the manifest's pinned tag, with DEFAULT_CLOUDFLARED_IMAGE as a
    // final fallback for manifests without a cloudflared entry.
    const cloudflaredImage = get('PROPR_CLOUDFLARED_IMAGE') || manifest.images.cloudflared || DEFAULT_CLOUDFLARED_IMAGE;
    // Explicit URL wins; otherwise derive from the instance id's proxy hostname.
    // Falls back to undefined for local development (no instance id), where
    // API_PUBLIC_URL / FRONTEND_URL keep their localhost defaults below. Preserve
    // explicit raw spelling so validation cannot turn an alternate reserved
    // Connect spelling into a trusted canonical endpoint.
    const uiPublicApiUrl = get('PROPR_UI_PUBLIC_API_URL') || proprInstanceProxyUrl(proprInstanceId) || undefined;

    // Stack profile: `full` (default) runs one container per component plus the
    // UI container; `minimal` runs redis + one all-in-one app container whose
    // API also serves the UI. The raw value is kept so validateEnv can reject
    // a typo instead of silently starting the default stack.
    const profileRaw = overrides.profile ?? get('PROPR_PROFILE') ?? DEFAULT_STACK_PROFILE;
    const profile = String(profileRaw).trim().toLowerCase() || DEFAULT_STACK_PROFILE;
    const indexingMode = String(get('PROPR_INDEXING') ?? 'inline').trim().toLowerCase() || 'inline';
    const apiPublicUrl = get('API_PUBLIC_URL') || (uiTunnelEnabled && uiPublicApiUrl ? uiPublicApiUrl : `http://localhost:${apiHostPort}`);
    // The minimal profile has no UI container: the browser-facing UI is the
    // API origin itself unless tunnel mode points the frontend at the hosted UI.
    const defaultFrontendUrl = profile === 'minimal' ? apiPublicUrl : `http://localhost:${uiHostPort}`;

    return Object.freeze({
        stack, network, envFileLocal, envFileHost, nodeEnv,
        validateHostPaths: overrides.validateHostPaths === true,
        hostData, hostLogs, hostRepos, managedCredentialsDir,
        managedDiagnosticsEnabled: get('PROPR_MANAGED_LOGS') === '1',
        managedDiagnosticsInstanceValid: /^[a-zA-Z0-9._:-]{1,128}$/.test(get('PROPR_INSTANCE_ID') || ''),
        apiPort, uiPort, docsPort, redisExternalPort, docsEnabled,
        apiRateLimitMax, apiRateLimitWindowMs,
        authRateLimitMax, authRateLimitWindowMs,
        webhookRateLimitMax, webhookRateLimitWindowMs,
        webPushVapidSubject, webPushVapidPublicKey, webPushVapidPrivateKey,
        hostClaudeDir, hostClaudeJson, hostClaudeJsonExplicit: Boolean(hostClaudeJsonOverride),
        hostCodexDir, hostAntigravityDir,
        hostOpencodeXdgDir, hostOpencodeDataDir,
        hostVibeDir, vibePromptCacheDir, hostVibePromptCacheDir,
        hostGrokDir: get('HOST_GROK_DIR'),
        hostPiDir,
        hostGhPrivateKey,
        // Hosted UI tunnel settings (see resolution above). Defaults keep local
        // development unaffected: no instance id ⇒ no derived public URL.
        uiTunnelEnabled, uiTunnelToken, proprInstanceId, envFileDockerLiteral, uiPublicApiUrl, cloudflaredImage,
        trustedProxyPeers,
        // misc -e overrides the launcher computed from ports/env. When the UI
        // tunnel is enabled the API/worker must advertise the public proxy URL
        // (OAuth/session redirects, attachment links, browser-visible API refs)
        // and the frontend must point at the hosted UI origin. An explicit
        // API_PUBLIC_URL / FRONTEND_URL still wins; otherwise tunnel mode derives
        // them, falling back to the localhost defaults for local development.
        apiPublicUrl,
        frontendUrl: get('FRONTEND_URL') || (uiTunnelEnabled ? DEFAULT_PROPR_UI_ORIGIN : undefined) || defaultFrontendUrl,
        profile, indexingMode,
        ghOauthCallbackUrl: get('GH_OAUTH_CALLBACK_URL') || (uiTunnelEnabled && uiPublicApiUrl ? `${uiPublicApiUrl}/api/auth/github/callback` : `http://localhost:${apiHostPort}/api/auth/github/callback`),
        indexingScanInterval: get('INDEXING_SCAN_INTERVAL_MS') || '300000',
        indexingReindexInterval: get('INDEXING_REINDEX_INTERVAL_MS') || '86400000',
        mistralApiKey,
        vibeConfigPath: get('VIBE_CONFIG_PATH'),
        piConfigPath: get('PI_CONFIG_PATH'),
        manifest, images: manifest.images, manifestPath,
        managedAgent, agentDockerImageOverride,
    });
}

// The generated stack .env has always carried this unified default. It names
// "whatever the release provides", not an operator's image choice.
export const LEGACY_DEFAULT_AGENT_DOCKER_IMAGE = 'propr/agent:latest';
const MANAGED_AGENT_IMAGE = /^propr\/agent:([0-9a-f]{40})@sha256:[0-9a-f]{64}$/;

/**
 * The published, digest-pinned managed agent image a Desktop/preview runtime
 * manifest binds to its source revision, or undefined for every other
 * manifest (generic launcher/hosted stacks keep their existing behavior).
 * The app image must come from the same revision: that revision fixes the
 * CLI defaults and bundle content the app expects the pin to provide.
 */
export function managedAgentPinFrom(manifest) {
    const runtime = manifest?.desktopRuntime;
    const image = runtime?.managedAgent?.image;
    if (runtime?.distribution !== 'published' || typeof image !== 'string' || manifest.images?.agent !== image) return undefined;
    const sourceRevision = MANAGED_AGENT_IMAGE.exec(image)?.[1];
    if (!sourceRevision || sourceRevision !== runtime.sourceRevision || manifest.git_sha !== sourceRevision) return undefined;
    if (typeof manifest.images.app !== 'string' || !manifest.images.app.startsWith(`propr/app:${sourceRevision}@sha256:`)) return undefined;
    return Object.freeze({ image, sourceRevision });
}

/**
 * Existing profiles migrate without rewriting the user's .env: the legacy
 * generated default resolves to the bound pin inside the app containers, while
 * an unset value stays unset and any other value is an intentional selection
 * that is passed through untouched.
 */
export function managedAgentImageOverride(managedAgent, envFileAgentImage) {
    return managedAgent && envFileAgentImage?.trim() === LEGACY_DEFAULT_AGENT_DOCKER_IMAGE ? managedAgent.image : undefined;
}

function managedAgentEnvArgs(cfg) {
    if (!cfg.managedAgent) return [];
    return [
        '-e', `PROPR_MANAGED_AGENT_IMAGE=${cfg.managedAgent.image}`,
        '-e', `PROPR_MANAGED_AGENT_REVISION=${cfg.managedAgent.sourceRevision}`,
        ...(cfg.agentDockerImageOverride ? ['-e', `AGENT_DOCKER_IMAGE=${cfg.agentDockerImageOverride}`] : []),
    ];
}

/**
 * Host CLI convenience: env file, data, logs and repos all live under a single
 * root dir; the local path IS the host path (no container indirection).
 * `cliOverrides` lets the CLI pass in persisted config (e.g. docsEnabled from
 * ConfigManager) that should take precedence over env/defaults.
 */
export function resolveHostConfig({ rootDir = process.cwd(), env = process.env, manifestPath, cliOverrides = {} } = {}) {
    return resolveConfig(env, {
        envFileLocal: join(rootDir, '.env'),
        envFileHost: join(rootDir, '.env'),
        hostData: join(rootDir, 'data'),
        hostLogs: join(rootDir, 'logs'),
        hostRepos: join(rootDir, 'repos'),
        validateHostPaths: true,
        manifestPath,
        ...cliOverrides,
    });
}

// ---------------------------------------------------------------------------
// docker arg builders
// ---------------------------------------------------------------------------

// The `.claude.json` that sits next to a Claude credential dir (~/.claude →
// ~/.claude.json).
export function defaultHostClaudeJson(hostClaudeDir) {
    const dir = hostClaudeDir.replace(/\/+$/, '') || '/';
    return `${dir}.json`;
}

function mountField(key, value) {
    return /[",]/.test(value) ? `"${key}=${value.replace(/"/g, '""')}"` : `${key}=${value}`;
}

// Mount host credentials at the same path on both sides (HOST:HOST) and set the
// *_CONFIG_PATH env vars to that path, so the worker/api can re-mount them into
// agent containers without any path translation.
export function agentCredentialArgs(cfg, { opencodeDataReadWrite = false, readOnly = false } = {}) {
    const args = [];
    if (cfg.hostClaudeDir) {
        args.push('-v', `${cfg.hostClaudeDir}:${cfg.hostClaudeDir}${readOnly ? ':ro' : ''}`);
        args.push('-e', `CLAUDE_CONFIG_PATH=${cfg.hostClaudeDir}`);
    }
    if (cfg.hostClaudeJson) {
        // Always read-only: the backend only seeds a private per-agent copy from
        // it and must never write the user's config. `--mount` fails on a missing
        // source instead of creating a directory at the config file's path.
        args.push('--mount', ['type=bind', mountField('source', cfg.hostClaudeJson), mountField('target', cfg.hostClaudeJson), 'readonly'].join(','));
        args.push('-e', `CLAUDE_JSON_PATH=${cfg.hostClaudeJson}`);
    }
    if (cfg.hostCodexDir) {
        args.push('-v', `${cfg.hostCodexDir}:${cfg.hostCodexDir}${readOnly ? ':ro' : ''}`);
        args.push('-e', `CODEX_CONFIG_PATH=${cfg.hostCodexDir}`);
    }
    if (cfg.hostAntigravityDir) {
        args.push('-v', `${cfg.hostAntigravityDir}:${cfg.hostAntigravityDir}${readOnly ? ':ro' : ''}`);
        args.push('-e', `ANTIGRAVITY_CONFIG_PATH=${cfg.hostAntigravityDir}`);
    }
    if (cfg.hostOpencodeXdgDir) {
        args.push('-v', `${cfg.hostOpencodeXdgDir}:${cfg.hostOpencodeXdgDir}${readOnly ? ':ro' : ''}`);
        args.push('-e', `OPENCODE_CONFIG_PATH=${cfg.hostOpencodeXdgDir}`);
    }
    if (cfg.hostOpencodeDataDir) {
        const dataMode = opencodeDataReadWrite ? 'rw' : 'ro';
        args.push('-v', `${cfg.hostOpencodeDataDir}:${cfg.hostOpencodeDataDir}:${dataMode}`);
        args.push('-e', `HOST_OPENCODE_DATA_DIR=${cfg.hostOpencodeDataDir}`);
    }
    if (cfg.hostVibeDir) {
        args.push('-v', `${cfg.hostVibeDir}:${cfg.hostVibeDir}${readOnly ? ':ro' : ''}`);
        args.push('-e', `VIBE_CONFIG_PATH=${cfg.hostVibeDir}`);
    }
    if (cfg.hostGrokDir) {
        args.push('-v', `${cfg.hostGrokDir}:${cfg.hostGrokDir}${readOnly ? ':ro' : ''}`);
        args.push('-e', `GROK_CONFIG_PATH=${cfg.hostGrokDir}`);
    }
    if (cfg.hostPiDir) {
        args.push('-v', `${cfg.hostPiDir}:${cfg.hostPiDir}${readOnly ? ':ro' : ''}`);
        args.push('-e', `PI_CONFIG_PATH=${cfg.hostPiDir}`);
    }
    return args;
}

function managedCredentialArgs(cfg, readOnly = false) {
    if (!cfg.managedCredentialsDir) return [];
    return [
        // HOST:HOST keeps the generated path valid when an app container asks
        // the host Docker daemon to mount it into a sibling agent container.
        '-v', `${cfg.managedCredentialsDir}:${cfg.managedCredentialsDir}${readOnly ? ':ro' : ''}`,
        '-e', `PROPR_MANAGED_CREDENTIALS_DIR=${cfg.managedCredentialsDir}`,
    ];
}

// Bind-mount the GitHub App private key into app containers (read-only) and
// point GH_PRIVATE_KEY_PATH at the mounted path. Mounting HOST:HOST keeps the
// path identical inside and out so GH_PRIVATE_KEY_PATH is a real, resolvable
// path for the daemon/worker.
function githubKeyArgs(cfg) {
    if (!cfg.hostGhPrivateKey) return [];
    return [
        '-v', `${cfg.hostGhPrivateKey}:${cfg.hostGhPrivateKey}:ro`,
        '-e', `GH_PRIVATE_KEY_PATH=${cfg.hostGhPrivateKey}`,
    ];
}

function vibePromptCacheArgs(cfg) {
    if (!cfg.hostVibePromptCacheDir) return [];
    return [
        '-v', `${cfg.hostVibePromptCacheDir}:${cfg.vibePromptCacheDir}`,
        '-e', `VIBE_PROMPT_CACHE_DIR=${cfg.vibePromptCacheDir}`,
        '-e', `HOST_VIBE_PROMPT_CACHE_DIR=${cfg.hostVibePromptCacheDir}`,
        '-e', 'VIBE_PROMPT_CACHE_HOST_MOUNTED=1',
    ];
}

// Tunnel-related env propagated into the API container for status/debugging and
// future Connect support. PROPR_UI_TUNNEL_TOKEN is deliberately NOT among these
// — only the cloudflared sidecar receives the token. The instance id and public
// API URL are injected only when set, so local-development containers (no tunnel)
// stay free of empty PROPR_* vars while still always reporting the enabled flag.
function tunnelApiEnvArgs(cfg, identity) {
    const args = ['-e', `PROPR_UI_TUNNEL_ENABLED=${cfg.uiTunnelEnabled ? 'true' : 'false'}`];
    args.push(...identity.args);
    if (cfg.uiPublicApiUrl) args.push('-e', `PROPR_UI_PUBLIC_API_URL=${cfg.uiPublicApiUrl}`);
    return args;
}

// The API's env-file input and PROPR_INSTANCE_ID override. The id is injected
// lowercased so it matches the derived public URL (proprInstanceProxyUrl
// lowercases the host), keeping the id and the PROPR_UI_PUBLIC_API_URL host
// consistent for any consumer that compares them. Docker records every env-file
// and -e entry without merging, and Fleet admission rejects duplicate identity
// bindings, so the API must end up with exactly one:
// - the shared env file already binds exactly the canonical id → use it as is;
// - it binds nothing → the shared file plus the -e override;
// - otherwise (mixed case, quoted, bare, repeated, or a differing process-env
//   override) → a private copy of the shared file without its PROPR_INSTANCE_ID
//   lines, plus the -e override. The shared file stays untouched for the other
//   services. The caller removes `scratchDir` once `docker run` has read it.
function apiIdentityEnv(cfg) {
    if (!isValidProprInstanceId(cfg.proprInstanceId)) return { envFile: cfg.envFileLocal, args: [] };
    const instanceId = cfg.proprInstanceId.trim().toLowerCase();
    const override = ['-e', `PROPR_INSTANCE_ID=${instanceId}`];
    // One read decides and supplies the copy, so the two cannot disagree.
    const lines = cfg.envFileDockerLiteral ? dockerEnvFileLines(cfg.envFileLocal) : undefined;
    if (!lines) return { envFile: cfg.envFileLocal, args: override };
    const bindings = lines.filter((line) => line.variable === 'PROPR_INSTANCE_ID');
    if (bindings.length === 1 && bindings[0].value === instanceId) return { envFile: cfg.envFileLocal, args: [] };
    if (bindings.length === 0) return { envFile: cfg.envFileLocal, args: override };
    // The copy holds the stack's secrets: mkdtemp creates a 0700 directory.
    const scratchDir = mkdtempSync(join(tmpdir(), 'propr-api-env-'));
    const envFile = join(scratchDir, '.env');
    const kept = lines.filter((line) => line.variable !== 'PROPR_INSTANCE_ID').map((line) => line.raw);
    writeFileSync(envFile, kept.join('\n'), { mode: 0o600 });
    return { envFile, args: override, scratchDir };
}

function removeScratchDir(spec) {
    if (spec.scratchDir) rmSync(spec.scratchDir, { recursive: true, force: true });
}

function proxyTrustApiEnvArgs(cfg) {
    return cfg.trustedProxyPeers
        ? ['-e', `PROPR_TRUSTED_PROXY_PEERS=${cfg.trustedProxyPeers}`]
        : [];
}

// Validates host bind-mount paths for Linux deployments. ':' rejection prevents
// malformed -v HOST:CONTAINER args; Windows drive paths (C:\...) are unsupported.
export function validateDockerBindPath(name, value, { containerPath = false } = {}) {
    if (!value || !isAbsolute(value) || value.includes('~') || /[\0\r\n]/.test(value)) {
        return `${name} must be an absolute path without '~' or control characters (requires Linux host paths)`;
    }
    if (!containerPath && value.includes(':')) {
        return `${name} cannot contain ':' because it is used in a Docker bind mount (requires Linux — Windows-style paths like C:\\... are not supported)`;
    }
    return null;
}

// ---------------------------------------------------------------------------
// docker exec helpers
// ---------------------------------------------------------------------------

const REMOTE_IMAGE_CHECK_TIMEOUT_MS = 5000;

// Finder launches do not read shell profiles. Scope discovery to Docker children;
// never change the Electron host's environment or other programs' search paths.
export function dockerExecutionEnvironment(env = process.env, platform = process.platform) {
    if (platform !== 'darwin') return env;
    return { ...env, PATH: [...new Set([
        ...(env.PATH ?? '/usr/bin:/bin:/usr/sbin:/sbin').split(':').filter(path => path.startsWith('/')),
        '/Applications/Docker.app/Contents/Resources/bin',
        join(env.HOME ?? homedir(), '.docker', 'bin'), '/opt/homebrew/bin', '/usr/local/bin',
    ])].join(':') };
}

export function docker(args, { capture = false, timeout, env, maxBuffer } = {}) {
    const res = spawnSync('docker', args, {
        stdio: capture ? ['ignore', 'pipe', 'pipe'] : 'inherit',
        encoding: 'utf8',
        timeout,
        env: dockerExecutionEnvironment(env),
        maxBuffer,
    });
    if (res.status !== 0 && !capture) {
        const detail = res.error?.message || (res.signal ? `signal ${res.signal}` : `code ${res.status}`);
        throw new Error(`docker ${args.join(' ')} failed with ${detail}`);
    }
    return res;
}

/**
 * Async, captured docker exec. Mirrors `docker(..., { capture: true })`'s result
 * shape ({ status, stdout, stderr, error }) but keeps the event loop free, so
 * callers can run several probes concurrently and animate UI while they wait.
 * On timeout it kills the child and reports an ETIMEDOUT error, matching the
 * spawnSync timeout contract that `dockerError` inspects.
 */
export function dockerAsync(args, { timeout, signal, env } = {}) {
    signal?.throwIfAborted();
    return new Promise((resolveResult, reject) => {
        const child = spawn('docker', args, { stdio: ['ignore', 'pipe', 'pipe'], env: dockerExecutionEnvironment(env) });
        let stdout = '';
        let stderr = '';
        let settled = false;
        let timeoutError = null;
        let aborted = false;
        let killTimer = null;
        const finish = (res) => {
            if (settled) return;
            settled = true;
            if (timer) clearTimeout(timer);
            if (killTimer) clearTimeout(killTimer);
            signal?.removeEventListener('abort', abort);
            if (aborted) {
                const error = signal?.reason instanceof Error
                    ? signal.reason
                    : Object.assign(new Error('docker command aborted'), { name: 'AbortError' });
                reject(error);
            } else {
                resolveResult(res);
            }
        };
        const abort = () => {
            if (settled || aborted) return;
            aborted = true;
            child.kill('SIGTERM');
            killTimer = setTimeout(() => child.kill('SIGKILL'), 100);
            killTimer.unref?.();
        };
        const timer = timeout
            ? setTimeout(() => {
                  timeoutError = Object.assign(new Error('docker command timed out'), { code: 'ETIMEDOUT' });
                  child.kill('SIGKILL');
              }, timeout)
            : null;
        child.stdout.on('data', (chunk) => { stdout += chunk.toString(); });
        child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
        child.on('error', (error) => finish({ status: null, stdout, stderr, error }));
        child.on('close', (code, closeSignal) => finish({ status: code, stdout, stderr, signal: closeSignal, error: timeoutError || undefined }));
        signal?.addEventListener('abort', abort, { once: true });
        if (signal?.aborted) abort();
    });
}

/** Returns true if the docker daemon is reachable. */
export function dockerAvailable() {
    const res = spawnSync('docker', ['info'], { stdio: ['ignore', 'ignore', 'ignore'] });
    return res.status === 0;
}

function dockerRunDetached(cfg, name, service, args, networkMode = cfg.network) {
    const full = [
        'run', '-d', '--init', '--name', name,
        '--network', networkMode, '--restart', 'unless-stopped',
        '--label', `propr.stack=${cfg.stack}`,
        '--label', `propr.service=${service}`,
        ...args,
    ];
    const res = docker(full, { capture: true });
    if (res.status !== 0) {
        throw new Error(`Failed to start ${name}: ${res.stderr}`);
    }
}

export function latestTagFor(imageTag) {
    // A digest-pinned reference (repo:tag@sha256:…, as bound by Linux previews)
    // names its repository before the digest; never derive a tag from the digest.
    const digestIndex = imageTag.indexOf('@');
    const reference = digestIndex === -1 ? imageTag : imageTag.slice(0, digestIndex);
    const slashIndex = reference.lastIndexOf('/');
    const tagIndex = reference.lastIndexOf(':');
    if (tagIndex > slashIndex) return `${reference.slice(0, tagIndex)}:latest`;
    return digestIndex === -1 ? null : `${reference}:latest`;
}

export function tagAgentLatest(key, imageTag) {
    // Development installs pass a verified pin directly to the worker. Never
    // replace another stack’s local stable default with a development bundle.
    if (key !== 'agent' || imageTag.startsWith('propr/agent:dev-')) return;
    const latestTag = latestTagFor(imageTag);
    if (!latestTag || latestTag === imageTag) return;
    const res = docker(['tag', imageTag, latestTag], { capture: true });
    if (res.status !== 0) {
        throw new Error(`Failed to tag ${imageTag} as ${latestTag}: ${res.stderr}`);
    }
}

export function containerExists(cfg, name) {
    const res = docker(['ps', '-a', '--filter', `name=^${name}$`, '--format', '{{.Names}}'], { capture: true });
    return res.stdout.trim() === name;
}

function removeIfExists(cfg, name, onLog) {
    if (containerExists(cfg, name)) {
        onLog?.(`  · removing stale ${name}`);
        docker(['rm', '-f', name], { capture: true });
    }
}

export function ensureNetwork(cfg, onLog) {
    const res = docker(['network', 'inspect', cfg.network], { capture: true });
    if (res.status !== 0) {
        onLog?.(`creating network ${cfg.network}`);
        docker(['network', 'create', cfg.network], { capture: true });
    }
}

// Configured images may be digest-pinned (`repo:tag@sha256:…`). `docker images -q`
// only filters by repository/tag and never matches that combined reference, so
// presence is decided by `docker image inspect` on the exact configured
// reference. Only a successful inspect that reports an image ID counts as present.
function imageInspectIdArgs(tag) {
    return ['image', 'inspect', '--format', '{{.Id}}', tag];
}

function inspectFoundImage(res) {
    return res.status === 0 && (res.stdout || '').trim().length > 0;
}

function imagePresentLocally(tag) {
    return inspectFoundImage(docker(imageInspectIdArgs(tag), { capture: true }));
}

async function imagePresentLocallyAsync(tag, signal) {
    return inspectFoundImage(await dockerAsync(imageInspectIdArgs(tag), { signal }));
}

function firstLine(value) {
    return (value || '').trim().split('\n')[0] || '';
}

export function normalizeDigest(value) {
    const digest = firstLine(value);
    if (!digest) return null;
    const atIndex = digest.lastIndexOf('@');
    return atIndex >= 0 ? digest.slice(atIndex + 1) : digest;
}

function localRepoDigests(tag) {
    const res = docker(['image', 'inspect', '--format', '{{json .RepoDigests}}', tag], { capture: true });
    if (res.status !== 0) return null;
    try {
        const parsed = JSON.parse(res.stdout.trim() || '[]');
        return Array.isArray(parsed) ? parsed.map(normalizeDigest).filter(Boolean) : [];
    } catch {
        return [];
    }
}

async function localRepoDigestsAsync(tag, signal) {
    const res = await dockerAsync(['image', 'inspect', '--format', '{{json .RepoDigests}}', tag], { signal });
    if (res.status !== 0) return null;
    try {
        const parsed = JSON.parse(res.stdout.trim() || '[]');
        return Array.isArray(parsed) ? parsed.map(normalizeDigest).filter(Boolean) : [];
    } catch {
        return [];
    }
}

export function remoteDigestFromManifestInspectOutput(output) {
    return remoteDigestsFromManifestInspectOutput(output)[0] ?? null;
}

export function remoteDigestsFromManifestInspectOutput(output) {
    const parsed = JSON.parse(output);
    const digests = new Set();
    if (Array.isArray(parsed)) {
        for (const entry of parsed) {
            const refDigest = normalizeDigest(entry?.Ref);
            if (refDigest) digests.add(refDigest);
            const descriptor = entry?.Descriptor;
            const descriptorDigest = normalizeDigest(descriptor?.digest || descriptor?.Digest || entry?.digest || entry?.Digest);
            if (descriptorDigest) digests.add(descriptorDigest);
        }
        return [...digests];
    }
    const descriptor = parsed?.Descriptor;
    const digest = normalizeDigest(descriptor?.digest || descriptor?.Digest || parsed?.digest || parsed?.Digest);
    return digest ? [digest] : [];
}

export function remoteDigestFromImagetoolsInspectOutput(output) {
    const match = output.match(/^\s*Digest:\s*([^\s]+)\s*$/im);
    return match ? match[1] : null;
}

function appendDigest(digests, digest) {
    const normalized = normalizeDigest(digest);
    return normalized && !digests.includes(normalized) ? [...digests, normalized] : digests;
}

function dockerError(res, fallback) {
    if (res.error?.code === 'ETIMEDOUT') {
        return `remote image check timed out after ${REMOTE_IMAGE_CHECK_TIMEOUT_MS / 1000}s; set PROPR_SKIP_REMOTE_IMAGE_CHECK=1 to skip registry probes`;
    }
    return firstLine(res.stderr || res.stdout || fallback);
}

function remoteManifestDigest(tag) {
    // Older Docker CLIs may require experimental manifest support. Treat those
    // failures like any other registry issue so callers can warn or skip.
    const res = docker(['manifest', 'inspect', '--verbose', tag], { capture: true, timeout: REMOTE_IMAGE_CHECK_TIMEOUT_MS });
    if (res.status !== 0) {
        return { ok: false, error: dockerError(res, 'docker manifest inspect failed') };
    }

    try {
        const digests = remoteDigestsFromManifestInspectOutput(res.stdout);
        if (digests.length > 0) {
            let allDigests = digests;
            if (res.stdout.trim().startsWith('[')) {
                const buildx = docker(['buildx', 'imagetools', 'inspect', tag], { capture: true, timeout: REMOTE_IMAGE_CHECK_TIMEOUT_MS });
                if (buildx.status === 0) allDigests = appendDigest(allDigests, remoteDigestFromImagetoolsInspectOutput(buildx.stdout));
            }
            return { ok: true, digests: allDigests, digest: allDigests[0] };
        }

        // Older Docker manifest output may omit digest fields. buildx can still
        // expose the tag's index digest, which is useful when the local daemon
        // recorded that digest in RepoDigests.
        const buildx = docker(['buildx', 'imagetools', 'inspect', tag], { capture: true, timeout: REMOTE_IMAGE_CHECK_TIMEOUT_MS });
        if (buildx.status !== 0) {
            return { ok: false, error: dockerError(buildx, 'docker buildx imagetools inspect failed') };
        }
        const buildxDigest = remoteDigestFromImagetoolsInspectOutput(buildx.stdout);
        if (buildxDigest) return { ok: true, digests: [buildxDigest], digest: buildxDigest };

        return { ok: false, error: 'remote manifest digest was not available from docker manifest inspect or docker buildx imagetools inspect' };
    } catch {
        return { ok: false, error: 'could not parse docker manifest inspect output' };
    }
}

function classifyImageFreshness(tag, localDigests, remote) {
    if (!remote.ok) {
        return { status: 'unknown', tag, localDigests, error: remote.error };
    }

    const remoteDigests = (remote.digests ?? [remote.digest]).map(normalizeDigest).filter(Boolean);
    if (remoteDigests.length === 0) {
        return { status: 'unknown', tag, localDigests, error: 'remote manifest digest was empty' };
    }

    const digestFields = remoteDigests.length > 1
        ? { remoteDigest: remoteDigests[0], remoteDigests }
        : { remoteDigest: remoteDigests[0] };
    return localDigests.some((digest) => remoteDigests.includes(digest))
        ? { status: 'current', tag, localDigests, ...digestFields }
        : { status: 'stale', tag, localDigests, ...digestFields };
}

// A development pin already names the exact index we want. Manifest inspect
// may return only the platform child digest, and buildx isn't always installed.
// Comparing that child to a cached index falsely marks it stale and can trigger
// a second registry pull *after* the old stack has been removed.
function localDevelopmentPin(tag, localDigests) {
    const digest = /^propr\/(?:app|agent|ui|docs):dev-[0-9a-f]{40}@(sha256:[0-9a-f]{64})$/.exec(tag)?.[1];
    if (digest && localDigests.includes(digest)) {
        return { status: 'current', tag, localDigests, remoteDigest: digest };
    }
}

function skipRemoteImageCheck(env = process.env) {
    return env.PROPR_SKIP_REMOTE_IMAGE_CHECK === 'true' || env.PROPR_SKIP_REMOTE_IMAGE_CHECK === '1';
}

function isProprPublishedImage(cfg, tag) {
    const registry = typeof cfg.manifest?.registry === 'string' ? cfg.manifest.registry : 'propr';
    return tag.startsWith(`${registry}/`);
}

/**
 * Inspect whether a local image tag is current with the remote registry tag.
 * Registry and metadata errors are reported as "unknown" so callers can warn
 * without treating offline/air-gapped environments as hard failures.
 */
export function inspectImageFreshness(tag, { skipRemoteCheck = false } = {}) {
    if (!imagePresentLocally(tag)) {
        return { status: 'missing', tag };
    }

    const localDigests = localRepoDigests(tag);
    if (!localDigests) {
        return { status: 'unknown', tag, error: 'local image metadata could not be inspected' };
    }

    if (skipRemoteCheck) {
        return { status: 'unknown', tag, localDigests, skipped: true, error: 'remote image check skipped' };
    }

    const pin = localDevelopmentPin(tag, localDigests);
    if (pin) return pin;

    if (localDigests.length === 0) {
        return { status: 'unknown', tag, localDigests, localOnly: true, error: 'local image has no registry digest; pull the tag to verify freshness' };
    }

    return classifyImageFreshness(tag, localDigests, remoteManifestDigest(tag));
}

/** Async mirror of remoteManifestDigest using non-blocking docker exec. */
async function remoteManifestDigestAsync(tag, signal) {
    const res = await dockerAsync(['manifest', 'inspect', '--verbose', tag], { timeout: REMOTE_IMAGE_CHECK_TIMEOUT_MS, signal });
    if (res.status !== 0) {
        return { ok: false, error: dockerError(res, 'docker manifest inspect failed') };
    }
    try {
        const digests = remoteDigestsFromManifestInspectOutput(res.stdout);
        if (digests.length > 0) {
            let allDigests = digests;
            if (res.stdout.trim().startsWith('[')) {
                const buildx = await dockerAsync(['buildx', 'imagetools', 'inspect', tag], { timeout: REMOTE_IMAGE_CHECK_TIMEOUT_MS, signal });
                if (buildx.status === 0) allDigests = appendDigest(allDigests, remoteDigestFromImagetoolsInspectOutput(buildx.stdout));
            }
            return { ok: true, digests: allDigests, digest: allDigests[0] };
        }

        const buildx = await dockerAsync(['buildx', 'imagetools', 'inspect', tag], { timeout: REMOTE_IMAGE_CHECK_TIMEOUT_MS, signal });
        if (buildx.status !== 0) {
            return { ok: false, error: dockerError(buildx, 'docker buildx imagetools inspect failed') };
        }
        const buildxDigest = remoteDigestFromImagetoolsInspectOutput(buildx.stdout);
        if (buildxDigest) return { ok: true, digests: [buildxDigest], digest: buildxDigest };

        return { ok: false, error: 'remote manifest digest was not available from docker manifest inspect or docker buildx imagetools inspect' };
    } catch {
        return { ok: false, error: 'could not parse docker manifest inspect output' };
    }
}

/**
 * Async mirror of inspectImageFreshness. Every Docker call accepts the same
 * abort signal so setup can cancel local metadata and remote registry probes.
 */
export async function inspectImageFreshnessAsync(tag, { skipRemoteCheck = false, signal } = {}) {
    signal?.throwIfAborted();
    if (!await imagePresentLocallyAsync(tag, signal)) {
        return { status: 'missing', tag };
    }

    const localDigests = await localRepoDigestsAsync(tag, signal);
    if (!localDigests) {
        return { status: 'unknown', tag, error: 'local image metadata could not be inspected' };
    }

    if (skipRemoteCheck) {
        return { status: 'unknown', tag, localDigests, skipped: true, error: 'remote image check skipped' };
    }

    const pin = localDevelopmentPin(tag, localDigests);
    if (pin) return pin;

    if (localDigests.length === 0) {
        return { status: 'unknown', tag, localDigests, localOnly: true, error: 'local image has no registry digest; pull the tag to verify freshness' };
    }

    return classifyImageFreshness(tag, localDigests, await remoteManifestDigestAsync(tag, signal));
}

function cachedImageFreshness(cache, tag, opts) {
    if (!cache) return inspectImageFreshness(tag, opts);
    const key = `${opts.skipRemoteCheck ? 'skip' : 'remote'}\0${tag}`;
    if (!cache.has(key)) cache.set(key, inspectImageFreshness(tag, opts));
    return cache.get(key);
}

/** Pull a single non-agent service image if it is not already present locally or is stale. */
export function ensureServiceImage(cfg, service, onLog, { freshnessCache } = {}) {
    const tag = imageTagForService(cfg, service);
    if (!tag) return;
    const skipFreshness = skipRemoteImageCheck() || !isProprPublishedImage(cfg, tag);
    const freshness = cachedImageFreshness(freshnessCache, tag, { skipRemoteCheck: skipFreshness });
    if (freshness.status === 'current') return;
    if (freshness.status === 'unknown') {
        if (freshness.skipped) return;
        if (freshness.localOnly) {
            onLog?.(`  · ${tag} (local-only, pulling)`);
        } else {
            onLog?.(`  · ${tag} (local, freshness not verified: ${freshness.error})`);
            return;
        }
    } else {
        onLog?.(`  · pulling ${tag}`);
    }
    const res = docker(['pull', tag], { capture: true });
    if (res.status !== 0) {
        throw new Error(`Failed to pull ${tag}: ${(res.stderr || '').trim()}`);
    }
}

// ---------------------------------------------------------------------------
// service registry
// ---------------------------------------------------------------------------

export const CORE_SERVICES = ['redis', 'daemon', 'worker', 'indexing-worker', 'api'];
export const TOGGLE_SERVICES = ['ui', 'docs', 'tunnel'];
export const SERVICES = [...CORE_SERVICES, ...TOGGLE_SERVICES];
// The minimal profile replaces daemon/worker/indexing-worker/api/ui with one
// app container (src/allInOne.ts) whose API serves the UI on its own origin.
export const ALL_IN_ONE_SERVICE = 'all-in-one';
export const STACK_PROFILES = ['full', 'minimal'];
export const INDEXING_MODES = ['off', 'inline', 'separate'];
export const MINIMAL_CORE_SERVICES = ['redis', ALL_IN_ONE_SERVICE];
// Every service whose running container means "the stack is up", either profile.
const ANY_PROFILE_CORE_SERVICES = new Set([...CORE_SERVICES, ALL_IN_ONE_SERVICE]);
const DATABASE_SERVICES = new Set(['daemon', 'worker', 'indexing-worker', 'api', ALL_IN_ONE_SERVICE]);
// Retired containers are recognized for upgrades and database safety only.
// Their old Redis jobs are left inert: no current service consumes that queue.
const RETIRED_SERVICES = ['analysis-worker'];
const MANAGED_SERVICES = [...SERVICES, ALL_IN_ONE_SERVICE, ...RETIRED_SERVICES];
const DATABASE_CONTAINER_SERVICES = new Set([...DATABASE_SERVICES, ...RETIRED_SERVICES]);
// This value is intentionally module-private. A caller cannot opt a database
// service out of its migration gate by passing an option to startService();
// only startStack(), after its owner process exits successfully, can provide
// the handoff capability.
const MIGRATIONS_PREAPPLIED_HANDOFF = Symbol('migrations-preapplied-handoff');

/**
 * Core services the given profile starts, in dependency order. In the minimal
 * profile PROPR_INDEXING=separate keeps the indexing worker as its own
 * container next to the all-in-one process.
 */
export function coreServicesForProfile(cfg) {
    if (cfg.profile !== 'minimal') return [...CORE_SERVICES];
    return cfg.indexingMode === 'separate'
        ? ['redis', ALL_IN_ONE_SERVICE, 'indexing-worker']
        : [...MINIMAL_CORE_SERVICES];
}

/** Optional services this profile may start (the minimal profile has no UI container). */
function toggleServicesForProfile(cfg) {
    return cfg.profile === 'minimal' ? TOGGLE_SERVICES.filter((service) => service !== 'ui') : [...TOGGLE_SERVICES];
}

/** The container the tunnel sidecar shares a network namespace with. */
function apiServiceForProfile(cfg) {
    return cfg.profile === 'minimal' ? ALL_IN_ONE_SERVICE : 'api';
}

function imageTagForService(cfg, service) {
    if (service === 'redis') return cfg.images.redis;
    if (service === 'ui') return cfg.images.ui;
    if (service === 'docs') return cfg.images.docs;
    if (service === 'tunnel') return cfg.cloudflaredImage;
    // daemon/worker/indexing-worker/api all run the app image
    return cfg.images.app;
}

function packagedRuntimeModeError(cfg) {
    if (!cfg.nodeEnv || cfg.nodeEnv.trim().toLowerCase() === 'production') return null;
    return `The existing stack .env sets NODE_ENV=${cfg.nodeEnv}, but packaged ProPR services must run with NODE_ENV=production. `
        + 'This file may contain the old generated development default or an intentional user setting, so ProPR will not overwrite it silently. '
        + 'Review the setting, change NODE_ENV to production in the stack .env, then run `propr check` and start again. '
        + 'Source-development commands continue to support NODE_ENV=development outside the packaged launcher.';
}

function appBaseArgs(cfg, envFile = cfg.envFileLocal) {
    const runtimeModeError = packagedRuntimeModeError(cfg);
    if (runtimeModeError) throw new Error(runtimeModeError);
    return [
        // --env-file is resolved by the docker CLI (inside the launcher / on host).
        '--env-file', envFile,
        // Published images default to production, but make the launcher contract
        // explicit after --env-file so a missing value cannot regress it. A
        // conflicting existing value is rejected above rather than overwritten.
        '-e', 'NODE_ENV=production',
        // The published managed agent pin follows --env-file for the same reason.
        ...managedAgentEnvArgs(cfg),
        '-v', `${cfg.hostLogs}:/usr/src/app/logs`,
        '-v', `${cfg.hostData}:/usr/src/app/data`,
        '-v', '/var/run/docker.sock:/var/run/docker.sock',
        '-v', '/tmp/git-processor:/tmp/git-processor',
        '--add-host', 'host.docker.internal:host-gateway',
        '-e', `REDIS_HOST=${cfg.stack}-redis`,
        '-e', `PROPR_STACK=${cfg.stack}`,
        '-e', 'PROPR_CONTAINERIZED=1',
        // Every app container imports @propr/core's githubAuth, which needs the
        // GitHub App private key — so mount it for all of them when provided.
        ...githubKeyArgs(cfg),
    ];
}

function appSpec(cfg, command, extraArgs = [], envFile = cfg.envFileLocal) {
    return { image: cfg.images.app, args: [...appBaseArgs(cfg, envFile), ...extraArgs], command: ['node', ...command] };
}

function migrationSpec(cfg) {
    const runtimeModeError = packagedRuntimeModeError(cfg);
    if (runtimeModeError) throw new Error(runtimeModeError);
    return {
        image: cfg.images.app,
        // The migration command imports only the database connection module.
        // Keep its container equally narrow: the user-managed env file is
        // unavoidable because it supplies DB_FILENAME, but the owner needs no
        // app credentials, Docker access, repositories, Redis, tunnel state,
        // worktrees, or persistent log directory. These forced values follow
        // --env-file so stale user settings cannot change the packaged runtime
        // or opt this sole owner out of applying migrations.
        args: [
            '--env-file', cfg.envFileLocal,
            '-e', 'NODE_ENV=production',
            '-e', 'PROPR_CONTAINERIZED=1',
            '-e', 'PROPR_MIGRATIONS_PREAPPLIED=0',
            // Docker's --init reaps as PID 1, so the image's tini ENTRYPOINT
            // runs as its child. Registered as a subreaper it still reaps
            // grandchildren and no longer prints the "not running as PID 1"
            // warning ahead of the real migration error.
            '-e', 'TINI_SUBREAPER=1',
            '-v', `${cfg.hostData}:/usr/src/app/data`,
        ],
        command: ['node', 'dist/src/migrate.js'],
    };
}

function withMigrationPolicy(spec, service, migrationHandoff) {
    if (!DATABASE_SERVICES.has(service)) return spec;
    return {
        ...spec,
        // This override is deliberately after --env-file. The marker is a
        // launcher-internal handoff, never a trusted user configuration value.
        args: [
            ...spec.args,
            '-e', `PROPR_MIGRATIONS_PREAPPLIED=${migrationHandoff === MIGRATIONS_PREAPPLIED_HANDOFF ? '1' : '0'}`,
        ],
    };
}

// API listener, identity and browser-facing settings shared by the api
// service and the all-in-one container (which runs the same API in-process).
// Agent credential mounts differ between the two, so the caller supplies them
// at their historical position in the argument list.
function apiServiceArgs(cfg, identity, credentialArgs) {
    return [
        // Stable in-network DNS alias so the cloudflared sidecar (and the
        // Cloudflare Tunnel ingress config) can target a fixed
        // `http://api:4000` regardless of the stack prefix. Without it the
        // container is only reachable as `${stack}-api` (e.g. propr-api),
        // which would force a per-stack tunnel ingress config and break the
        // documented `http://api:4000` target. The alias is added
        // unconditionally (not only in tunnel mode): it is harmless for
        // tunnel-disabled local dev — each stack has its own network, so the
        // alias is scoped to that network and never collides — and keeping it
        // always-on avoids restarting the API just to enable the tunnel later.
        '--network-alias', 'api',
        '-p', `${cfg.apiPort}:4000`,
        '-v', `${cfg.envFileHost}:/usr/src/app/.env:ro`,
        '-v', '/tmp/pr-worktrees:/tmp/pr-worktrees',
        '--ulimit', 'nofile=65536:65536',
        ...vibePromptCacheArgs(cfg),
        ...managedCredentialArgs(cfg),
        ...credentialArgs,
        '-e', `API_PUBLIC_URL=${cfg.apiPublicUrl}`,
        '-e', `FRONTEND_URL=${cfg.frontendUrl}`,
        '-e', `GH_OAUTH_CALLBACK_URL=${cfg.ghOauthCallbackUrl}`,
        '-e', `SESSION_REDIS_HOST=${cfg.stack}-redis`,
        '-e', 'CONFIG_REPO_PATH=/tmp/config_repo',
        '-e', `PROPR_API_RATE_LIMIT_MAX=${cfg.apiRateLimitMax}`,
        '-e', `PROPR_API_RATE_LIMIT_WINDOW_MS=${cfg.apiRateLimitWindowMs}`,
        '-e', `PROPR_AUTH_RATE_LIMIT_MAX=${cfg.authRateLimitMax}`,
        '-e', `PROPR_AUTH_RATE_LIMIT_WINDOW_MS=${cfg.authRateLimitWindowMs}`,
        '-e', `PROPR_WEBHOOK_RATE_LIMIT_MAX=${cfg.webhookRateLimitMax}`,
        '-e', `PROPR_WEBHOOK_RATE_LIMIT_WINDOW_MS=${cfg.webhookRateLimitWindowMs}`,
        ...tunnelApiEnvArgs(cfg, identity),
        ...proxyTrustApiEnvArgs(cfg),
    ];
}

// Returns { image, args, command? } for a canonical service name.
export function buildServiceSpec(cfg, service) {
    switch (service) {
        case 'redis': {
            const args = ['-v', `${cfg.stack}-redis-data:/data`];
            if (cfg.redisExternalPort && cfg.redisExternalPort !== '0' && cfg.redisExternalPort !== 'none') {
                args.unshift('-p', `${cfg.redisExternalPort}:6379`);
            }
            return { image: cfg.images.redis, args };
        }
        case 'daemon':
            return appSpec(cfg, ['dist/src/daemon.js'], [
                ...(cfg.managedDiagnosticsEnabled && cfg.managedDiagnosticsInstanceValid ? [
                    ...managedCredentialArgs(cfg, true),
                    ...agentCredentialArgs(cfg, { readOnly: true }),
                ] : []),
                '-v', `${cfg.envFileHost}:/usr/src/app/.env:ro`,
                '-v', '/tmp/pr-worktrees:/tmp/pr-worktrees',
                '-e', 'STAGING_ENV_FILE=/usr/src/app/.env',
            ]);
        case 'worker':
            return appSpec(cfg, ['dist/src/worker.js'], [
                '-v', `${cfg.hostRepos}:/usr/src/app/repos`,
                '-v', '/tmp/claude-logs:/tmp/claude-logs',
                // Restricted agent networking: per-run egress proxy sockets that the
                // host Docker daemon bind-mounts into agent containers (HOST:HOST).
                '-v', '/tmp/propr-egress:/tmp/propr-egress',
                '--ulimit', 'nofile=65536:65536',
                // The worker validates the attachment base URL at startup
                // (validateAttachmentBaseUrlConfig); inject the computed value so a
                // .env without API_PUBLIC_URL/FRONTEND_URL doesn't crashloop it.
                '-e', `API_PUBLIC_URL=${cfg.apiPublicUrl}`,
                ...vibePromptCacheArgs(cfg),
                ...managedCredentialArgs(cfg),
                ...agentCredentialArgs(cfg, { opencodeDataReadWrite: true }),
            ]);
        case 'indexing-worker':
            return appSpec(cfg, ['dist/src/indexing_worker.js'], [
                '-v', '/tmp/claude-logs:/tmp/claude-logs',
                // Summarization containers follow the restricted network policy too.
                '-v', '/tmp/propr-egress:/tmp/propr-egress',
                '-e', `INDEXING_SCAN_INTERVAL_MS=${cfg.indexingScanInterval}`,
                '-e', `INDEXING_REINDEX_INTERVAL_MS=${cfg.indexingReindexInterval}`,
                ...managedCredentialArgs(cfg),
                ...agentCredentialArgs(cfg),
            ]);
        case 'api': {
            // Fails before apiIdentityEnv can create a scratch copy.
            const runtimeModeError = packagedRuntimeModeError(cfg);
            if (runtimeModeError) throw new Error(runtimeModeError);
            const identity = apiIdentityEnv(cfg);
            const spec = appSpec(cfg, ['dist/packages/api/server.js'], apiServiceArgs(cfg, identity, agentCredentialArgs(cfg)), identity.envFile);
            return identity.scratchDir ? { ...spec, scratchDir: identity.scratchDir } : spec;
        }
        case ALL_IN_ONE_SERVICE: {
            const runtimeModeError = packagedRuntimeModeError(cfg);
            if (runtimeModeError) throw new Error(runtimeModeError);
            const identity = apiIdentityEnv(cfg);
            // The union of the daemon, worker, indexing-worker and api mounts
            // and environment. Where they differ, the broadest need wins (the
            // worker's writable agent credentials and OpenCode data).
            const spec = appSpec(cfg, ['dist/src/allInOne.js'], [
                ...apiServiceArgs(cfg, identity, agentCredentialArgs(cfg, { opencodeDataReadWrite: true })),
                '-v', `${cfg.hostRepos}:/usr/src/app/repos`,
                '-v', '/tmp/claude-logs:/tmp/claude-logs',
                '-v', '/tmp/propr-egress:/tmp/propr-egress',
                '-e', 'STAGING_ENV_FILE=/usr/src/app/.env',
                '-e', `INDEXING_SCAN_INTERVAL_MS=${cfg.indexingScanInterval}`,
                '-e', `INDEXING_REINDEX_INTERVAL_MS=${cfg.indexingReindexInterval}`,
                '-e', `PROPR_INDEXING=${cfg.indexingMode}`,
                // Same-origin UI from the bundle shipped in the app image.
                '-e', 'PROPR_SERVE_UI=1',
                '-e', 'PROPR_SERVED_UI_API_URL=',
            ], identity.envFile);
            return identity.scratchDir ? { ...spec, scratchDir: identity.scratchDir } : spec;
        }
        case 'ui': {
            // The UI image's docker-entrypoint.sh rewrites public/config.js from
            // PROPR_UI_PUBLIC_API_URL so one prebuilt bundle can point at any
            // browser-visible API origin. A production UI container has no Vite
            // development proxy: leaving this unset makes /api requests hit the UI
            // server and its SPA fallback returns index.html. Prefer the managed
            // tunnel URL when present; otherwise inject API_PUBLIC_URL (localhost
            // by default, or the operator's explicit public API URL).
            const uiApiBaseUrl = cfg.uiPublicApiUrl || cfg.apiPublicUrl;
            const uiArgs = [
                '-p', `${cfg.uiPort}:5173`,
                '-e', `PROPR_UI_PUBLIC_API_URL=${uiApiBaseUrl}`,
            ];
            return { image: cfg.images.ui, args: uiArgs };
        }
        case 'docs':
            return { image: cfg.images.docs, args: ['-p', `${cfg.docsPort}:3000`] };
        case 'tunnel':
            // The tunnel sidecar cannot authenticate without a token. Callers via
            // the CLI validate this up front (validateEnv / `propr tunnel on`), but
            // make the invariant local so a direct buildServiceSpec/startService
            // call fails clearly instead of emitting a malformed `docker run`.
            if (!cfg.uiTunnelToken) {
                throw new Error('cannot build the tunnel service spec: PROPR_UI_TUNNEL_TOKEN is not set (the cloudflared sidecar needs a token to authenticate).');
            }
            // Optional Cloudflare Tunnel sidecar running the official cloudflared
            // image (its entrypoint is `cloudflared`). It dials out to Cloudflare's
            // edge, so no local ports are published.
            //
            // The spec's `tunnel --no-autoupdate run --token $PROPR_UI_TUNNEL_TOKEN`
            // contract is satisfied via the env var rather than the literal flag:
            // in cloudflared the `run` command's `--token` flag is bound to the
            // TUNNEL_TOKEN env var (urfave/cli `EnvVars: ["TUNNEL_TOKEN"]`), so
            // `tunnel run` reads TUNNEL_TOKEN natively and treats it exactly as if
            // `--token <value>` had been passed. This binding is present in the
            // pinned image (cloudflare/cloudflared:2024.12.2, see manifest.json) and
            // has been stable across cloudflared releases, so the sidecar starts
            // authenticated without the literal token ever appearing on argv.
            // We prefer the env var precisely to keep the token off the process argv
            // (otherwise visible to anyone via host `ps`/`docker top`, and to
            // unprivileged in-container tooling). It is still present in the
            // container's env, so a `docker inspect` by someone with Docker-daemon
            // access can read it — Docker access is already privileged. The token
            // is injected only here — no other container receives it.
            return {
                image: cfg.cloudflaredImage,
                args: ['-e', `TUNNEL_TOKEN=${cfg.uiTunnelToken}`],
                command: ['tunnel', '--no-autoupdate', 'run'],
                // Sharing the API network namespace makes cloudflared's socket
                // peer one of the API container's own addresses. The API can
                // therefore trust this exact path without trusting unrelated
                // containers or direct private-network clients.
                networkMode: `container:${cfg.stack}-${apiServiceForProfile(cfg)}`,
            };
        default:
            throw new Error(`unknown service: ${service}`);
    }
}

/**
 * Start a single service container (removing any stale instance first). Pulls
 * the service image if it is missing so toggles (`propr docs on`) work even when
 * the image was skipped at startup.
 */
export function startService(cfg, service, { onLog, pull = true, freshnessCache, migrationHandoff } = {}) {
    const name = `${cfg.stack}-${service}`;
    assertDatabaseServiceCanStart(cfg, service, migrationHandoff);
    if (pull) ensureServiceImage(cfg, service, onLog, { freshnessCache });
    const spec = withMigrationPolicy(buildServiceSpec(cfg, service), service, migrationHandoff);
    try {
        removeIfExists(cfg, name, onLog);
        const runArgs = [...spec.args, spec.image, ...(spec.command || [])];
        dockerRunDetached(cfg, name, service, runArgs, spec.networkMode);
    } finally {
        removeScratchDir(spec);
    }
    onLog?.(`  [ok] started ${name}`);
    return getServiceState(cfg, service);
}

/** Stop (and by default remove) a single service container. Throws if the stop fails. */
export function stopService(cfg, service, { remove = true, onLog } = {}) {
    const name = `${cfg.stack}-${service}`;
    if (!containerExists(cfg, name)) return;
    const stopped = docker(['stop', '-t', '10', name], { capture: true });
    if (stopped.status !== 0) {
        throw new Error(`Failed to stop ${name}: ${(stopped.stderr || '').trim()}`);
    }
    if (remove) {
        const removed = docker(['rm', name], { capture: true });
        if (removed.status !== 0) {
            throw new Error(`Stopped ${name} but failed to remove it: ${(removed.stderr || '').trim()}`);
        }
    }
    onLog?.(`  [ok] stopped ${name}`);
}

/**
 * Check if any core service container in the stack is currently running.
 * Useful for callers that want to detect an already-running stack and
 * prompt before restarting (e.g. `propr start`).
 */
export function isStackRunning(cfg) {
    if (isStackReplacementPending(cfg)) return false;
    const status = getStackStatus(cfg);
    return status.services.some((s) => ANY_PROFILE_CORE_SERVICES.has(s.service) && s.running);
}

/**
 * Services a stack start brings up for cfg.profile, in dependency order. The
 * minimal profile never starts the UI container: its API serves the UI.
 */
export function stackServicesToStart(cfg, { ui = true, docs = cfg.docsEnabled, tunnel = cfg.uiTunnelEnabled } = {}) {
    const toggles = toggleServicesForProfile(cfg);
    return [
        ...coreServicesForProfile(cfg),
        ...(ui && toggles.includes('ui') ? ['ui'] : []),
        ...(docs ? ['docs'] : []),
        ...(tunnel ? ['tunnel'] : []),
    ];
}

/**
 * Leftover containers of the other profile. Starting one profile removes them
 * first so a switch (full ⇄ minimal) can never run two control planes against
 * the same database and queues.
 */
function inactiveProfileServices(cfg) {
    const active = new Set([...coreServicesForProfile(cfg), ...toggleServicesForProfile(cfg)]);
    return [...ANY_PROFILE_CORE_SERVICES, 'ui'].filter((service) => !active.has(service));
}

/**
 * Start the full stack in dependency order. If a service fails to start, the
 * services started so far are stopped (best effort) before the error is
 * rethrown, so a failed startup doesn't leave a half-running stack behind.
 */
export function startStack(cfg, { ui = true, docs = cfg.docsEnabled, tunnel = cfg.uiTunnelEnabled, onLog } = {}) {
    if (isStackReplacementPending(cfg)) {
        throw new Error('Desktop-managed stack replacement was interrupted; re-run `propr setup` to resume it before starting the stack');
    }
    const toStart = stackServicesToStart(cfg, { ui, docs, tunnel });
    const started = [];
    const freshnessCache = new Map();
    try {
        for (const service of [...RETIRED_SERVICES, ...inactiveProfileServices(cfg)]) stopService(cfg, service, { onLog });
        runMigrationPhase(cfg, { onLog, freshnessCache });
        for (const service of toStart) {
            startService(cfg, service, {
                onLog,
                freshnessCache,
                // The one-shot phase above is the sole migration owner for a
                // full stack launch. Direct startService callers retain the
                // service's normal fail-closed migration gate.
                migrationHandoff: MIGRATIONS_PREAPPLIED_HANDOFF,
                // The migration phase already verified/pulled this exact app
                // image tag. Avoid repeating the freshness check for all four
                // app containers.
                pull: !DATABASE_SERVICES.has(service),
            });
            started.push(service);
        }
    } catch (err) {
        onLog?.(`  ! startup failed (${err.message}) — rolling back already-started services`);
        for (const service of started.reverse()) {
            try {
                stopService(cfg, service, { onLog });
            } catch (stopErr) {
                onLog?.(`  ! rollback: ${stopErr.message}`);
            }
        }
        throw err;
    }
    return getStackStatus(cfg);
}

function migrationDockerArgs(cfg) {
    const spec = migrationSpec(cfg);
    return [
        'run', '--rm', '--init', '--name', `${cfg.stack}-migrate`,
        '--network', cfg.network,
        '--label', `propr.stack=${cfg.stack}`,
        '--label', 'propr.service=migrate',
        ...spec.args,
        spec.image,
        ...spec.command,
    ];
}

const MIGRATION_FAILURE_DETAIL_MAX_CHARS = 500;
// Notices from Docker's --init or the image's tini entrypoint. A tini FATAL
// (for example a failed exec) is the actual failure and is kept.
const TINI_NOTICE_LINE = /^\[(?:WARN|INFO|DEBUG|TRACE)\s+tini\s+\(\d+\)\]/;
// Node prints an uncaught error as source location, caret, then `Error: ...`.
const ERROR_LINE = /^[A-Za-z]*Error\b/;

function boundedDetail(line) {
    return line.length > MIGRATION_FAILURE_DETAIL_MAX_CHARS ? `${line.slice(0, MIGRATION_FAILURE_DETAIL_MAX_CHARS)}…` : line;
}

// One bounded line naming the migration error, never the raw container output.
function migrationFailureDetail(res) {
    const outputs = [res.stderr, res.stdout].map((output) => (output || '').split('\n').map((line) => line.trim()).filter(Boolean));
    for (const lines of outputs) {
        const candidates = lines.filter((line) => !TINI_NOTICE_LINE.test(line));
        const detail = candidates.find((line) => ERROR_LINE.test(line)) ?? candidates[0];
        if (detail) return boundedDetail(detail);
    }
    const notice = outputs.flat()[0];
    return boundedDetail(notice || firstLine(res.error?.message || 'migration container exited unsuccessfully'));
}

function migrationFailure(res) {
    return new Error(`Database migration phase failed: ${migrationFailureDetail(res)}`);
}

function containerRunning(cfg, name) {
    const res = docker(['ps', '--filter', `name=^${name}$`, '--format', '{{.Names}}'], { capture: true });
    if (res.status !== 0) {
        throw new Error(`Cannot safely inspect ${name} before database migration: ${firstLine(res.stderr || res.error?.message || 'docker ps failed')}`);
    }
    return res.stdout.trim().split('\n').includes(name);
}

function runningDatabaseServiceNames(cfg) {
    return [...DATABASE_CONTAINER_SERVICES]
        .map((service) => `${cfg.stack}-${service}`)
        .filter((name) => containerRunning(cfg, name));
}

function assertNoLiveMigrationOwner(cfg, service) {
    if (!DATABASE_SERVICES.has(service)) return;
    const migrationName = `${cfg.stack}-migrate`;
    if (containerRunning(cfg, migrationName)) {
        throw new Error(`Refusing to start ${cfg.stack}-${service} while database migration owner ${migrationName} is running; the existing migration container was left untouched.`);
    }
}

function directDatabaseStartError(cfg, service, running) {
    return new Error(`Refusing to start ${cfg.stack}-${service} directly while database services are running (${running.join(', ')}). Restart the full stack instead (for the CLI, run \`propr start --restart\`); existing containers were left untouched.`);
}

function assertDatabaseServiceCanStart(cfg, service, migrationHandoff) {
    if (!DATABASE_SERVICES.has(service)) return;
    assertNoLiveMigrationOwner(cfg, service);
    if (migrationHandoff === MIGRATIONS_PREAPPLIED_HANDOFF) return;

    const running = runningDatabaseServiceNames(cfg);
    if (running.length > 0) throw directDatabaseStartError(cfg, service, running);
}

function assertMigrationCanStart(cfg) {
    const running = runningDatabaseServiceNames(cfg);
    if (running.length > 0) {
        throw new Error(`Refusing to run database migrations while database services are running (${running.join(', ')}). Stop the stack first (for the CLI, run \`propr stop\`) and retry; existing containers were left untouched.`);
    }

    const migrationName = `${cfg.stack}-migrate`;
    if (containerRunning(cfg, migrationName)) {
        throw new Error(`Database migration owner ${migrationName} is already running; it was left untouched. Wait for it to finish, inspect its logs, or stop it explicitly before retrying.`);
    }
}

function prepareMigrationOwner(cfg, onLog) {
    assertMigrationCanStart(cfg);
    const migrationName = `${cfg.stack}-migrate`;
    if (!containerExists(cfg, migrationName)) return;

    // Never use -f here. If the container became live after the check, Docker
    // must reject this removal rather than killing a real migration owner.
    onLog?.(`  · removing stopped migration container ${migrationName}`);
    const removed = docker(['rm', migrationName], { capture: true });
    if (removed.status !== 0) {
        throw new Error(`Could not safely remove stopped migration container ${migrationName}; it may have started and was left untouched: ${firstLine(removed.stderr || removed.error?.message || 'docker rm failed')}`);
    }
}

/** Run the sole schema-migration owner to completion before app services start. */
export function runMigrationPhase(cfg, { onLog, freshnessCache } = {}) {
    // Check before a potentially slow pull so an existing stack is rejected
    // without side effects, then check again immediately before ownership.
    assertMigrationCanStart(cfg);
    ensureServiceImage(cfg, 'daemon', onLog, { freshnessCache });
    prepareMigrationOwner(cfg, onLog);
    onLog?.('  · running database migrations');
    const res = docker(migrationDockerArgs(cfg), { capture: true });
    if (res.status !== 0) throw migrationFailure(res);
    onLog?.('  [ok] database migrations completed');
}

// ---------------------------------------------------------------------------
// async start path
//
// The synchronous startStack/startService/ensureNetwork above drive `propr
// start`, where all the work finishes before any live UI is rendered. The
// interactive `propr setup` wizard is different: an Ink TUI is on screen while
// the stack comes up, so a blocking spawnSync would freeze the spinner and
// swallow keystrokes for the many seconds a cold start can take. These async
// mirrors do the identical work through dockerAsync(), keeping the event loop
// free so the wizard keeps animating and streaming progress. Their logic is
// intentionally kept in lockstep with the synchronous versions above — change
// one, change the other.
// ---------------------------------------------------------------------------

async function containerExistsAsync(cfg, name, signal) {
    const res = await dockerAsync(['ps', '-a', '--filter', `name=^${name}$`, '--format', '{{.Names}}'], { signal });
    return res.stdout.trim() === name;
}

async function removeIfExistsAsync(cfg, name, onLog, signal) {
    if (await containerExistsAsync(cfg, name, signal)) {
        onLog?.(`  · removing stale ${name}`);
        await dockerAsync(['rm', '-f', name], { signal });
    }
}

async function containerRunningAsync(cfg, name, signal) {
    const res = await dockerAsync(['ps', '--filter', `name=^${name}$`, '--format', '{{.Names}}'], { signal });
    if (res.status !== 0) {
        throw new Error(`Cannot safely inspect ${name} before database migration: ${firstLine(res.stderr || res.error?.message || 'docker ps failed')}`);
    }
    return res.stdout.trim().split('\n').includes(name);
}

async function assertNoLiveMigrationOwnerAsync(cfg, service, signal) {
    if (!DATABASE_SERVICES.has(service)) return;
    const migrationName = `${cfg.stack}-migrate`;
    if (await containerRunningAsync(cfg, migrationName, signal)) {
        throw new Error(`Refusing to start ${cfg.stack}-${service} while database migration owner ${migrationName} is running; the existing migration container was left untouched.`);
    }
}

async function runningDatabaseServiceNamesAsync(cfg, signal) {
    const running = [];
    for (const service of DATABASE_CONTAINER_SERVICES) {
        const name = `${cfg.stack}-${service}`;
        if (await containerRunningAsync(cfg, name, signal)) running.push(name);
    }
    return running;
}

async function assertDatabaseServiceCanStartAsync(cfg, service, migrationHandoff, signal) {
    if (!DATABASE_SERVICES.has(service)) return;
    await assertNoLiveMigrationOwnerAsync(cfg, service, signal);
    if (migrationHandoff === MIGRATIONS_PREAPPLIED_HANDOFF) return;

    const running = await runningDatabaseServiceNamesAsync(cfg, signal);
    if (running.length > 0) throw directDatabaseStartError(cfg, service, running);
}

async function assertMigrationCanStartAsync(cfg, signal) {
    const running = await runningDatabaseServiceNamesAsync(cfg, signal);
    if (running.length > 0) {
        throw new Error(`Refusing to run database migrations while database services are running (${running.join(', ')}). Stop the stack first (for the CLI, run \`propr stop\`) and retry; existing containers were left untouched.`);
    }

    const migrationName = `${cfg.stack}-migrate`;
    if (await containerRunningAsync(cfg, migrationName, signal)) {
        throw new Error(`Database migration owner ${migrationName} is already running; it was left untouched. Wait for it to finish, inspect its logs, or stop it explicitly before retrying.`);
    }
}

async function prepareMigrationOwnerAsync(cfg, onLog, signal) {
    await assertMigrationCanStartAsync(cfg, signal);
    const migrationName = `${cfg.stack}-migrate`;
    if (!(await containerExistsAsync(cfg, migrationName, signal))) return;

    onLog?.(`  · removing stopped migration container ${migrationName}`);
    const removed = await dockerAsync(['rm', migrationName], { signal });
    if (removed.status !== 0) {
        throw new Error(`Could not safely remove stopped migration container ${migrationName}; it may have started and was left untouched: ${firstLine(removed.stderr || removed.error?.message || 'docker rm failed')}`);
    }
}

async function dockerRunDetachedAsync(cfg, name, service, args, networkMode = cfg.network, signal) {
    const full = [
        'run', '-d', '--init', '--name', name,
        '--network', networkMode, '--restart', 'unless-stopped',
        '--label', `propr.stack=${cfg.stack}`,
        '--label', `propr.service=${service}`,
        ...args,
    ];
    const res = await dockerAsync(full, { signal });
    if (res.status !== 0) {
        throw new Error(`Failed to start ${name}: ${res.stderr}`);
    }
}

/** Async mirror of ensureNetwork. */
export async function ensureNetworkAsync(cfg, onLog, signal) {
    const res = await dockerAsync(['network', 'inspect', cfg.network], { signal });
    if (res.status !== 0) {
        onLog?.(`creating network ${cfg.network}`);
        await dockerAsync(['network', 'create', cfg.network], { signal });
    }
}

/** Async, memoized image-freshness lookup mirroring cachedImageFreshness. */
async function cachedImageFreshnessAsync(cache, tag, opts) {
    if (!cache) return inspectImageFreshnessAsync(tag, opts);
    const key = `${opts.skipRemoteCheck ? 'skip' : 'remote'}\0${tag}`;
    if (!cache.has(key)) cache.set(key, await inspectImageFreshnessAsync(tag, opts));
    return cache.get(key);
}

/** Async mirror of ensureServiceImage — pulls a missing/stale image, awaited. */
async function ensureServiceImageAsync(cfg, service, onLog, { freshnessCache, signal } = {}) {
    const tag = imageTagForService(cfg, service);
    if (!tag) return;
    const skipFreshness = skipRemoteImageCheck() || !isProprPublishedImage(cfg, tag);
    const freshness = await cachedImageFreshnessAsync(freshnessCache, tag, { skipRemoteCheck: skipFreshness, signal });
    if (freshness.status === 'current') return;
    if (freshness.status === 'unknown') {
        if (freshness.skipped) return;
        if (freshness.localOnly) {
            onLog?.(`  · ${tag} (local-only, pulling)`);
        } else {
            onLog?.(`  · ${tag} (local, freshness not verified: ${freshness.error})`);
            return;
        }
    } else {
        onLog?.(`  · pulling ${tag}`);
    }
    const res = await dockerAsync(['pull', tag], { signal });
    if (res.status !== 0) {
        throw new Error(`Failed to pull ${tag}: ${(res.stderr || '').trim()}`);
    }
}

/** Async mirror of startService. */
export async function startServiceAsync(cfg, service, { onLog, pull = true, freshnessCache, migrationHandoff, signal } = {}) {
    const name = `${cfg.stack}-${service}`;
    await assertDatabaseServiceCanStartAsync(cfg, service, migrationHandoff, signal);
    if (pull) await ensureServiceImageAsync(cfg, service, onLog, { freshnessCache, signal });
    const spec = withMigrationPolicy(buildServiceSpec(cfg, service), service, migrationHandoff);
    try {
        await removeIfExistsAsync(cfg, name, onLog, signal);
        const runArgs = [...spec.args, spec.image, ...(spec.command || [])];
        await dockerRunDetachedAsync(cfg, name, service, runArgs, spec.networkMode, signal);
    } finally {
        removeScratchDir(spec);
    }
    onLog?.(`  [ok] started ${name}`);
    return getServiceStateAsync(cfg, service, signal);
}

/** Async mirror of stopService (used by startStackAsync's rollback). */
async function stopServiceAsync(cfg, service, { remove = true, onLog, signal } = {}) {
    const name = `${cfg.stack}-${service}`;
    if (!(await containerExistsAsync(cfg, name, signal))) return;
    const stopped = await dockerAsync(['stop', '-t', '10', name], { signal });
    if (stopped.status !== 0) {
        throw new Error(`Failed to stop ${name}: ${(stopped.stderr || '').trim()}`);
    }
    if (remove) {
        const removed = await dockerAsync(['rm', name], { signal });
        if (removed.status !== 0) {
            throw new Error(`Stopped ${name} but failed to remove it: ${(removed.stderr || '').trim()}`);
        }
    }
    onLog?.(`  [ok] stopped ${name}`);
}

/**
 * Async mirror of startStack — starts the full stack in dependency order
 * without blocking the event loop, rolling back already-started services on a
 * mid-startup failure (best effort) before rethrowing.
 */
export async function startStackAsync(cfg, { ui = true, docs = cfg.docsEnabled, tunnel = cfg.uiTunnelEnabled, onLog, signal } = {}) {
    if (isStackReplacementPending(cfg)) {
        onLog?.('  · resuming interrupted desktop-managed stack replacement');
        await replaceStackContainersAsync(cfg, { onLog, signal });
    }
    const toStart = stackServicesToStart(cfg, { ui, docs, tunnel });
    const started = [];
    const freshnessCache = new Map();
    try {
        for (const service of [...RETIRED_SERVICES, ...inactiveProfileServices(cfg)]) await stopServiceAsync(cfg, service, { onLog, signal });
        await runMigrationPhaseAsync(cfg, { onLog, freshnessCache, signal });
        for (const service of toStart) {
            await startServiceAsync(cfg, service, {
                onLog,
                freshnessCache,
                migrationHandoff: MIGRATIONS_PREAPPLIED_HANDOFF,
                pull: !DATABASE_SERVICES.has(service),
                signal,
            });
            started.push(service);
        }
    } catch (err) {
        if (signal?.aborted) throw err;
        onLog?.(`  ! startup failed (${err.message}) — rolling back already-started services`);
        for (const service of started.reverse()) {
            try {
                await stopServiceAsync(cfg, service, { onLog, signal });
            } catch (stopErr) {
                onLog?.(`  ! rollback: ${stopErr.message}`);
            }
        }
        throw err;
    }
    return getStackStatusAsync(cfg, signal);
}

/** Async mirror of runMigrationPhase for the interactive setup UI. */
export async function runMigrationPhaseAsync(cfg, { onLog, freshnessCache, signal } = {}) {
    await assertMigrationCanStartAsync(cfg, signal);
    await ensureServiceImageAsync(cfg, 'daemon', onLog, { freshnessCache, signal });
    await prepareMigrationOwnerAsync(cfg, onLog, signal);
    onLog?.('  · running database migrations');
    const res = await dockerAsync(migrationDockerArgs(cfg), { signal });
    if (res.status !== 0) throw migrationFailure(res);
    onLog?.('  [ok] database migrations completed');
}

/** Async mirror of getStackStatus. */
export async function getStackStatusAsync(cfg, signal) {
    const res = await dockerAsync(stackStatusPsArgs(cfg), { signal });
    return parseStackStatus(cfg, res.stdout);
}

/** Async mirror of getServiceState. */
async function getServiceStateAsync(cfg, service, signal) {
    return (await getStackStatusAsync(cfg, signal)).services.find((s) => s.service === service);
}

/** Async mirror of isStackRunning. */
export async function isStackRunningAsync(cfg, signal) {
    if (isStackReplacementPending(cfg)) return false;
    const status = await getStackStatusAsync(cfg, signal);
    return status.services.some((s) => ANY_PROFILE_CORE_SERVICES.has(s.service) && s.running);
}

/**
 * Resolve the root paths that prove a host-managed container belongs to this
 * exact stack root. A stack label is not sufficient: different roots can use
 * the same configured stack name.
 */
function replacementRootPaths(cfg) {
    if (!cfg?.validateHostPaths || !cfg.hostData || !cfg.hostLogs || !cfg.hostRepos || !cfg.envFileHost) {
        throw new Error('Refusing container replacement because the managed stack root is not fully resolved');
    }
    const data = resolve(cfg.hostData);
    const logs = resolve(cfg.hostLogs);
    const repos = resolve(cfg.hostRepos);
    const envFile = resolve(cfg.envFileHost);
    const roots = [dirname(data), dirname(logs), dirname(repos), dirname(envFile)];
    if (new Set(roots).size !== 1
        || data !== join(roots[0], 'data')
        || logs !== join(roots[0], 'logs')
        || repos !== join(roots[0], 'repos')
        || envFile !== join(roots[0], '.env')) {
        throw new Error('Refusing container replacement because the managed stack root paths do not agree');
    }
    return { root: roots[0], data, logs, repos, envFile };
}

const REPLACEMENT_MARKER_FILENAME = '.propr-stack-replacement.json';
const REPLACEMENT_MARKER_MODE = 0o600;

function replacementMarkerPath(cfg) {
    if (!cfg?.validateHostPaths) return undefined;
    return join(replacementRootPaths(cfg).root, REPLACEMENT_MARKER_FILENAME);
}

function validateReplacementMarker(cfg, marker) {
    if (!marker || typeof marker !== 'object' || Array.isArray(marker)
        || marker.schemaVersion !== 1 || marker.stack !== cfg.stack
        || !Array.isArray(marker.containers) || marker.containers.length === 0
        || marker.containers.length > MANAGED_SERVICES.length) {
        throw new Error(`Refusing to resume ${cfg.stack} container replacement because its recovery marker is invalid`);
    }
    const ids = new Set();
    const services = new Set();
    for (const container of marker.containers) {
        if (!container || typeof container !== 'object' || Array.isArray(container)
            || typeof container.id !== 'string' || !/^[a-f0-9]{64}$/.test(container.id)
            || typeof container.service !== 'string' || !MANAGED_SERVICES.includes(container.service)
            || container.name !== `${cfg.stack}-${container.service}`
            || ids.has(container.id) || services.has(container.service)) {
            throw new Error(`Refusing to resume ${cfg.stack} container replacement because its recovery marker is invalid`);
        }
        ids.add(container.id);
        services.add(container.service);
    }
    if (!marker.containers.some((container) => DATABASE_CONTAINER_SERVICES.has(container.service))) {
        throw new Error(`Refusing to resume ${cfg.stack} container replacement because its recovery marker is not root-bound`);
    }
    return marker;
}

function readReplacementMarker(cfg) {
    const path = replacementMarkerPath(cfg);
    if (!path || !existsSync(path)) return undefined;
    const metadata = lstatSync(path);
    if (!metadata.isFile() || metadata.isSymbolicLink()
        || (metadata.mode & 0o777) !== REPLACEMENT_MARKER_MODE
        || metadata.size > 64 * 1024) {
        throw new Error(`Refusing to resume ${cfg.stack} container replacement because its recovery marker is unsafe`);
    }
    try {
        return validateReplacementMarker(cfg, JSON.parse(readFileSync(path, 'utf8')));
    } catch (error) {
        if (error instanceof SyntaxError) {
            throw new Error(`Refusing to resume ${cfg.stack} container replacement because its recovery marker is invalid`);
        }
        throw error;
    }
}

function persistReplacementMarker(cfg, rootPaths, containers) {
    const path = join(rootPaths.root, REPLACEMENT_MARKER_FILENAME);
    const temporary = `${path}.${process.pid}.${Date.now()}.tmp`;
    try {
        writeFileSync(temporary, `${JSON.stringify({
            schemaVersion: 1,
            stack: cfg.stack,
            containers: containers.map(({ id, name, service }) => ({ id, name, service })),
        })}\n`, { encoding: 'utf8', mode: REPLACEMENT_MARKER_MODE, flag: 'wx' });
        chmodSync(temporary, REPLACEMENT_MARKER_MODE);
        renameSync(temporary, path);
    } finally {
        try { unlinkSync(temporary); } catch { /* rename or cleanup already removed it */ }
    }
}

function clearReplacementMarker(cfg) {
    const path = replacementMarkerPath(cfg);
    if (!path) return;
    try { unlinkSync(path); }
    catch (error) {
        if (error?.code !== 'ENOENT') throw error;
    }
}

/** Whether an earlier validated replacement must finish before startup. */
export function isStackReplacementPending(cfg) {
    return Boolean(readReplacementMarker(cfg));
}

const REPLACEMENT_INSPECT_FORMAT = '{{json .Id}}\t{{json .Name}}\t{{json .Config.Labels}}\t{{json .Mounts}}';

function parseReplacementInspection(stdout) {
    const fields = stdout.trim().split('\t');
    if (fields.length !== 4) return null;
    try {
        const [id, name, labels, mounts] = fields.map((field) => JSON.parse(field));
        if (typeof id !== 'string' || typeof name !== 'string'
            || !labels || typeof labels !== 'object' || Array.isArray(labels)
            || !Array.isArray(mounts)) return null;
        return { id, name, labels, mounts };
    } catch {
        return null;
    }
}

function hasReplacementMount(mounts, expected) {
    return mounts.some((mount) => mount && typeof mount === 'object'
        && mount.Type === expected.type
        && mount.Destination === expected.destination
        && (expected.source === undefined || resolve(String(mount.Source || '')) === expected.source)
        && (expected.name === undefined || mount.Name === expected.name));
}

function replacementMountsMatch(cfg, service, mounts, rootPaths) {
    if (service === 'redis') {
        return hasReplacementMount(mounts, {
            type: 'volume', destination: '/data', name: `${cfg.stack}-redis-data`,
        });
    }
    if (DATABASE_CONTAINER_SERVICES.has(service)) {
        if (!hasReplacementMount(mounts, {
            type: 'bind', source: rootPaths.data, destination: '/usr/src/app/data',
        }) || !hasReplacementMount(mounts, {
            type: 'bind', source: rootPaths.logs, destination: '/usr/src/app/logs',
        })) return false;
        if ((service === 'worker' || service === ALL_IN_ONE_SERVICE) && !hasReplacementMount(mounts, {
            type: 'bind', source: rootPaths.repos, destination: '/usr/src/app/repos',
        })) return false;
        if ((service === 'daemon' || service === 'api' || service === ALL_IN_ONE_SERVICE) && !hasReplacementMount(mounts, {
            type: 'bind', source: rootPaths.envFile, destination: '/usr/src/app/.env',
        })) return false;
        return true;
    }
    // The UI, docs, and tunnel service specifications own no mounts. Refuse a
    // same-labelled substitute that adds one instead of inferring ownership.
    return mounts.length === 0;
}

/**
 * Stop and remove only containers whose immutable IDs, canonical service
 * identity, and root mounts were all validated before the first mutation.
 * Bind-mounted data, credentials, logs, repositories, and the network are
 * deliberately retained so an aligned runtime can be started in place.
 */
export async function replaceStackContainersAsync(cfg, { onLog, signal } = {}) {
    signal?.throwIfAborted();
    const rootPaths = replacementRootPaths(cfg);
    const recovery = readReplacementMarker(cfg);
    const listed = await dockerAsync([
        'ps', '-a', '--no-trunc', '--filter', `label=propr.stack=${cfg.stack}`, '--format', '{{.ID}}',
    ], { signal });
    if (listed.status !== 0) {
        throw new Error(`Failed to list ${cfg.stack} containers: ${(listed.stderr || '').trim()}`);
    }
    const ids = listed.stdout.split('\n').map((id) => id.trim()).filter(Boolean);
    if (ids.length > MANAGED_SERVICES.length || new Set(ids).size !== ids.length
        || ids.some((id) => !/^[a-f0-9]{64}$/.test(id))) {
        throw new Error(`Refusing to replace ${cfg.stack} containers because the ownership target set is invalid`);
    }
    const validated = [];
    const services = new Set();
    let rootBoundServices = 0;
    const recoveryById = new Map((recovery?.containers ?? []).map((container) => [container.id, container]));
    for (const listedId of ids) {
        signal?.throwIfAborted();
        const inspected = await dockerAsync(['inspect', '--format', REPLACEMENT_INSPECT_FORMAT, listedId], { signal });
        const container = inspected.status === 0 ? parseReplacementInspection(inspected.stdout) : null;
        const service = container?.labels?.['propr.service'];
        if (!container
            || container.id !== listedId
            || container.name !== `/${cfg.stack}-${service}`
            || container.labels['propr.stack'] !== cfg.stack
            || typeof service !== 'string'
            || !MANAGED_SERVICES.includes(service)
            || services.has(service)
            || (recovery && (recoveryById.get(container.id)?.name !== container.name.slice(1)
                || recoveryById.get(container.id)?.service !== service))
            || !replacementMountsMatch(cfg, service, container.mounts, rootPaths)) {
            throw new Error(`Refusing to replace ${cfg.stack} containers because ownership metadata does not match the managed root and service set`);
        }
        services.add(service);
        if (DATABASE_CONTAINER_SERVICES.has(service)) rootBoundServices += 1;
        validated.push({ id: container.id, name: container.name.slice(1), service });
    }
    if (validated.length > 0 && rootBoundServices === 0) {
        throw new Error(`Refusing to replace ${cfg.stack} containers because no container proves ownership of the managed root`);
    }
    signal?.throwIfAborted();
    if (!recovery && validated.length > 0) persistReplacementMarker(cfg, rootPaths, validated);
    // Keep at least one root-bound service until optional containers are gone.
    // A retry can therefore re-prove this exact root even if interruption lands
    // between any two removals; the final root-bound removal leaves no target.
    const replacementOrder = validated.toSorted((left, right) =>
        Number(DATABASE_CONTAINER_SERVICES.has(left.service)) - Number(DATABASE_CONTAINER_SERVICES.has(right.service)));
    for (const container of replacementOrder) {
        const stopped = await dockerAsync(['stop', '-t', '10', container.id], { signal });
        if (stopped.status !== 0) {
            throw new Error(`Failed to stop ${container.name}: ${(stopped.stderr || '').trim()}`);
        }
        const removed = await dockerAsync(['rm', container.id], { signal });
        if (removed.status !== 0) {
            throw new Error(`Stopped ${container.name} but failed to remove it: ${(removed.stderr || '').trim()}`);
        }
        onLog?.(`  [ok] replaced ${container.name}`);
    }
    clearReplacementMarker(cfg);
}

/**
 * Stop every container belonging to this stack, discovered by the stack label.
 * Returns `{ failed }` listing containers that could not be stopped/removed so
 * callers can surface partial failures.
 */
export function stopStack(cfg, { remove = true, removeNetwork = false, onLog } = {}) {
    const res = docker(['ps', '-a', '--filter', `label=propr.stack=${cfg.stack}`, '--format', '{{.Names}}'], { capture: true });
    const names = new Set(res.stdout.split('\n').map((s) => s.trim()).filter(Boolean));

    const failed = [];
    for (const name of names) {
        // docker() with capture never throws — check the exit status explicitly so
        // a failed stop is reported instead of being logged as "[ok] stopped".
        const stopped = docker(['stop', '-t', '10', name], { capture: true });
        if (stopped.status !== 0) {
            failed.push(name);
            onLog?.(`  ! failed to stop ${name}: ${(stopped.stderr || '').trim()}`);
            continue;
        }
        if (remove) {
            const removed = docker(['rm', name], { capture: true });
            if (removed.status !== 0) {
                failed.push(name);
                onLog?.(`  ! stopped ${name} but failed to remove it: ${(removed.stderr || '').trim()}`);
                continue;
            }
        }
        onLog?.(`  [ok] stopped ${name}`);
    }

    if (removeNetwork) {
        const removedNet = docker(['network', 'rm', cfg.network], { capture: true });
        // Non-zero is not fatal — the network may not exist or may still be in use.
        if (removedNet.status === 0) {
            onLog?.(`  [ok] removed network ${cfg.network}`);
        }
    }

    return { failed };
}

// ---------------------------------------------------------------------------
// status
// ---------------------------------------------------------------------------

/** Parse the `docker ps` table into per-service stack status (shared by sync/async). */
export function parseStackStatus(cfg, stdout) {
    const expectedNames = new Set(MANAGED_SERVICES.map((service) => `${cfg.stack}-${service}`));
    const byName = new Map();
    for (const line of stdout.split('\n').filter(Boolean)) {
        const [name, state, status, ports] = line.split('\t');
        if (expectedNames.has(name)) byName.set(name, { state, status, ports: ports || '' });
    }

    // The configured profile's services, plus any other managed container that
    // still exists (retired services on an upgraded stack, or the other
    // profile's containers after a profile switch).
    const profileServices = [...coreServicesForProfile(cfg), ...toggleServicesForProfile(cfg)];
    const extraServices = [...SERVICES, ALL_IN_ONE_SERVICE, ...RETIRED_SERVICES]
        .filter((service) => !profileServices.includes(service) && byName.has(`${cfg.stack}-${service}`));
    const visibleServices = [...profileServices, ...extraServices];
    const services = visibleServices.map((service) => {
        const name = `${cfg.stack}-${service}`;
        const found = byName.get(name);
        return {
            name,
            service,
            exists: Boolean(found),
            running: found ? found.state === 'running' : false,
            state: found ? found.state : 'absent',
            status: found ? found.status : 'not created',
            ports: found ? found.ports : '',
        };
    });

    // The stack is "running" only when a core service is up. A lone optional
    // sidecar (e.g. an orphaned propr-tunnel left over after the core stack
    // stopped) must not mask the unusable state — otherwise `propr status`
    // would skip "Stack is not running" while the API is actually down.
    const anyRunning = services.some((s) => ANY_PROFILE_CORE_SERVICES.has(s.service) && s.running);
    return { stack: cfg.stack, network: cfg.network, running: anyRunning, services };
}

const STACK_STATUS_MAX_BYTES = 64 * 1024;

function stackStatusPsArgs(cfg) {
    // `cfg.stack` has already passed the Docker-name validation before Connect
    // reaches this boundary. Keep the label expression in one argv element so
    // neither a shell nor Docker's fuzzy name matching can broaden discovery.
    if (typeof cfg?.stack !== 'string' || cfg.stack.length > 128 || !/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(cfg.stack)) {
        throw new Error('Docker stack status scope is invalid');
    }
    return [
        'ps',
        '-a',
        '--filter',
        `label=propr.stack=${cfg.stack}`,
        '--format',
        '{{.Names}}\t{{.State}}\t{{.Status}}\t{{.Ports}}',
    ];
}

/**
 * Run and strictly validate one bounded Docker status inspection. The command
 * result is retained so callers can distinguish an absent service (a successful
 * empty inspection) from a missing binary, daemon error, timeout, signal, or
 * truncated/malformed output.
 */
export function inspectStackStatus(cfg, { timeout, env } = {}) {
    let args;
    try {
        args = stackStatusPsArgs(cfg);
    } catch (error) {
        return { result: { status: null, stdout: '', stderr: '', error } };
    }
    const result = docker(args, {
        capture: true,
        timeout,
        env,
        maxBuffer: STACK_STATUS_MAX_BYTES,
    });
    if (result.status !== 0 || result.error || result.signal || typeof result.stdout !== 'string') {
        return { result };
    }

    const expectedNames = new Set(MANAGED_SERVICES.map((service) => `${cfg.stack}-${service}`));
    const seenExpectedNames = new Set();
    const validStates = new Set(['created', 'running', 'paused', 'restarting', 'removing', 'exited', 'dead']);
    for (const line of result.stdout.split('\n')) {
        if (line === '') continue;
        const fields = line.endsWith('\r') ? line.slice(0, -1).split('\t') : line.split('\t');
        if (fields.length !== 4) return { result };
        const [name, state, status] = fields;
        if (!/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(name) || !validStates.has(state) || status.length === 0) {
            return { result };
        }
        // The daemon-side label filter is a scope reduction, not an authority
        // assertion. Every row returned for the target label must still be one
        // of this stack's canonical service containers, exactly once.
        if (!expectedNames.has(name) || seenExpectedNames.has(name)) return { result };
        seenExpectedNames.add(name);
    }
    return { result, status: parseStackStatus(cfg, result.stdout) };
}

/** Per-service state for the whole stack, discovered by canonical container name. */
export function getStackStatus(cfg, { timeout } = {}) {
    const res = docker(stackStatusPsArgs(cfg), { capture: true, timeout });
    return parseStackStatus(cfg, res.stdout);
}

export function getServiceState(cfg, service, opts) {
    return getStackStatus(cfg, opts).services.find((s) => s.service === service);
}

// Best-effort GET <publicApiUrl>/api/status behind a hard timeout. propr-routing
// only forwards /api/* and /socket.io/* on the proxy host, so the old root
// /health path is no longer reachable through the tunnel — /api/status is the
// public liveness endpoint. Resolves true when the API answers: a 2xx (status
// payload) or an auth-expected 401/403 both prove the proxy reaches the API.
// Resolves false on any other status / network error / timeout. Never throws:
// tunnel reachability is a diagnostic, not a gate, so a slow or down proxy must
// not fail `propr status`.
// True for a well-formed http(s) URL. Used to skip probing/advertising a
// malformed PROPR_UI_PUBLIC_API_URL (validateEnv flags it, but a programmatic
// caller may have skipped validation).
function isValidHttpUrl(value) {
    try {
        const { protocol } = new URL(value);
        return protocol === 'http:' || protocol === 'https:';
    } catch {
        return false;
    }
}

function isLocalhostHttpUrl(value) {
    try {
        const { protocol, hostname } = new URL(value);
        return (
            (protocol === 'http:' || protocol === 'https:')
            && (hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1' || hostname === '[::1]')
        );
    } catch {
        return false;
    }
}

async function probeTunnelReachable(publicApiUrl, timeoutMs = 3000) {
    const { apiStatus } = proprTunnelEndpoints(publicApiUrl);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        // `redirect: 'manual'` so a redirect is treated as the proxy's own
        // response rather than transparently followed off-host — matching the
        // probe in `propr tunnel verify` (tunnelCommand.ts) so the two agree.
        const res = await fetch(apiStatus, { signal: controller.signal, redirect: 'manual' });
        // 2xx means the API answered; 401/403 means it answered but wants auth —
        // either way the tunnel forwarded the request to the API behind it.
        return res.ok || res.status === 401 || res.status === 403;
    } catch {
        return false;
    } finally {
        clearTimeout(timer);
    }
}

/**
 * Tunnel diagnostics for `propr status`. The Cloudflare tunnel is a local
 * managed service, so its health belongs in local status:
 *   - enabled:      tunnel turned on by resolved config (token present or the
 *                   explicit PROPR_UI_TUNNEL_ENABLED flag)
 *   - configured:   a tunnel token is present
 *   - running:      the cloudflared sidecar container is running
 *   - publicApiUrl: the expected public proxy URL (null when not derivable)
 *   - reachable:    best-effort <publicApiUrl>/api/status probe — true/false when
 *                   a URL is known, null when there is nothing to probe
 *
 * Pass a precomputed stack status to reuse a single `docker ps`.
 */
export async function getTunnelStatus(cfg, stackStatus) {
    const status = stackStatus ?? await getStackStatusAsync(cfg);
    const tunnel = status.services.find((s) => s.service === 'tunnel');
    const tunnelRunning = Boolean(tunnel && tunnel.running);
    const publicApiUrl = cfg.uiPublicApiUrl ?? null;
    // Only spend up to ~3s on the external probe when the tunnel is enabled, the
    // cloudflared sidecar is actually running, and the public URL is a well-formed
    // http(s) URL. Probing a configured-but-stopped tunnel can only ever fail (the
    // sidecar that routes the request is down), so skipping it avoids adding the
    // timeout to every `propr status` in the common "enabled but stopped" case.
    const reachable = (cfg.uiTunnelEnabled && tunnelRunning && publicApiUrl && isValidHttpUrl(publicApiUrl))
        ? await probeTunnelReachable(publicApiUrl)
        : null;
    return {
        enabled: Boolean(cfg.uiTunnelEnabled),
        configured: Boolean(cfg.uiTunnelToken),
        running: tunnelRunning,
        publicApiUrl,
        reachable,
    };
}

/** Spawn `docker logs` for a service. Returns the ChildProcess. */
export function getServiceLogs(cfg, service, { follow = false, tail = 'all', stdio = 'inherit' } = {}) {
    const args = ['logs'];
    if (follow) args.push('-f');
    args.push('--tail', String(tail), `${cfg.stack}-${service}`);
    return spawn('docker', args, { stdio, env: dockerExecutionEnvironment() });
}

// ---------------------------------------------------------------------------
// validation + image pull (startup)
// ---------------------------------------------------------------------------

/**
 * Validate that required host paths and vibe settings are coherent. Returns a
 * result object (the caller decides whether to abort) — no process.exit here.
 */
export function validateEnv(cfg) {
    const errors = [];
    const warnings = [];

    if (cfg.managedDiagnosticsEnabled && !cfg.managedDiagnosticsInstanceValid) {
        errors.push('PROPR_MANAGED_LOGS=1 requires a valid PROPR_INSTANCE_ID diagnostic binding');
    }

    const runtimeModeError = packagedRuntimeModeError(cfg);
    if (runtimeModeError) errors.push(runtimeModeError);

    if (cfg.profile !== undefined && !STACK_PROFILES.includes(cfg.profile)) {
        errors.push(`PROPR_PROFILE ("${cfg.profile}") must be one of: ${STACK_PROFILES.join(', ')}. Use \`full\` (the default multi-container stack) or \`minimal\` (redis + one all-in-one app container that also serves the UI).`);
    }
    if (cfg.indexingMode !== undefined && !INDEXING_MODES.includes(cfg.indexingMode)) {
        errors.push(`PROPR_INDEXING ("${cfg.indexingMode}") must be one of: ${INDEXING_MODES.join(', ')}.`);
    }

    const vapidError = validateVapidConfiguration(cfg);
    if (vapidError) errors.push(vapidError);

    // Docker name constraint — the stack name is embedded in container, volume
    // and network names, so reject it early instead of failing mid-startup.
    const dockerNamePattern = /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/;
    if (!dockerNamePattern.test(cfg.stack)) {
        errors.push(`PROPR_STACK ("${cfg.stack}") is not a valid Docker name — use letters, digits, '_', '.' or '-', starting with a letter or digit.`);
    }
    if (!dockerNamePattern.test(cfg.network)) {
        errors.push(`PROPR_NETWORK ("${cfg.network}") is not a valid Docker network name — use letters, digits, '_', '.' or '-', starting with a letter or digit.`);
    }

    // `uniquelocal` is intentionally broad: proxy-addr expands it to every
    // private/link-local range. It is safe for the documented host-nginx path
    // only because Docker publishes the API on host loopback, leaving the host
    // bridge gateway as the sole reachable private peer. Refuse combinations
    // that would expose this trust boundary to LAN or unrelated Docker peers.
    const trustedProxyPeers = String(cfg.trustedProxyPeers ?? '')
        .split(',')
        .map((peer) => peer.trim().toLowerCase())
        .filter(Boolean);
    const apiIsLoopbackBound = /^(?:127\.0\.0\.1|\[::1\]):\d+$/.test(String(cfg.apiPort ?? '').trim());
    if (trustedProxyPeers.includes('uniquelocal') && !apiIsLoopbackBound) {
        errors.push(
            'PROPR_TRUSTED_PROXY_PEERS=uniquelocal requires API_PORT to be bound to host loopback '
            + '(for example, API_PORT=127.0.0.1:4000); otherwise private peers can spoof forwarded client addresses.'
        );
    }

    if (!cfg.envFileHost) errors.push('env file path is not set (PROPR_ENV_FILE / <root>/.env)');
    if (!cfg.hostData) errors.push('data dir is not set (PROPR_DATA_DIR)');
    if (!cfg.hostLogs) errors.push('logs dir is not set (PROPR_LOGS_DIR)');
    if (!cfg.hostRepos) errors.push('repos dir is not set (PROPR_REPOS_DIR)');
    if (cfg.managedCredentialsDir) {
        const invalidManagedCredentials = validateDockerBindPath(
            'PROPR_MANAGED_CREDENTIALS_DIR',
            cfg.managedCredentialsDir,
        );
        if (invalidManagedCredentials) errors.push(invalidManagedCredentials);
    }
    if (cfg.validateHostPaths) {
        for (const [name, path] of [
            ['PROPR_DATA_DIR', cfg.hostData],
            ['PROPR_LOGS_DIR', cfg.hostLogs],
            ['PROPR_REPOS_DIR', cfg.hostRepos],
        ]) {
            if (path && !isDirectory(path)) {
                errors.push(`${name} (${path}) is not an existing directory. Run \`propr init stack\` to create the stack directories.`);
            }
        }
    }
    if (cfg.envFileLocal && !isReadableFile(cfg.envFileLocal)) {
        errors.push(`cannot read the env file at ${cfg.envFileLocal}`);
    }
    if (cfg.proprInstanceId && !isValidProprInstanceId(cfg.proprInstanceId)) {
        errors.push(`PROPR_INSTANCE_ID ("${cfg.proprInstanceId}") is not a valid DNS label. Use 1–63 letters/digits/hyphens with no leading or trailing hyphen, or unset PROPR_INSTANCE_ID and use a valid PROPR_UI_PUBLIC_API_URL.`);
    }

    if (cfg.piConfigPath && !cfg.hostPiDir) {
        errors.push(
            'PI_CONFIG_PATH is set but HOST_PI_DIR is not. Set HOST_PI_DIR to the host path of your Pi agent directory (usually ~/.pi/agent).'
        );
    }
    if (cfg.vibeConfigPath && !cfg.hostVibeDir) {
        errors.push(
            'VIBE_CONFIG_PATH is set but HOST_VIBE_DIR is not. Set HOST_VIBE_DIR to the host path of your .vibe directory.'
        );
    }
    const vibeEnabled = Boolean(cfg.hostVibeDir || cfg.mistralApiKey);
    if (vibeEnabled || cfg.hostVibePromptCacheDir) {
        // Only validate the host path when it is actually set — a missing value is
        // already reported above, so this avoids a misleading second "must be an
        // absolute path" error for the same root cause.
        const invalid = (cfg.hostVibePromptCacheDir
                ? validateDockerBindPath('HOST_VIBE_PROMPT_CACHE_DIR', cfg.hostVibePromptCacheDir)
                : null)
            || validateDockerBindPath('VIBE_PROMPT_CACHE_DIR', cfg.vibePromptCacheDir, { containerPath: true });
        if (invalid) {
            errors.push(invalid);
        } else if (cfg.hostVibePromptCacheDir && cfg.validateHostPaths) {
            if (!existsSync(cfg.hostVibePromptCacheDir)) {
                // A missing prompt cache is trivially recoverable — `propr init
                // stack`, `propr start`, or Docker's bind-mount setup will create
                // it — so only fail when its parent location is not writable and
                // it therefore cannot be created.
                const parent = dirname(cfg.hostVibePromptCacheDir);
                let creatable = false;
                try { accessSync(parent, fsConstants.W_OK); creatable = true; } catch { /* parent not writable */ }
                if (!creatable) {
                    errors.push(`HOST_VIBE_PROMPT_CACHE_DIR (${cfg.hostVibePromptCacheDir}) does not exist and ${parent} is not writable. Create it manually: mkdir -p ${shellQuote(cfg.hostVibePromptCacheDir)}`);
                }
            } else {
                try {
                    accessSync(cfg.hostVibePromptCacheDir, fsConstants.W_OK);
                } catch {
                    // Usually means a previous run let Docker auto-create the dir
                    // as root on first bind-mount. Reclaim ownership or remove it
                    // (it is a regenerable cache) so the user can write to it again.
                    errors.push(`HOST_VIBE_PROMPT_CACHE_DIR (${cfg.hostVibePromptCacheDir}) is not writable. It is likely owned by root from a previous run; reclaim it with \`sudo chown -R $(id -u):$(id -g) ${shellQuote(cfg.hostVibePromptCacheDir)}\` or remove it (it is a regenerable cache) with \`sudo rm -rf ${shellQuote(cfg.hostVibePromptCacheDir)}\`.`);
                }
            }
        }
    }

    const credentialDirs = [
        ['HOST_CLAUDE_DIR', cfg.hostClaudeDir],
        ['HOST_CODEX_DIR', cfg.hostCodexDir],
        ['HOST_ANTIGRAVITY_DIR', cfg.hostAntigravityDir],
        ['HOST_OPENCODE_XDG_DIR', cfg.hostOpencodeXdgDir],
        ['HOST_OPENCODE_DATA_DIR', cfg.hostOpencodeDataDir],
        ['HOST_VIBE_DIR', cfg.hostVibeDir],
        ['HOST_GROK_DIR', cfg.hostGrokDir],
        ['HOST_PI_DIR', cfg.hostPiDir],
    ];
    const invalidCredential = credentialDirs
        .map(([name, value]) => (value ? validateDockerBindPath(name, value) : null))
        .find(Boolean);
    if (invalidCredential) errors.push(invalidCredential);

    if (cfg.hostClaudeJsonExplicit && cfg.hostClaudeJson) {
        const invalidClaudeJson = validateDockerBindPath('HOST_CLAUDE_JSON', cfg.hostClaudeJson);
        if (invalidClaudeJson) {
            errors.push(invalidClaudeJson);
        } else if (cfg.validateHostPaths && !isReadableFile(cfg.hostClaudeJson)) {
            errors.push(`HOST_CLAUDE_JSON (${cfg.hostClaudeJson}) is not a file. Point it at the .claude.json written by \`claude\` login on this host, or unset it.`);
        }
    }

    if (cfg.hostGhPrivateKey) {
        const invalidKeyPath = validateDockerBindPath('HOST_GH_PRIVATE_KEY', cfg.hostGhPrivateKey);
        if (invalidKeyPath) {
            errors.push(invalidKeyPath);
        } else if (cfg.validateHostPaths && !isReadableFile(cfg.hostGhPrivateKey)) {
            errors.push(`HOST_GH_PRIVATE_KEY (${cfg.hostGhPrivateKey}) is not a readable file.`);
        }
    }

    // The tunnel sidecar cannot authenticate without a token. uiTunnelEnabled is
    // true whenever a token is present, so this only trips when the tunnel was
    // turned on without a token — either via PROPR_UI_TUNNEL_ENABLED=true or a
    // persisted `propr tunnel on` override.
    if (cfg.uiTunnelEnabled && !cfg.uiTunnelToken) {
        errors.push('The UI tunnel is enabled (via PROPR_UI_TUNNEL_ENABLED=true or `propr tunnel on`) but PROPR_UI_TUNNEL_TOKEN is not set. Set PROPR_UI_TUNNEL_TOKEN to your Cloudflare Tunnel token, or disable the tunnel with `propr tunnel off` (or by unsetting PROPR_UI_TUNNEL_ENABLED).');
    }

    // Tunnel enabled but no public URL is known (cfg.uiPublicApiUrl is the
    // explicit PROPR_UI_PUBLIC_API_URL or the id-derived one, so this only trips
    // when neither yields a value — a missing or non-DNS-label instance id with no
    // explicit override). The stack would then be inconsistent: frontendUrl=
    // https://app.propr.dev but apiPublicUrl falls back to localhost, so cloudflared
    // starts while the hosted UI has no endpoint to reach. `propr start` enables the
    // tunnel from PROPR_UI_TUNNEL_TOKEN alone, bypassing the stricter `propr tunnel
    // on` guard (TunnelPublicUrlMissingError), so this is a hard error here — fail
    // startup rather than bring up a broken tunnel-mode stack.
    if (cfg.uiTunnelEnabled && !cfg.uiPublicApiUrl) {
        errors.push(
            cfg.proprInstanceId
                ? `PROPR_INSTANCE_ID ("${cfg.proprInstanceId}") is not a valid DNS label, so no https://t-<id>.propr.dev URL can be derived. The tunnel would start while the API advertises its localhost URL and the frontend points at the hosted UI, leaving the hosted UI with no endpoint to reach. Set a valid instance id (1–63 letters/digits/hyphens, no leading/trailing hyphen) or an explicit PROPR_UI_PUBLIC_API_URL.`
                : 'The UI tunnel is enabled but neither PROPR_INSTANCE_ID nor PROPR_UI_PUBLIC_API_URL is set, so no public proxy URL can be derived. The tunnel would start while the API advertises its localhost URL, leaving the hosted UI with no endpoint to reach. Set PROPR_INSTANCE_ID (preferred) or an explicit PROPR_UI_PUBLIC_API_URL.'
        );
    }

    // Validate an explicit PROPR_UI_PUBLIC_API_URL. A derived public URL is always
    // well-formed, so a bad value here can only come from an explicit override.
    //
    // A malformed value is ALWAYS a hard error, regardless of tunnel state: the
    // launcher injects PROPR_UI_PUBLIC_API_URL into the UI container whenever it is
    // set (buildServiceSpec('ui')), and docker-entrypoint.sh writes it into
    // config.js as the browser's API base URL. So even with the tunnel disabled a
    // bad value is NOT inert — it breaks the UI's API calls in local/self-hosted
    // mode. Validate it consistently wherever it will be injected.
    //
    // The hosted-proxy-host requirement is narrower and stays tunnel-only: when the
    // tunnel is ENABLED the value is advertised to the API/worker, probed by
    // getTunnelStatus()/verify, and must point at a hosted proxy host because
    // propr-routing only forwards /api/* and /socket.io/* on
    // https://t-<id>.propr.dev — so a non-proxy URL would start an unroutable
    // tunnel stack (matching the routing rule and the `propr tunnel on` guard). With
    // the tunnel off, any valid http(s) origin the UI should call is legitimate, so
    // only the well-formedness check applies.
    if (cfg.uiPublicApiUrl) {
        let parsed;
        try { parsed = new URL(cfg.uiPublicApiUrl); } catch { /* invalid below */ }
        if (!parsed || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')) {
            errors.push(`PROPR_UI_PUBLIC_API_URL ("${cfg.uiPublicApiUrl}") is not a valid http(s) URL. It is injected into the UI container (config.js) as the browser's API base URL even when the tunnel is off, so a malformed value breaks the UI. Use a full URL such as https://t-abc123.propr.dev.`);
        } else if (cfg.uiTunnelEnabled && !isProprProxyUrl(cfg.uiPublicApiUrl)) {
            errors.push(`PROPR_UI_PUBLIC_API_URL ("${cfg.uiPublicApiUrl}") is not a hosted proxy URL (https://${PROPR_UI_PROXY_LABEL_PREFIX}<id>.${PROPR_UI_PROXY_SUFFIX}). The tunnel only routes /api/* and /socket.io/* on ${PROPR_UI_PROXY_SUFFIX} hosts, so the hosted UI would be unable to reach this stack. Set PROPR_INSTANCE_ID or a bare https://${PROPR_UI_PROXY_LABEL_PREFIX}<id>.${PROPR_UI_PROXY_SUFFIX} origin (no path/query/fragment — the /api and /socket.io paths are appended automatically).`);
        }
    }

    // Existing local stacks commonly have explicit localhost API/UI URLs in
    // their .env. Explicit values win during resolution, so without this guard
    // enabling a tunnel can still launch a stack that advertises localhost to the
    // API/worker or permits only localhost as the frontend origin. That breaks
    // hosted app.propr.dev CORS, cookies, and public links even though the
    // cloudflared sidecar itself starts successfully.
    if (cfg.uiTunnelEnabled && isLocalhostHttpUrl(cfg.apiPublicUrl)) {
        errors.push(`API_PUBLIC_URL ("${cfg.apiPublicUrl}") still points at localhost while the UI tunnel is enabled. In tunnel mode the API must advertise the hosted proxy URL (for example https://${PROPR_UI_PROXY_LABEL_PREFIX}<id>.${PROPR_UI_PROXY_SUFFIX}) so app.propr.dev can reach this stack. Remove the explicit API_PUBLIC_URL or set it to the hosted proxy URL.`);
    }
    if (cfg.uiTunnelEnabled && isLocalhostHttpUrl(cfg.frontendUrl)) {
        errors.push(`FRONTEND_URL ("${cfg.frontendUrl}") still points at localhost while the UI tunnel is enabled. In tunnel mode FRONTEND_URL must be ${DEFAULT_PROPR_UI_ORIGIN} so CORS and redirects allow the hosted UI. Remove the explicit FRONTEND_URL or set it to ${DEFAULT_PROPR_UI_ORIGIN}.`);
    }

    // In tunnel mode GH_OAUTH_CALLBACK_URL is derived from the public proxy URL
    // when unset. An explicit localhost callback still wins, but it is a common
    // broken-OAuth setup: GitHub redirects the browser to a localhost URL the
    // hosted UI cannot reach. Warn so the operator updates it (and the GitHub App
    // config) to the public proxy callback.
    if (cfg.uiTunnelEnabled && /^https?:\/\/(localhost|127\.0\.0\.1)\b/i.test(cfg.ghOauthCallbackUrl)) {
        warnings.push(`GH_OAUTH_CALLBACK_URL ("${cfg.ghOauthCallbackUrl}") still points at localhost while the UI tunnel is enabled. Hosted login will redirect the browser to a localhost URL the hosted UI cannot reach. Run \`propr tunnel setup\` or set GH_OAUTH_CALLBACK_URL to the active proxy callback (e.g. https://${PROPR_UI_PROXY_LABEL_PREFIX}<id>.${PROPR_UI_PROXY_SUFFIX}/api/auth/github/callback).`);
    }

    const hasOpenCodeConfig = Boolean(cfg.hostOpencodeXdgDir);
    if (hasOpenCodeConfig && !cfg.hostOpencodeDataDir) {
        warnings.push(
            'OpenCode config is mounted but HOST_OPENCODE_DATA_DIR is not set. ' +
            'Set it to ~/.local/share/opencode if authenticated runs cannot see credentials.'
        );
    }

    return { ok: errors.length === 0, errors, warnings };
}

function decodeCanonicalBase64Url(value, expectedBytes) {
    const expectedLength = Math.ceil(expectedBytes * 8 / 6);
    if (
        typeof value !== 'string'
        || value.length !== expectedLength
        || value !== value.trim()
        || !/^[A-Za-z0-9_-]+$/.test(value)
    ) return null;
    const decoded = Buffer.from(value, 'base64url');
    return decoded.length === expectedBytes && decoded.toString('base64url') === value
        ? decoded
        : null;
}

function validVapidSubject(value) {
    if (typeof value !== 'string' || value.length === 0 || value !== value.trim()) return false;
    try {
        const url = new URL(value);
        if (url.protocol === 'https:') {
            return url.hostname.length > 0 && url.username === '' && url.password === '';
        }
        return url.protocol === 'mailto:'
            && url.pathname.length > 0
            && url.pathname.includes('@')
            && url.search === ''
            && url.hash === '';
    } catch {
        return false;
    }
}

/**
 * Validate an optional VAPID identity without ever returning key material.
 * This mirrors packages/api/services/webPushConfiguration.ts, but remains local
 * because the launcher is a dependency-free Node module shipped on its own.
 */
export function validateVapidConfiguration(cfg) {
    const subject = cfg.webPushVapidSubject;
    const publicKeyValue = cfg.webPushVapidPublicKey;
    const privateKeyValue = cfg.webPushVapidPrivateKey;
    if (subject && !validVapidSubject(subject)) {
        return 'Web Push VAPID configuration is malformed: WEB_PUSH_VAPID_SUBJECT must be an HTTPS URL or mailto address.';
    }
    const configuredKeys = [publicKeyValue, privateKeyValue]
        .filter(value => typeof value === 'string' && value.length > 0).length;
    if (configuredKeys === 0) return null; // API startup resolves the durable automatic identity.
    if (configuredKeys !== 2) {
        return 'Web Push VAPID configuration is incomplete: set WEB_PUSH_VAPID_PUBLIC_KEY '
            + 'and WEB_PUSH_VAPID_PRIVATE_KEY together, or remove both for automatic setup. Key values are not shown.';
    }

    const publicKey = decodeCanonicalBase64Url(publicKeyValue, 65);
    const privateKey = decodeCanonicalBase64Url(privateKeyValue, 32);
    if (!publicKey || publicKey[0] !== 0x04 || !privateKey) {
        return 'Web Push VAPID configuration is malformed: the public and private keys must be canonical URL-safe base64 P-256 keys generated as one VAPID pair. Key values are not shown.';
    }
    try {
        const ecdh = createECDH('prime256v1');
        ecdh.setPrivateKey(privateKey);
        if (!timingSafeEqual(publicKey, ecdh.getPublicKey(undefined, 'uncompressed'))) {
            return 'Web Push VAPID configuration is invalid: the public and private keys do not belong to the same VAPID pair. Key values are not shown.';
        }
    } catch {
        return 'Web Push VAPID configuration is malformed: the private key is not a valid P-256 VAPID key. Key values are not shown.';
    }
    return null;
}

/**
 * Pull every image from the manifest that is not already present locally.
 * Mirrors the launcher's agent-image leniency (skip/strict via env flags).
 */
export function pullImages(cfg, { onLog = () => {}, env = process.env } = {}) {
    const skipAgentPull = env.PROPR_SKIP_AGENT_PULL === 'true' || env.PROPR_SKIP_AGENT_PULL === '1';
    const strictAgentPull = env.PROPR_STRICT_AGENT_PULL !== 'false' && env.PROPR_STRICT_AGENT_PULL !== '0';
    const skipFreshnessCheck = skipRemoteImageCheck(env);
    const freshnessCache = new Map();
    onLog('pulling images…');
    const failedAgentImages = [];

    for (const [key, manifestTag] of Object.entries(cfg.images)) {
        if (key === 'docs' && !cfg.docsEnabled) continue;
        if (key === 'cloudflared' && !cfg.uiTunnelEnabled) continue;
        // The minimal profile serves the UI from the app image's bundled build.
        if (key === 'ui' && cfg.profile === 'minimal') continue;
        // The tunnel sidecar actually runs cfg.cloudflaredImage, which honors a
        // PROPR_CLOUDFLARED_IMAGE override; pre-pull that image rather than the
        // bare manifest tag so an override isn't pulled twice (here + on demand).
        const tag = key === 'cloudflared' ? cfg.cloudflaredImage : manifestTag;

        if (key === 'agent' && skipAgentPull) {
            if (imagePresentLocally(tag)) {
                onLog(`  · ${tag} (local, pull skipped via PROPR_SKIP_AGENT_PULL)`);
                tagAgentLatest(key, tag);
            } else {
                onLog(`  · ${tag} (not found locally, pull skipped via PROPR_SKIP_AGENT_PULL)`);
            }
            continue;
        }

        const skipFreshnessForImage = skipFreshnessCheck || !isProprPublishedImage(cfg, tag);
        const freshness = cachedImageFreshness(freshnessCache, tag, { skipRemoteCheck: skipFreshnessForImage });

        if (freshness.status === 'current') {
            onLog(`  · ${tag} (local, current)`);
            tagAgentLatest(key, tag);
            continue;
        }

        if (freshness.status === 'unknown') {
            if (freshness.localOnly) {
                onLog(`  · ${tag} (local-only, pulling)`);
                // fall through and pull once; do not print the generic line too.
            } else if (freshness.skipped) {
                const reason = skipFreshnessCheck ? 'remote check skipped via PROPR_SKIP_REMOTE_IMAGE_CHECK' : 'third-party image';
                onLog(`  · ${tag} (local, ${reason})`);
                tagAgentLatest(key, tag);
                continue;
            } else {
                onLog(`  · ${tag} (local, freshness not verified: ${freshness.error})`);
                tagAgentLatest(key, tag);
                continue;
            }
        }

        if (freshness.status === 'stale') {
            onLog(`  · ${tag} (stale, pulling)`);
        } else if (!(freshness.status === 'unknown' && freshness.localOnly)) {
            onLog(`  · ${tag}`);
        }
        const pulled = docker(['pull', tag], { capture: key === 'agent' });
        if (key === 'agent' && pulled.status !== 0) {
            failedAgentImages.push(tag);
            onLog(`  · ${tag} (pull failed — jobs using this agent will fail until the image is available)`);
            continue;
        }
        tagAgentLatest(key, tag);
    }

    return { failedAgentImages, strictAgentPull };
}
