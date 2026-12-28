/**
 * The first-visit setup wizard of a Fly dashboard launch (#3827). It listens
 * on the API port while the instance is unconfigured, so the Fly proxy and
 * health checks see a healthy Machine, and closes for good once setup is
 * complete; the launch entry then starts the control plane in this process.
 *
 * Access (setupAccess.ts): the setup code from the logs claims the instance
 * for one browser (an HttpOnly, SameSite=Lax cookie on /setup). Every step
 * and every GitHub callback needs that cookie and a state value this wizard
 * issued; POSTs must come from the instance's own origin.
 *
 * Steps, in order; each is resumable because its result is on the volume:
 *   claim → GitHub, one of
 *     - the ProPR App (default, connectSetup.ts): install the shared App,
 *       sign in with GitHub's device flow (connectRoutes.ts; a pasted
 *       token while the App does not enable it) to enroll a relay token;
 *     - your own App (advanced): manifest flow → install;
 *   → administrator sign-in → agent runtime → finish (repository selection and idle shutdown on by default;
 *   on the ProPR App path it registers the /wake URL with Connect).
 *
 * Writes: every step's handler awaits GitHub or a runtime check before it
 * saves, so two of them can overlap (a slow runtime check and Finish). All
 * writes go through one queue (`commitConfig`): each re-reads the stored
 * config inside the queue, builds its change on that, and is refused with
 * 409 once `completedAt` is set, so a late write never replaces the finished
 * config with a stale snapshot and restarts the wizard.
 */
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { FLY_SETUP_SESSION_PATH, type FlySetupSession } from '../../packages/api/flySetupSession.js';
import { GITHUB_APP_KEY_FILE, readLaunchConfig, writeLaunchConfig, type LaunchConfig, type LaunchRuntime } from './launchConfig.js';
import type { LaunchStore } from './launchStore.js';
import { SETUP_CLAIM_COOKIE, type SetupAccess } from './setupAccess.js';
import {
    adminRedirectUri, convertManifestCode, GithubSetupError, githubAppInstallUrl, githubAppRegistrationUrl, githubOAuthAuthorizeUrl,
    launchGithubAppManifest, signInAdministrator, storeManifestCredentials, verifyInstallation, SETUP_PATHS,
} from './githubSetup.js';
import type { HostedSetupGates } from './hostedEnrollment.js';
import { createHostedWizardRoutes, type Route } from './hostedWizardRoutes.js';
import { DEFAULT_PROPR_GH_RELAY_URL, registerWakeTarget } from './connectSetup.js';
import { createConnectRoutes } from './connectRoutes.js';
import { countAppMachines, RUNTIME_ENV_KEYS, spritesNamePrefix, validateRuntimeChoice, type RuntimeValidators } from './runtimeValidation.js';
import type { InstanceInfo } from './setupLayout.js';
import { readCookie, readForm, REFERRER_POLICY, sendSetupAsset, sendSetupPage as send } from './setupHttp.js';
import { currentSetupStep, githubPath } from './setupSteps.js';
import {
    adminPage, claimedElsewherePage, claimPage, finishPage, githubPage, hostedCallbackErrorPage, installPage, manifestRedirectPage, runtimePage, setupCompletedPage,
    startingPage, type RuntimeFormValues, type SetupStep,
} from './setupPages.js';

export { currentSetupStep, githubPath, REFERRER_POLICY };

const STATE_TTL_MS = 60 * 60_000;
export const FLY_LAUNCH_IDLE_SHUTDOWN_AFTER = '15m';

export interface SetupWizardOptions {
    store: LaunchStore;
    access: SetupAccess;
    publicUrl: string;
    hostedGates?: HostedSetupGates;
    controlPlaneApp?: string;
    /** The ProPR Connect relay (PROPR_GH_RELAY_URL); the hosted one by default. */
    relayUrl?: string;
    /**
     * The GitHub App client ID for enrollment and administrator device sign-in
     * (PROPR_GH_DEVICE_CLIENT_ID). The shared ProPR App's by default,
     * but only with the hosted relay: another relay's App is unknown, so it
     * needs this setting for device sign-in.
     */
    deviceClientId?: string;
    /** The host in the relay token label `fly:<app>@<host>`; os.hostname() by default. */
    labelHost?: string;
    /** PROPR_INSTANCE_ID as the control plane will see it (names this instance's Sprites); the app name by default. */
    instanceId?: string;
    /** DATA_DIR, where the Sprites deployment marker is kept; ./data by default. */
    dataDir?: string;
    /** This app's Machines, for the "Agent Machines at once" default; countAppMachines by default. */
    countMachines?: () => Promise<number | undefined>;
    fetcher?: typeof fetch;
    /** The clock of the device sign-in's polling interval and expiry (tests). */
    now?: () => number;
    validators?: RuntimeValidators;
    dashboardSession?: FlySetupSession;
    log?: (message: string) => void;
}

export interface SetupWizard {
    /** Routes one request (exported for tests). */
    handle(request: IncomingMessage, response: ServerResponse): Promise<void>;
    /** Resolves once setup is complete. */
    readonly completed: Promise<LaunchConfig>;
}

type StateKind = 'manifest' | 'install' | 'admin';

/** A setup write that arrived after Finish saved `completedAt`; answered with 409. */
export class SetupCompletedError extends Error {
    constructor() { super('setup already completed'); }
}

const RUNTIME_LABELS: Record<LaunchRuntime, string> = { sprites: 'Sprites', 'fly-machines': 'Fly Machines', none: 'none yet (control plane only)' };

export function createSetupWizard(options: SetupWizardOptions): SetupWizard {
    const { store, access, publicUrl } = options;
    const origin = new URL(publicUrl).origin;
    const secureCookie = new URL(publicUrl).protocol === 'https:';
    const log = options.log ?? (message => console.log(message));
    const states = new Map<string, { kind: StateKind; expires: number }>();
    let finish!: (config: LaunchConfig) => void;
    const completed = new Promise<LaunchConfig>(resolve => { finish = resolve; });
    let done = false;
    // The write queue: one setup write at a time, each on the config as stored when its turn comes.
    let writes: Promise<unknown> = Promise.resolve();
    const commitConfig = (update: (latest: LaunchConfig) => LaunchConfig): Promise<LaunchConfig> => {
        const write = writes.then(() => {
            const latest = readLaunchConfig(store);
            if (latest.completedAt) throw new SetupCompletedError();
            const next = update(latest);
            writeLaunchConfig(store, next);
            return next;
        });
        writes = write.catch(() => undefined);
        return write;
    };

    const keyExists = (): boolean => existsSync(store.path(GITHUB_APP_KEY_FILE));
    const issueState = (kind: StateKind): string => {
        const state = randomBytes(24).toString('base64url');
        states.set(state, { kind, expires: Date.now() + STATE_TTL_MS });
        return state;
    };
    const takeState = (state: string | null, kind: StateKind): boolean => {
        const entry = state ? states.get(state) : undefined;
        if (!entry || entry.kind !== kind || entry.expires < Date.now()) return false;
        states.delete(state!);
        return true;
    };

    const redirect = (response: ServerResponse, location: string, cookie?: string): void => {
        response.writeHead(303, { Location: location, 'Cache-Control': 'no-store', 'Referrer-Policy': response.getHeader('Referrer-Policy') ?? REFERRER_POLICY, ...(cookie ? { 'Set-Cookie': cookie } : {}) });
        response.end();
    };

    const appName = options.controlPlaneApp || new URL(publicUrl).hostname.split('.')[0];
    const instance: InstanceInfo = { host: new URL(publicUrl).host, ...(options.controlPlaneApp ? { app: options.controlPlaneApp } : {}) };
    const spritesPrefix = (): string => spritesNamePrefix(options.instanceId || appName, options.dataDir || join(process.cwd(), 'data'));
    // Counted once: the answer does not change while the wizard runs.
    let machines: Promise<number | undefined> | undefined;
    const controlPlaneMachines = (): Promise<number | undefined> =>
        (machines ??= (options.countMachines ?? (() => (options.controlPlaneApp ? countAppMachines(options.controlPlaneApp) : Promise.resolve(undefined))))());
    const showRuntime = async (config: LaunchConfig, error?: string, values: RuntimeFormValues = {}): Promise<string> => runtimePage(instance, {
        admin: config.admin?.login ?? config.env.PROPR_ADMIN_USERS ?? '', controlPlaneApp: options.controlPlaneApp ?? '',
        spritesPrefix: spritesPrefix(), controlPlaneMachines: await controlPlaneMachines(),
    }, error, { ...values, path: githubPath(config) });
    const relayUrl = options.relayUrl ?? readLaunchConfig(store).env.PROPR_GH_RELAY_URL ?? DEFAULT_PROPR_GH_RELAY_URL;
    const adminCallback = adminRedirectUri(publicUrl);
    const { deviceSignIn, ...connectRoutes } = createConnectRoutes({
        store, instance, publicUrl, appName, relayUrl, keyExists, commitConfig, send, redirect, log,
        labelHost: options.labelHost, deviceClientId: options.deviceClientId, fetcher: options.fetcher, now: options.now,
    });
    const hosted = createHostedWizardRoutes({
        store, access, publicUrl, relayUrl, keyExists, commitConfig, redirect, log, cancelDeviceEnrollment: connectRoutes.cancelEnrollment,
        hostedGates: options.hostedGates, fetcher: options.fetcher, now: options.now,
    });
    const showFinish = (config: LaunchConfig, error?: string, selected?: ReadonlySet<string>, idle?: boolean): string =>
        finishPage(instance, RUNTIME_LABELS[config.runtime!], error, {
            path: githubPath(config), checked: config.runtimeCheck, repositories: config.repositories, selected, idle,
            signInAtFinish: Boolean(options.dashboardSession && config.connect && config.admin),
        });

    const setupErrorMessage = (error: unknown, pathname: string): string => {
        if (error instanceof GithubSetupError) return error.message;
        log(`fly-launch: setup step failed (${pathname})`);
        return 'Something went wrong. Try again.';
    };

    /** `form`: which GitHub form an error came from, so the page shows it there. */
    const stepPage = async (config: LaunchConfig, error?: string, form?: 'connect' | 'own-app'): Promise<string> => {
        const path = githubPath(config);
        switch (currentSetupStep(config, keyExists())) {
            case 'github': return githubPage(instance, publicUrl, { ...(form === 'own-app' ? { ownAppError: error } : { connectError: error }), device: deviceSignIn(), hostedEnrollment: hosted.enabled });
            case 'install': return installPage(instance, config.github!.slug, error);
            case 'admin': return adminPage(instance, config.repositories ?? [], error, { path, verifiedLogin: config.connect ? config.admin?.login : undefined, hostedSignIn: hosted.signIn(config) });
            case 'runtime': return showRuntime(config, error);
            case 'finish': return showFinish(config, error);
        }
    };

    const manifestStepChanged = 'The GitHub setup step changed. Continue from here.';
    const canCreateManifest = (config: LaunchConfig): boolean =>
        !config.completedAt && !config.env.PROPR_GH_RELAY_TOKEN && currentSetupStep(config, keyExists()) === 'github';

    const startManifest: Route = async ({ request, response }) => {
        const form = await readForm(request);
        if (!canCreateManifest(readLaunchConfig(store))) throw new GithubSetupError(manifestStepChanged);
        const manifest = launchGithubAppManifest(publicUrl, form.get('name') ?? undefined);
        const action = githubAppRegistrationUrl(form.get('org') ?? undefined, issueState('manifest'));
        const nonce = randomBytes(16).toString('base64');
        send(response, 200, manifestRedirectPage(instance, action, manifest, nonce), { nonce });
    };

    const manifestCreated: Route = async ({ response, url, config }) => {
        if (!takeState(url.searchParams.get('state'), 'manifest')) throw new GithubSetupError('This GitHub App link is not from this setup session. Start the step again.');
        if (!canCreateManifest(config)) throw new GithubSetupError(manifestStepChanged);
        const credentials = await convertManifestCode(url.searchParams.get('code') ?? '', options.fetcher);
        await commitConfig(latest => {
            if (!canCreateManifest(latest) || latest.github?.appId !== config.github?.appId
                || latest.connect?.tokenId !== config.connect?.tokenId) {
                throw new GithubSetupError(manifestStepChanged);
            }
            return storeManifestCredentials(store, latest, credentials);
        });
        connectRoutes.cancelEnrollment();
        log(`fly-launch: created GitHub App ${credentials.slug} (id ${credentials.id}); credentials stored on the volume`);
        redirect(response, githubAppInstallUrl(credentials.slug, issueState('install')));
    };

    const startInstall: Route = ({ response, config, step }) => {
        if (step !== 'install' || !config.github) return redirect(response, '/setup');
        redirect(response, githubAppInstallUrl(config.github.slug, issueState('install')));
    };

    const installed: Route = async ({ response, url, config, step }) => {
        // GitHub sends no state after an install started from the App's own page; accept those only while installing.
        const state = url.searchParams.get('state');
        if (state ? !takeState(state, 'install') : step !== 'install') throw new GithubSetupError('This installation link is not from this setup session. Install again.');
        if (step !== 'install' || !config.github) throw new GithubSetupError('The installation step changed. Continue from here.');
        const pem = readFileSync(store.path(GITHUB_APP_KEY_FILE), 'utf8');
        const installationId = url.searchParams.get('installation_id') ?? '';
        const { repositories } = await verifyInstallation(config.github.appId, pem, installationId, options.fetcher);
        const appId = config.github.appId;
        await commitConfig(latest => {
            if (latest.github?.appId !== appId) throw new GithubSetupError('The GitHub App changed while the installation was checked. Install again.');
            if (currentSetupStep(latest, keyExists()) !== 'install') throw new GithubSetupError('The installation step changed. Continue from here.');
            const env: Record<string, string> = { ...latest.env, GH_INSTALLATION_ID: installationId };
            return { ...latest, env, repositories };
        });
        log(`fly-launch: GitHub App installed (installation ${installationId}, ${repositories.length} repositories)`);
        redirect(response, '/setup');
    };

    const isAdminStep = (config: LaunchConfig): boolean =>
        !config.completedAt && currentSetupStep(config, keyExists()) === 'admin';

    const startSignIn: Route = ({ response, config }) => {
        const clientId = config.env.GH_OAUTH_CLIENT_ID;
        const location = isAdminStep(config) && config.github && clientId
            ? githubOAuthAuthorizeUrl(clientId, adminCallback, issueState('admin'))
            : '/setup';
        redirect(response, location);
    };

    const adminSignedIn: Route = async ({ response, url, config }) => {
        if (!config.github || !isAdminStep(config)) return redirect(response, '/setup');
        if (!takeState(url.searchParams.get('state'), 'admin')) throw new GithubSetupError('This sign-in link is not from this setup session. Sign in again.');
        const { GH_OAUTH_CLIENT_ID: clientId, GH_OAUTH_CLIENT_SECRET: clientSecret, GH_INSTALLATION_ID: installationId } = config.env;
        if (!clientId || !clientSecret) throw new GithubSetupError('Create the GitHub App first.');
        const admin = await signInAdministrator({ clientId, clientSecret }, url.searchParams.get('code') ?? '', adminCallback, options.fetcher);
        await commitConfig(latest => {
            if (!isAdminStep(latest) || latest.github?.appId !== config.github?.appId
                || latest.env.GH_INSTALLATION_ID !== installationId
                || latest.env.GH_OAUTH_CLIENT_ID !== clientId || latest.env.GH_OAUTH_CLIENT_SECRET !== clientSecret) {
                throw new GithubSetupError('The sign-in step changed. Continue from here.');
            }
            return { ...latest, admin, env: { ...latest.env, PROPR_ADMIN_USERS: admin.login } };
        });
        log(`fly-launch: first administrator is ${admin.login}`);
        redirect(response, '/setup');
    };

    const saveRuntime: Route = async ({ request, response, config, step }) => {
        if (step !== 'runtime' && step !== 'finish') return redirect(response, '/setup');
        const form = await readForm(request);
        const field = (name: string): string | undefined => form.get(name) ?? undefined;
        const runtime = (field('runtime') ?? '') as LaunchRuntime;
        const result = await validateRuntimeChoice({
            runtime, spritesToken: field('spritesToken'), flyApp: field('flyApp'), flyToken: field('flyToken'),
            flyImage: field('flyImage'), flyMachinesMax: field('flyMachinesMax'),
        }, { controlPlaneApp: options.controlPlaneApp, spritesPrefix: spritesPrefix() }, options.validators);
        if (!result.ok) {
            const kept = { runtime, flyApp: field('flyApp'), flyImage: field('flyImage'), flyMachinesMax: field('flyMachinesMax') };
            return send(response, 400, await showRuntime(config, result.error, kept));
        }
        await commitConfig(latest => {
            const latestStep = currentSetupStep(latest, keyExists());
            if (latestStep !== 'runtime' && latestStep !== 'finish') throw new GithubSetupError('An earlier setup step changed while the runtime was checked. Continue from here.');
            const env = { ...latest.env };
            for (const key of RUNTIME_ENV_KEYS) delete env[key];
            const next: LaunchConfig = { ...latest, runtime, env: { ...env, ...result.env } };
            if (result.summary) next.runtimeCheck = result.summary;
            else delete next.runtimeCheck;
            return next;
        });
        log(`fly-launch: agent runtime ${runtime} checked and saved`);
        redirect(response, '/setup');
    };

    /**
     * Idle shutdown on the ProPR App path: Connect must know where to wake the
     * stopped Machine, or GitHub events would wait until a browser starts it.
     */
    const registerWake = async (config: LaunchConfig): Promise<string | undefined> => {
        const relayToken = config.env.PROPR_GH_RELAY_TOKEN;
        if (!config.connect || !relayToken) return undefined;
        const wakeUrl = `${publicUrl}/wake`;
        try {
            await registerWakeTarget({ relayUrl: config.env.PROPR_GH_RELAY_URL || relayUrl, bearer: relayToken, fetcher: options.fetcher ?? fetch }, wakeUrl);
        } catch (error) {
            throw new GithubSetupError(`ProPR Connect could not register this instance's wake URL (${(error as Error).message}) Uncheck “Sleep when idle to save Fly compute” or try again.`);
        }
        return wakeUrl;
    };

    const finishSetup: Route = async ({ request, response, url, config, step }) => {
        if (step !== 'finish') return redirect(response, '/setup');
        const repositories = config.repositories ?? [];
        // Allow submitting every offered checkbox while keeping the request size bounded.
        const encodedChoices = new URLSearchParams(repositories.map<[string, string]>(repository => ['repository', repository]));
        const form = await readForm(request, encodedChoices.toString().length);
        const available = new Set(repositories);
        const selected = new Set(form.getAll('repository'));
        const idle = form.get('idleShutdown') === 'on';
        let final: LaunchConfig;
        try {
            if (!selected.isSubsetOf(available)) throw new GithubSetupError('Choose repositories from this GitHub App installation.');
            const wakeTarget = idle ? await registerWake(config) : undefined;
            final = await commitConfig(latest => {
                if (currentSetupStep(latest, keyExists()) !== 'finish') throw new GithubSetupError('An earlier setup step changed. Check it and finish again.');
                const env = { ...latest.env };
                delete env.PROPR_IDLE_SHUTDOWN;
                delete env.PROPR_IDLE_SHUTDOWN_AFTER;
                if (idle) Object.assign(env, { PROPR_IDLE_SHUTDOWN: 'on', PROPR_IDLE_SHUTDOWN_AFTER: FLY_LAUNCH_IDLE_SHUTDOWN_AFTER });
                const connect = latest.connect && wakeTarget ? { ...latest.connect, wakeTarget } : latest.connect;
                return { ...latest, env, ...(connect ? { connect } : {}), selectedRepositories: [...selected], completedAt: new Date().toISOString() };
            });
        } catch (error) {
            if (error instanceof SetupCompletedError) throw error;
            const latest = readLaunchConfig(store);
            if (currentSetupStep(latest, keyExists()) !== 'finish') throw error;
            return send(response, 400, showFinish(latest, setupErrorMessage(error, url.pathname), selected, idle));
        }
        access.close();
        done = true;
        const dashboardCookie = final.connect && final.admin && options.dashboardSession?.issue(final.admin, secureCookie);
        const signIn = dashboardCookie ? { url: FLY_SETUP_SESSION_PATH, nonce: randomBytes(16).toString('base64') } : undefined;
        if (dashboardCookie) response.setHeader('Set-Cookie', dashboardCookie);
        log(`fly-launch: setup complete (idle shutdown ${idle ? 'on' : 'off'}); starting ProPR`);
        // Setup is complete once `completedAt` is stored, whatever happens to this answer:
        // settle when it is sent, when its connection closes, or now if the browser already
        // left (a destroyed response emits neither 'finish' nor 'close' again).
        const settle = (): void => finish(final);
        response.once('finish', settle);
        response.once('close', settle);
        // The wizard server closes after this answer; the browser must not reuse the connection.
        response.shouldKeepAlive = false;
        send(response, 200, startingPage(instance, signIn), { nonce: signIn?.nonce, connectToSelf: Boolean(signIn) });
        if (response.destroyed || response.closed) settle();
    };

    const routes: Record<string, Route> = {
        ...hosted.routes,
        'GET /setup': async ({ response, config }) => send(response, 200, await stepPage(config), { hostedConnect: hosted.enabled }),
        'POST /setup/github/start': startManifest,
        [`GET ${SETUP_PATHS.created}`]: manifestCreated,
        'GET /setup/github/install': startInstall,
        [`GET ${SETUP_PATHS.installed}`]: installed,
        'POST /setup/connect/enroll': connectRoutes.enrollInstance,
        'POST /setup/connect/device': connectRoutes.startDeviceSignIn,
        'GET /setup/connect/device': connectRoutes.deviceSignInProgress,
        'POST /setup/connect/device/cancel': connectRoutes.cancelDeviceSignIn,
        'POST /setup/admin/confirm': connectRoutes.confirmAdministrator,
        'POST /setup/admin/device': connectRoutes.startAdminDevice,
        'GET /setup/admin/device': connectRoutes.adminDeviceProgress,
        'POST /setup/admin/device/cancel': connectRoutes.cancelAdminDevice,
        'GET /setup/github/signin': startSignIn,
        [`GET ${SETUP_PATHS.admin}`]: adminSignedIn,
        'POST /setup/runtime': saveRuntime,
        'POST /setup/finish': finishSetup,
    };

    let activeClaimantRoutes = 0;
    let exclusiveHostedCallback = false;
    async function claimantRoute(request: IncomingMessage, response: ServerResponse, url: URL): Promise<void> {
        const config = readLaunchConfig(store);
        const route = routes[`${request.method} ${url.pathname}`];
        if (!route) return redirect(response, '/setup');
        // Do not let a queued token/own-App write race activation or a new takeover.
        const exclusive = hosted.exclusive(url.pathname);
        if (exclusiveHostedCallback || (exclusive && activeClaimantRoutes)) return redirect(response, '/setup');
        hosted.onClaimantRoute(url.pathname);
        if (exclusive) exclusiveHostedCallback = true;
        activeClaimantRoutes++;
        try {
            await route({ request, response, url, config, step: currentSetupStep(config, keyExists()) });
        } catch (error) {
            if (error instanceof SetupCompletedError) {
                log('fly-launch: a setup step finished after setup was completed; its result was not saved');
                return send(response, 409, setupCompletedPage(instance));
            }
            const message = setupErrorMessage(error, url.pathname);
            if (exclusive) return send(response, 400, hostedCallbackErrorPage(instance, message));
            send(response, 400, await stepPage(readLaunchConfig(store), message, url.pathname.startsWith('/setup/connect/') ? 'connect' : 'own-app'), { hostedConnect: hosted.enabled });
        } finally { activeClaimantRoutes--; if (exclusive) exclusiveHostedCallback = false; }
    }

    async function claimRoute(request: IncomingMessage, response: ServerResponse): Promise<void> {
        let code = '';
        try { code = (await readForm(request)).get('code') ?? ''; } catch { /* oversized: treated as a wrong code */ }
        const result = access.claim(code);
        if (result.ok) {
            log('fly-launch: setup claimed by a browser; the setup code no longer works');
            const cookie = `${SETUP_CLAIM_COOKIE}=${result.token}; Path=/setup; HttpOnly; SameSite=Lax; Max-Age=86400${secureCookie ? '; Secure' : ''}`;
            return redirect(response, '/setup', cookie);
        }
        if (result.reason === 'already_claimed') return send(response, 403, claimedElsewherePage(instance));
        const limited = result.reason === 'rate_limited';
        send(response, limited ? 429 : 400, claimPage(instance, limited ? 'Too many wrong codes. Wait a minute and try again.' : 'That code is not valid. Copy the latest code from the logs.'));
    }

    /** /health and everything outside /setup while the wizard runs. */
    function outsideSetup(request: IncomingMessage, response: ServerResponse, url: URL): boolean {
        if (sendSetupAsset(request, response, url)) return true;
        if (url.pathname === '/health') {
            response.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
            response.end(JSON.stringify({ status: 'ok', setup: done ? 'complete' : 'pending' }));
            return true;
        }
        if (done) {
            send(response, 503, startingPage(instance));
            return true;
        }
        if (url.pathname.startsWith('/setup')) return false;
        if (request.method === 'GET' || request.method === 'HEAD') {
            redirect(response, '/setup');
        } else {
            response.writeHead(503, { 'Content-Type': 'text/plain', 'Retry-After': '60' });
            response.end('ProPR is not set up yet.');
        }
        return true;
    }

    async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
        const url = new URL(request.url ?? '/', origin);
        if (hosted.prepare(request, response, url, done)) return;
        if (outsideSetup(request, response, url)) return;
        const requestOrigin = request.headers.origin;
        if (request.method === 'POST' && requestOrigin !== origin
            && (requestOrigin || url.pathname === '/setup/connect/hosted' || url.pathname === '/setup/admin/hosted')) {
            return send(response, 403, claimPage(instance, 'This form must be sent from the instance itself.'));
        }
        if (access.isClaimant(readCookie(request, SETUP_CLAIM_COOKIE))) return claimantRoute(request, response, url);
        if (hosted.exclusive(url.pathname)) {
            return send(response, 403, hostedCallbackErrorPage(instance, 'Open setup in the browser that claimed this instance.'));
        }
        if (access.claimed()) return send(response, 403, claimedElsewherePage(instance));
        if (request.method === 'POST' && url.pathname === '/setup/claim') return claimRoute(request, response);
        send(response, 200, claimPage(instance));
    }

    return { handle, completed };
}

/** How long in-flight wizard requests get to answer after Finish before their connections are cut. */
export const SETUP_WIZARD_CLOSE_GRACE_MS = 5_000;

export interface RunSetupWizardOptions extends SetupWizardOptions {
    host: string;
    port: number;
    /** Defaults to SETUP_WIZARD_CLOSE_GRACE_MS. */
    closeGraceMs?: number;
    /** Called with the bound port once the wizard listens (tests listen on port 0). */
    onListening?: (port: number) => void;
}

/**
 * Serve the wizard until setup is complete; resolves with the final config
 * once the server has closed. After Finish the listener closes at once (no
 * new connections; the port is free for the control plane), idle keep-alive
 * connections are closed, and requests still in flight, such as a runtime
 * check that was pending when Finish landed, may still send their answer
 * (409) on a connection that then closes. Whatever is left after the grace
 * period is cut, so shutdown stays bounded.
 */
export async function runSetupWizard(options: RunSetupWizardOptions): Promise<LaunchConfig> {
    const wizard = createSetupWizard(options);
    const inFlight = new Set<ServerResponse>();
    let closing = false;
    const server: Server = createServer((request, response) => {
        // Once closing, no connection is kept alive after its answer.
        if (closing) response.shouldKeepAlive = false;
        inFlight.add(response);
        response.once('close', () => inFlight.delete(response));
        wizard.handle(request, response).catch(() => {
            if (!response.headersSent) response.writeHead(500).end();
        });
    });
    await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(options.port, options.host, () => resolve());
    });
    options.onListening?.((server.address() as { port: number }).port);
    const config = await wizard.completed;
    closing = true;
    for (const response of inFlight) if (!response.headersSent) response.shouldKeepAlive = false;
    await new Promise<void>(resolve => {
        const force = setTimeout(() => server.closeAllConnections(), options.closeGraceMs ?? SETUP_WIZARD_CLOSE_GRACE_MS);
        server.close(() => { clearTimeout(force); resolve(); });
        server.closeIdleConnections();
    });
    return config;
}
