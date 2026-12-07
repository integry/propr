/**
 * Update channels for a Fly deployment (#4119): Stable (published releases)
 * and Development (the nightly `main` build, `propr/app:dev-<sha>`).
 *
 * Shared by the dashboard (Settings → Updates), the API and
 * `propr deploy fly --update --channel dev`, so the ancestry and digest rules
 * cannot drift between them:
 *
 * - Moves follow git ancestry, not semver, whenever a dev build is involved.
 *   A target is allowed only when it contains the running commit, so the
 *   database never holds migrations the target image lacks.
 * - Updates pin the image by digest (`propr/app:dev-<sha>@sha256:…`), never
 *   the moving `:dev` tag, so restarts are deterministic and a rollback has an
 *   exact target.
 * - On the Development channel the Fly Machines agent image follows the app:
 *   `propr/agent:dev-<sha>` for the same commit.
 */

export type UpdateChannel = 'stable' | 'dev';

export const UPDATE_CHANNELS: readonly UpdateChannel[] = ['stable', 'dev'];

/** GitHub repository the images are built from; the compare API runs against it. */
export const PROPR_SOURCE_REPOSITORY = 'integry/propr';
export const PROPR_APP_IMAGE_REPOSITORY = 'docker.io/propr/app';
export const PROPR_AGENT_IMAGE_REPOSITORY = 'docker.io/propr/agent';
/** The moving tag the nightly workflow points at the newest dev build. */
export const DEV_MOVING_TAG = 'dev';
/** How many `dev-<sha>` tags the nightly workflow keeps per image. */
export const DEV_TAG_RETENTION = 7;
/**
 * Machine env the updater sets on the Development channel: the digest-pinned
 * `propr/agent:dev-<sha>` matching the app image. Separate from
 * `PROPR_FLY_IMAGE` (a secret or the launch env file) so an update never has
 * to rewrite the operator's own setting.
 */
export const FLY_DEV_AGENT_IMAGE_ENV = 'PROPR_FLY_DEV_AGENT_IMAGE';

const FULL_SHA = /^[0-9a-f]{40}$/;
const DIGEST = /^sha256:[0-9a-f]{64}$/;
const STABLE_VERSION = /^v?(\d+)\.(\d+)\.(\d+)$/;
const DEV_TAG = /^dev-([0-9a-f]{40})$/;

export function isFullSha(value: unknown): value is string {
    return typeof value === 'string' && FULL_SHA.test(value);
}

export function isImageDigest(value: unknown): value is string {
    return typeof value === 'string' && DIGEST.test(value);
}

export function devTagForSha(sha: string): string {
    if (!isFullSha(sha)) throw new Error(`A dev build needs a full lowercase commit SHA (got "${sha}")`);
    return `dev-${sha}`;
}

/** The commit of a `dev-<full sha>` tag, or undefined for any other tag (including the moving `dev`). */
export function parseDevTag(tag: string | undefined): string | undefined {
    return tag ? DEV_TAG.exec(tag)?.[1] : undefined;
}

/** `X.Y.Z` (a leading `v` is accepted) without pre-release or build parts. */
export function parseStableVersion(version: string | undefined): [number, number, number] | undefined {
    const match = version ? STABLE_VERSION.exec(version.trim()) : null;
    return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : undefined;
}

export function compareStableVersions(a: string, b: string): number {
    const left = parseStableVersion(a);
    const right = parseStableVersion(b);
    if (!left || !right) throw new Error(`Not a stable release version: ${left ? b : a}`);
    for (let index = 0; index < 3; index++) {
        if (left[index] !== right[index]) return left[index] - right[index];
    }
    return 0;
}

export const releaseTagForVersion = (version: string) => `v${version.replace(/^v/, '')}`;

/** The build a ProPR process runs, from the image's build metadata (PROPR_BUILD_*). */
export interface RunningBuild {
    channel: UpdateChannel;
    version: string;
    /** Full commit SHA the image was built from, when the image records it. */
    sha?: string;
    /** ISO date the build's commit was made (the image's org.opencontainers.image.created). */
    date?: string;
}

export function runningBuildFromEnv(env: Record<string, string | undefined>, version: string): RunningBuild {
    const sha = env.PROPR_BUILD_SHA?.trim().toLowerCase();
    const date = env.PROPR_BUILD_DATE?.trim() || undefined;
    const knownSha = isFullSha(sha) ? sha : undefined;
    const channel: UpdateChannel = env.PROPR_BUILD_CHANNEL?.trim() === 'dev' && knownSha ? 'dev' : 'stable';
    return { channel, version, ...(knownSha ? { sha: knownSha } : {}), ...(date ? { date } : {}) };
}

export function shortSha(sha: string): string {
    return sha.slice(0, 7);
}

function shortDate(date: string | undefined): string | undefined {
    if (!date) return undefined;
    const parsed = new Date(date);
    return Number.isNaN(parsed.getTime()) ? undefined : parsed.toISOString().slice(0, 10);
}

/** `dev @ 1a2b3c4 (2026-12-07)` for a dev build, `v0.9.4` for a release. */
export function formatBuildLabel(build: Pick<RunningBuild, 'channel' | 'version' | 'sha' | 'date'>): string {
    if (build.channel === 'dev' && build.sha) {
        const date = shortDate(build.date);
        return `dev @ ${shortSha(build.sha)}${date ? ` (${date})` : ''}`;
    }
    return releaseTagForVersion(build.version);
}

/** What a stock ProPR image reference says about the build it runs. */
export interface ImageIdentity {
    repository: 'propr/app' | 'propr/agent';
    tag?: string;
    digest?: string;
    channel?: UpdateChannel;
    version?: string;
    sha?: string;
}

const DOCKER_HUB_PREFIXES = ['docker.io/', 'index.docker.io/', 'registry-1.docker.io/'];

/** Parses `[docker.io/]propr/{app,agent}[:tag][@sha256:…]`; anything else (a custom registry) is undefined. */
export function parseStockImage(image: string | undefined): ImageIdentity | undefined {
    let rest = image?.trim();
    if (!rest) return undefined;
    const prefix = DOCKER_HUB_PREFIXES.find(candidate => rest!.startsWith(candidate));
    if (prefix) rest = rest.slice(prefix.length);
    const [named, digest, extra] = rest.split('@');
    if (extra !== undefined || (digest !== undefined && !isImageDigest(digest))) return undefined;
    const colon = named.indexOf(':');
    const repository = colon < 0 ? named : named.slice(0, colon);
    const tag = colon < 0 ? undefined : named.slice(colon + 1);
    if (repository !== 'propr/app' && repository !== 'propr/agent') return undefined;
    const identity: ImageIdentity = { repository, ...(tag ? { tag } : {}), ...(digest ? { digest } : {}) };
    const sha = parseDevTag(tag);
    if (sha) return { ...identity, channel: 'dev', sha };
    if (tag && parseStableVersion(tag)) return { ...identity, channel: 'stable', version: tag.replace(/^v/, '') };
    return identity;
}

/** `<repository>:<tag>@<digest>`: the tag documents the build, the digest is what Fly pulls. */
export function pinnedImageRef(repository: string, tag: string, digest: string): string {
    if (!isImageDigest(digest)) throw new Error(`Refusing to pin ${repository}:${tag} to an invalid digest`);
    return `${repository}:${tag}@${digest}`;
}

/**
 * The Fly Machines agent image a worker should launch.
 *
 * On a release the configured `PROPR_FLY_IMAGE` is used unchanged. On a dev
 * build, a stock `propr/agent` image is replaced by the agent built from the
 * same commit as the app: the digest-pinned `PROPR_FLY_DEV_AGENT_IMAGE` the
 * updater recorded when it matches the running commit, otherwise the
 * `propr/agent:dev-<sha>` tag. A custom image (for example one built into
 * registry.fly.io by the Fly agent image workflow) is left alone: the
 * operator built it and keeps it in step with the app.
 */
export function effectiveFlyAgentImage(env: Record<string, string | undefined>): string | undefined {
    const configured = env.PROPR_FLY_IMAGE?.trim() || undefined;
    const build = runningBuildFromEnv(env, '');
    if (build.channel !== 'dev' || !build.sha) return configured;
    if (configured && parseStockImage(configured)?.repository !== 'propr/agent') return configured;
    const recorded = parseStockImage(env[FLY_DEV_AGENT_IMAGE_ENV]);
    if (recorded?.repository === 'propr/agent' && recorded.sha === build.sha && recorded.digest) {
        return pinnedImageRef(PROPR_AGENT_IMAGE_REPOSITORY, recorded.tag!, recorded.digest);
    }
    return `${PROPR_AGENT_IMAGE_REPOSITORY}:${devTagForSha(build.sha)}`;
}

/**
 * Where the target commit stands relative to the running one, as the GitHub
 * compare API reports `compare/<running>...<target>`: `ahead` means the target
 * descends from the running commit.
 */
export type Ancestry = 'ahead' | 'identical' | 'behind' | 'diverged';

export type UpdateTarget =
    | { channel: 'dev'; sha: string }
    | { channel: 'stable'; version: string };

export type MoveDecisionCode =
    | 'ok'
    | 'already-running'
    | 'downgrade'
    | 'not-descendant'
    | 'release-lacks-dev-commit'
    | 'unknown-ancestry'
    | 'unknown-running-commit';

export interface MoveDecision {
    allowed: boolean;
    code: MoveDecisionCode;
    message: string;
    /** Dev builds are unreleased: an admin must confirm explicitly. */
    requiresConfirmation: boolean;
    /** Offer to wait for the next release instead (dev → stable refused). */
    suggestWaitForRelease?: boolean;
}

export function targetLabel(target: UpdateTarget): string {
    return target.channel === 'dev' ? `dev @ ${shortSha(target.sha)}` : releaseTagForVersion(target.version);
}

/**
 * Whether moving from the running build to `target` is allowed.
 *
 * - stable → stable: newer releases only (semver), as for #4118.
 * - dev → newer dev: the target commit descends from the running one.
 * - stable → dev: the dev commit descends from the running release.
 * - dev → stable: the release commit contains the running dev commit.
 *
 * `ancestry` is compare(<running commit>...<target commit>). Without it a move
 * that involves a dev build is refused rather than guessed.
 */
export function decideChannelMove(running: RunningBuild, target: UpdateTarget, ancestry: Ancestry | undefined): MoveDecision {
    const label = targetLabel(target);
    const runningLabel = formatBuildLabel(running);
    const requiresConfirmation = target.channel === 'dev';
    const refuse = (code: MoveDecisionCode, message: string, extra: Partial<MoveDecision> = {}): MoveDecision =>
        ({ allowed: false, code, message, requiresConfirmation, ...extra });
    const allow = (message: string): MoveDecision => ({ allowed: true, code: 'ok', message, requiresConfirmation });

    if (running.channel === 'stable' && target.channel === 'stable') {
        const order = compareStableVersions(target.version, running.version);
        if (order === 0) return refuse('already-running', `${runningLabel} is already running.`);
        if (order < 0) return refuse('downgrade', `${label} is older than the running ${runningLabel}; ProPR never downgrades.`);
        return allow(`Update ${runningLabel} to ${label}.`);
    }
    if (running.channel === 'dev' && !running.sha) {
        return refuse('unknown-running-commit', 'The running image does not record its commit, so the move cannot be checked.');
    }
    if (target.channel === 'dev' && running.channel === 'dev' && target.sha === running.sha) {
        return refuse('already-running', `${runningLabel} is already running.`);
    }
    if (!ancestry) {
        return refuse('unknown-ancestry', `Could not compare ${runningLabel} with ${label} on GitHub, so the move cannot be checked. Try again later.`);
    }

    if (target.channel === 'dev') {
        if (ancestry === 'ahead' || (ancestry === 'identical' && running.channel === 'stable')) {
            return allow(`Move ${runningLabel} to the development build ${label}.`);
        }
        return refuse('not-descendant', running.channel === 'dev'
            ? `${label} does not descend from the running ${runningLabel}, so it may lack database migrations this instance already ran.`
            : `${label} does not contain the running release ${runningLabel}, so it may lack database migrations this instance already ran.`);
    }

    // dev → stable
    if (ancestry === 'ahead' || ancestry === 'identical') return allow(`Move ${runningLabel} to the release ${label}.`);
    return refuse('release-lacks-dev-commit',
        `${label} does not contain the running ${runningLabel}. The database may hold migrations the release lacks, `
        + 'so switching back could fail at boot. Stay on the Development channel and wait for the next release, which will contain this build.',
        { suggestWaitForRelease: true });
}

// ---------------------------------------------------------------------------
// Network lookups (GitHub compare/releases, Docker Hub). All take a fetch so
// tests and the CLI can stub them; none send credentials except an optional
// GitHub token for the rate limit.

export interface LookupOptions {
    fetchImpl?: typeof fetch;
    /** Optional GitHub token: raises the unauthenticated compare API rate limit. */
    githubToken?: string;
    repository?: string;
    timeoutMs?: number;
}

export interface CompareResult {
    status: Ancestry;
    aheadBy: number;
    behindBy: number;
    url: string;
}

export function compareUrl(base: string, head: string, repository = PROPR_SOURCE_REPOSITORY): string {
    return `https://github.com/${repository}/compare/${base}...${head}`;
}

function githubHeaders(token: string | undefined): Record<string, string> {
    return {
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
    };
}

const timeoutSignal = (ms: number | undefined) => AbortSignal.timeout(ms ?? 15_000);

/** compare(<base>...<head>) from the GitHub API; refs may be SHAs or tags such as v0.9.4. */
export async function compareCommits(base: string, head: string, options: LookupOptions = {}): Promise<CompareResult> {
    const repository = options.repository ?? PROPR_SOURCE_REPOSITORY;
    const fetcher = options.fetchImpl ?? fetch;
    const path = `https://api.github.com/repos/${repository}/compare/${encodeURIComponent(base)}...${encodeURIComponent(head)}?per_page=1`;
    const response = await fetcher(path, { headers: githubHeaders(options.githubToken), signal: timeoutSignal(options.timeoutMs) });
    if (!response.ok) throw new Error(`GitHub compare ${base}...${head} returned HTTP ${response.status}`);
    const body = await response.json() as { status?: unknown; ahead_by?: unknown; behind_by?: unknown };
    if (!['ahead', 'identical', 'behind', 'diverged'].includes(body.status as string)) {
        throw new Error(`GitHub compare ${base}...${head} returned no ancestry status`);
    }
    return {
        status: body.status as Ancestry,
        aheadBy: Number(body.ahead_by) || 0,
        behindBy: Number(body.behind_by) || 0,
        url: compareUrl(base, head, repository),
    };
}

/** The newest stable GitHub release (`vX.Y.Z`), without the leading v. */
export async function fetchLatestStableVersion(options: LookupOptions = {}): Promise<string> {
    const repository = options.repository ?? PROPR_SOURCE_REPOSITORY;
    const fetcher = options.fetchImpl ?? fetch;
    const response = await fetcher(`https://api.github.com/repos/${repository}/releases/latest`,
        { headers: githubHeaders(options.githubToken), signal: timeoutSignal(options.timeoutMs) });
    if (!response.ok) throw new Error(`GitHub latest release returned HTTP ${response.status}`);
    const body = await response.json() as { tag_name?: unknown };
    const tag = typeof body.tag_name === 'string' ? body.tag_name : '';
    if (!parseStableVersion(tag)) throw new Error(`The latest GitHub release "${tag}" is not a stable version`);
    return tag.replace(/^v/, '');
}

export interface DevBuild {
    sha: string;
    tag: string;
    /** Digest Docker Hub lists for the tag (verified against the registry before an update). */
    digest?: string;
    /** When the tag was pushed: the nightly build date. */
    pushedAt?: string;
}

interface HubTag { name?: unknown; digest?: unknown; last_updated?: unknown; tag_last_pushed?: unknown }

/**
 * Dev builds Docker Hub lists for `propr/app`, newest first, and the latest:
 * the `dev-<sha>` tag the moving `dev` tag points at (by digest), or the most
 * recently pushed one when `dev` is missing.
 */
export async function listDevBuilds(options: LookupOptions & { namespace?: string; image?: string } = {}): Promise<{ latest?: DevBuild; builds: DevBuild[] }> {
    const fetcher = options.fetchImpl ?? fetch;
    const namespace = options.namespace ?? 'propr';
    const image = options.image ?? 'app';
    const url = `https://hub.docker.com/v2/namespaces/${namespace}/repositories/${image}/tags?page_size=100&name=${DEV_MOVING_TAG}`;
    const response = await fetcher(url, { headers: { Accept: 'application/json' }, signal: timeoutSignal(options.timeoutMs) });
    if (!response.ok) throw new Error(`Docker Hub tag list returned HTTP ${response.status}`);
    const body = await response.json() as { results?: HubTag[] };
    const tags = Array.isArray(body.results) ? body.results : [];
    const pushed = (tag: HubTag) => String(tag.tag_last_pushed ?? tag.last_updated ?? '');
    const builds: DevBuild[] = tags
        .map(tag => ({ tag, sha: parseDevTag(typeof tag.name === 'string' ? tag.name : undefined) }))
        .filter((entry): entry is { tag: HubTag; sha: string } => Boolean(entry.sha))
        .map(({ tag, sha }) => ({
            sha,
            tag: devTagForSha(sha),
            ...(isImageDigest(tag.digest) ? { digest: tag.digest } : {}),
            ...(pushed(tag) ? { pushedAt: pushed(tag) } : {}),
        }))
        .sort((a, b) => (b.pushedAt ?? '').localeCompare(a.pushedAt ?? ''));
    const moving = tags.find(tag => tag.name === DEV_MOVING_TAG);
    const latest = (isImageDigest(moving?.digest) && builds.find(build => build.digest === moving!.digest)) || builds[0];
    return { latest, builds };
}

const MANIFEST_ACCEPT = [
    'application/vnd.oci.image.index.v1+json',
    'application/vnd.docker.distribution.manifest.list.v2+json',
    'application/vnd.oci.image.manifest.v1+json',
    'application/vnd.docker.distribution.manifest.v2+json',
].join(', ');

/**
 * The registry digest of `docker.io/<repository>:<tag>` (a HEAD with an
 * anonymous pull token), or undefined when the tag does not exist. This is the
 * digest Fly pulls, so updates pin to it rather than to Docker Hub's listing.
 */
export async function resolveDockerHubDigest(repository: string, tag: string, options: LookupOptions = {}): Promise<string | undefined> {
    const fetcher = options.fetchImpl ?? fetch;
    const path = repository.replace(/^(docker\.io|index\.docker\.io|registry-1\.docker\.io)\//, '');
    const tokenResponse = await fetcher(`https://auth.docker.io/token?service=registry.docker.io&scope=repository:${path}:pull`,
        { signal: timeoutSignal(options.timeoutMs) });
    if (!tokenResponse.ok) throw new Error(`Docker Hub token exchange returned HTTP ${tokenResponse.status}`);
    const { token } = await tokenResponse.json() as { token?: string };
    if (!token) throw new Error('Docker Hub token exchange returned no token');
    const response = await fetcher(`https://registry-1.docker.io/v2/${path}/manifests/${encodeURIComponent(tag)}`, {
        method: 'HEAD',
        headers: { Accept: MANIFEST_ACCEPT, Authorization: `Bearer ${token}` },
        signal: timeoutSignal(options.timeoutMs),
    });
    if (response.status === 404) return undefined;
    if (!response.ok) throw new Error(`Docker Hub manifest ${path}:${tag} returned HTTP ${response.status}`);
    const digest = response.headers.get('docker-content-digest') ?? undefined;
    if (!isImageDigest(digest)) throw new Error(`Docker Hub returned no digest for ${path}:${tag}`);
    return digest;
}

// ---------------------------------------------------------------------------
// Planning an update.

export interface ChannelUpdatePlan {
    running: RunningBuild;
    runningLabel: string;
    channel: UpdateChannel;
    target?: UpdateTarget;
    targetLabel?: string;
    decision: MoveDecision;
    /** Digest-pinned app image the Machine should run (only when allowed). */
    appImage?: string;
    /** Digest-pinned agent image for Fly Machines runs (Development channel only). */
    agentImage?: string;
    /** When the dev build was pushed. */
    builtAt?: string;
    /** Commits the target is ahead of the running build, when the compare API answered. */
    aheadBy?: number;
    compareUrl?: string;
}

export interface PlanChannelUpdateInput {
    running: RunningBuild;
    channel: UpdateChannel;
    /** Explicit target: `dev-<sha>` or `X.Y.Z`. Defaults to the latest dev build or release. */
    version?: string;
}

export interface ChannelLookups {
    latestDevBuild(): Promise<DevBuild | undefined>;
    latestStableVersion(): Promise<string>;
    compare(base: string, head: string): Promise<CompareResult>;
    digest(repository: string, tag: string): Promise<string | undefined>;
}

export function defaultChannelLookups(options: LookupOptions = {}): ChannelLookups {
    return {
        latestDevBuild: async () => (await listDevBuilds(options)).latest,
        latestStableVersion: () => fetchLatestStableVersion(options),
        compare: (base, head) => compareCommits(base, head, options),
        digest: (repository, tag) => resolveDockerHubDigest(repository, tag, options),
    };
}

/** Resolves an explicit `--version`: `dev-<sha>` selects the Development channel, `X.Y.Z` a release. */
export function parseTargetVersion(version: string): UpdateTarget {
    const trimmed = version.trim();
    const sha = parseDevTag(trimmed);
    if (sha) return { channel: 'dev', sha };
    if (parseStableVersion(trimmed)) return { channel: 'stable', version: trimmed.replace(/^v/, '') };
    throw new Error(`--version must be a release such as 0.9.5 or a dev build such as dev-<full commit sha> (got "${version}")`);
}

const runningRef = (running: RunningBuild) => running.channel === 'dev' && running.sha ? running.sha : releaseTagForVersion(running.version);

/**
 * Finds the target, checks ancestry, and resolves the digests to pin. Never
 * changes anything; the caller applies `appImage` (and `agentImage`).
 */
export async function planChannelUpdate(input: PlanChannelUpdateInput, lookups: ChannelLookups): Promise<ChannelUpdatePlan> {
    const { running, channel } = input;
    const base: ChannelUpdatePlan = {
        running,
        runningLabel: formatBuildLabel(running),
        channel,
        decision: { allowed: false, code: 'unknown-ancestry', message: '', requiresConfirmation: channel === 'dev' },
    };
    let target: UpdateTarget;
    let builtAt: string | undefined;
    if (input.version) {
        target = parseTargetVersion(input.version);
        if (target.channel !== channel) {
            throw new Error(`--version ${input.version} is on the ${target.channel === 'dev' ? 'Development' : 'Stable'} channel; pass --channel ${target.channel}`);
        }
    } else if (channel === 'dev') {
        const latest = await lookups.latestDevBuild();
        if (!latest) {
            return { ...base, decision: { allowed: false, code: 'unknown-ancestry', message: 'No development build has been published yet.', requiresConfirmation: true } };
        }
        target = { channel: 'dev', sha: latest.sha };
        builtAt = latest.pushedAt;
    } else {
        target = { channel: 'stable', version: await lookups.latestStableVersion() };
    }

    const plan: ChannelUpdatePlan = { ...base, target, targetLabel: targetLabel(target), ...(builtAt ? { builtAt } : {}) };
    const targetRef = target.channel === 'dev' ? target.sha : releaseTagForVersion(target.version);
    let ancestry: Ancestry | undefined;
    const needsAncestry = running.channel === 'dev' || target.channel === 'dev';
    try {
        const compared = await lookups.compare(runningRef(running), targetRef);
        ancestry = compared.status;
        plan.aheadBy = compared.aheadBy;
        plan.compareUrl = compared.url;
    } catch {
        // decideChannelMove refuses a dev move without ancestry; a stable → stable move does not need it.
        if (needsAncestry) plan.compareUrl = compareUrl(runningRef(running), targetRef);
    }
    plan.decision = decideChannelMove(running, target, ancestry);
    if (!plan.decision.allowed) return plan;

    const appTag = target.channel === 'dev' ? devTagForSha(target.sha) : target.version;
    const appDigest = await lookups.digest(PROPR_APP_IMAGE_REPOSITORY, appTag);
    if (!appDigest) {
        plan.decision = { ...plan.decision, allowed: false, code: 'unknown-ancestry', message: `${PROPR_APP_IMAGE_REPOSITORY}:${appTag} is not published.` };
        return plan;
    }
    plan.appImage = pinnedImageRef(PROPR_APP_IMAGE_REPOSITORY, appTag, appDigest);
    if (target.channel === 'dev') {
        const agentDigest = await lookups.digest(PROPR_AGENT_IMAGE_REPOSITORY, appTag);
        if (!agentDigest) {
            plan.decision = { ...plan.decision, allowed: false, code: 'unknown-ancestry',
                message: `${PROPR_AGENT_IMAGE_REPOSITORY}:${appTag} is not published, so Fly Machines agent runs could not match the app. Try again after the next nightly build.` };
            delete plan.appImage;
            return plan;
        }
        plan.agentImage = pinnedImageRef(PROPR_AGENT_IMAGE_REPOSITORY, appTag, agentDigest);
    }
    return plan;
}

/** Fly Machine config fields an update touches; everything else is kept as is. */
export interface UpdatableMachineConfig {
    image?: string;
    env?: Record<string, string>;
    [key: string]: unknown;
}

/**
 * The Machine config after an update: the digest-pinned app image, and on the
 * Development channel the matching agent image for Fly Machines runs. Moving
 * to Stable removes the dev agent override so `PROPR_FLY_IMAGE` applies again.
 */
export function machineConfigForPlan<T extends UpdatableMachineConfig>(config: T, plan: Pick<ChannelUpdatePlan, 'appImage' | 'agentImage' | 'target'>): T {
    if (!plan.appImage || !plan.target) throw new Error('The update plan has no image to apply');
    const env = { ...(config.env ?? {}) };
    if (plan.target.channel === 'dev') {
        if (!plan.agentImage) throw new Error('A development update needs the matching agent image');
        env[FLY_DEV_AGENT_IMAGE_ENV] = plan.agentImage;
    } else {
        delete env[FLY_DEV_AGENT_IMAGE_ENV];
    }
    return { ...config, image: plan.appImage, env };
}
