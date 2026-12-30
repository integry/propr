/**
 * Fly dashboard launch (#3827): the first-visit setup wizard over HTTP, with
 * GitHub and the runtime checks faked. Covers access control (setup code,
 * single claim, wizard closed once done) and storing the manifest-flow
 * credentials. Run with: npx tsx --test test/flyLaunchWizard.test.ts
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, afterEach, test } from 'node:test';
import { readdirSync } from 'node:fs';
import { load } from 'cheerio';
import express from 'express';
import session from 'express-session';
import { Passport } from 'passport';
import { PROPR_APP_INSTALL_URL, storeConnectEnrollment, type ConnectEnrollment } from '../src/flyLaunch/connectSetup.ts';
import { storeManifestCredentials, type ManifestCredentials } from '../src/flyLaunch/githubSetup.ts';
import { applyLaunchEnv, GITHUB_APP_KEY_FILE, readLaunchConfig, setupRequired, writeLaunchConfig, type LaunchConfig } from '../src/flyLaunch/launchConfig.ts';
import { createLaunchStore, type LaunchStore } from '../src/flyLaunch/launchStore.ts';
import { createSetupAccess, SETUP_ACCESS_FILE, SETUP_CLAIM_COOKIE } from '../src/flyLaunch/setupAccess.ts';
import { resolveBrowserAuthMode } from '../packages/api/connectAuth.ts';
import { createFlySetupSession, FLY_SETUP_SESSION_PATH } from '../packages/api/flySetupSession.ts';
import { createSetupWizard, runSetupWizard, SETUP_WIZARD_CLOSE_GRACE_MS, type SetupWizardOptions } from '../src/flyLaunch/setupWizard.ts';
import { DEFAULT_AGENT_IMAGE, spritesNamePrefix, SPRITES_TOKENS_URL, type RuntimeValidators } from '../src/flyLaunch/runtimeValidation.ts';
import { WIZARD_SCRIPT } from '../src/flyLaunch/setupLayout.ts';
import { adminPage, claimPage, claimedElsewherePage, deviceCodePage, finishPage, githubPage, installPage, manifestRedirectPage, runtimePage, setupCompletedPage, startingPage } from '../src/flyLaunch/setupPages.ts';
import { PROPR_VERSION } from '@propr/shared';

const PUBLIC_URL = 'https://propr-test.fly.dev';
const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const PEM = privateKey.export({ type: 'pkcs1', format: 'pem' }).toString();

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
let closeDatabase: (() => Promise<void>) | undefined;
const dashboardData = mkdtempSync(join(tmpdir(), 'fly-launch-dashboard-'));
after(async () => {
    await closeDatabase?.();
    rmSync(dashboardData, { recursive: true, force: true });
});

function credentials(overrides: Partial<ManifestCredentials> = {}): ManifestCredentials {
    return {
        id: 42, slug: 'propr-test', html_url: 'https://github.com/apps/propr-test', owner: { login: 'octo' },
        pem: PEM, webhook_secret: 'hook-secret', client_id: 'Iv1.client', client_secret: 'client-secret', ...overrides,
    };
}

const USER_TOKEN = `github_pat_${'u'.repeat(40)}`;
const RELAY_TOKEN = 'prt_relay_secret_value';

/** The hosted relay (propr-routing), as the CLI's relay client sees it. */
interface RelayFake {
    installations: Array<{ installation_id: number; account_login: string; account_type: string }>;
    /** Status the named route answers instead of success. */
    fail: Partial<Record<'me' | 'enroll' | 'mint' | 'wake', number>>;
    /** Held until resolved, before POST /v1/relay-tokens answers. */
    holdEnroll?: Promise<void>;
    enrollStarted?: () => void;
    /** Held until resolved, before PUT /v1/wake-target answers. */
    holdWake?: Promise<void>;
    wakeStarted?: () => void;
    enrolled: Array<{ installation_id: number; label: string }>;
    revoked: Array<{ installation_id: number; token_id: string }>;
    wake: Array<{ url: string }>;
    /** `<route> <Authorization header>` for every relay call. */
    auth: string[];
}

function relayFake(overrides: Partial<RelayFake> = {}): RelayFake {
    return {
        installations: [{ installation_id: 77, account_login: 'octo', account_type: 'User' }],
        fail: {}, enrolled: [], revoked: [], wake: [], auth: [], ...overrides,
    };
}

async function relayRoute(relay: RelayFake, key: string, init: RequestInit | undefined, json: (body: unknown, status?: number) => Response): Promise<Response | undefined> {
    if (!key.includes('webhook.propr.dev/')) return undefined;
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    const auth = new Headers(init?.headers).get('authorization') ?? '';
    const failed = (route: keyof RelayFake['fail']) => relay.fail[route] && json({ error: { code: 'fake' } }, relay.fail[route]);
    const record = (route: string) => relay.auth.push(`${route} ${auth}`);
    switch (key) {
        case 'GET webhook.propr.dev/v1/auth/me':
            record('me');
            return failed('me') || json({ username: 'octo', installations: relay.installations });
        case 'POST webhook.propr.dev/v1/relay-tokens':
            record('enroll');
            relay.enrollStarted?.();
            await relay.holdEnroll;
            if (failed('enroll')) return failed('enroll') as Response;
            relay.enrolled.push(body);
            return json({ token: RELAY_TOKEN, token_id: 'tok-1', token_prefix: 'prt_rel', installation_id: body.installation_id, label: body.label }, 201);
        case 'POST webhook.propr.dev/v1/relay-tokens/revoke':
            record('revoke');
            relay.revoked.push(body);
            return json({ status: 'revoked', token_id: body.token_id });
        case 'POST webhook.propr.dev/v1/installation-token':
            record('mint');
            return failed('mint') || json({ token: 'ghs_relay_installation', expires_at: new Date(Date.now() + 3600_000).toISOString() });
        case 'PUT webhook.propr.dev/v1/wake-target':
            record('wake');
            relay.wakeStarted?.();
            await relay.holdWake;
            if (failed('wake')) return failed('wake') as Response;
            relay.wake.push(body);
            return json({ wake_target: { token_id: 'tok-1', url: body.url, secret: 'pws_generated' } });
        default: return undefined;
    }
}

const DEVICE_CODE = 'device-code-secret-0123456789';
const USER_CODE = 'WDJB-MJHT';
const DEVICE_USER_TOKEN = `ghu_${'d'.repeat(36)}`;

/** GitHub's device flow for the shared ProPR App. */
interface DeviceFake {
    disabled?: boolean;
    /** What each token poll answers, in order; `pending` once they run out. */
    polls: Array<'pending' | 'slow_down' | 'token' | 'expired_token' | 'access_denied'>;
    started: string[];
    tokenPolls: number;
    userInstallations?: number[];
    checkInstallations?: () => Promise<void>;
    profile?: () => Promise<{ login: string; id: number }>;
}

function deviceFake(overrides: Partial<DeviceFake> = {}): DeviceFake {
    return { polls: [], started: [], tokenPolls: 0, ...overrides };
}

function deviceRoute(device: DeviceFake, key: string, init: RequestInit | undefined, json: (body: unknown, status?: number) => Response): Response | undefined {
    const form = new URLSearchParams(typeof init?.body === 'string' ? init.body : '');
    if (key === 'POST github.com/login/device/code') {
        device.started.push(form.get('client_id') ?? '');
        if (device.disabled) return json({ error: 'device_flow_disabled', error_description: 'Device Flow must be explicitly enabled for this App' }, 400);
        return json({ device_code: DEVICE_CODE, user_code: USER_CODE, verification_uri: 'https://github.com/login/device', expires_in: 900, interval: 5 });
    }
    if (key === 'POST github.com/login/oauth/access_token' && form.get('grant_type') === 'urn:ietf:params:oauth:grant-type:device_code') {
        assert.equal(form.get('device_code'), DEVICE_CODE);
        device.tokenPolls++;
        const next = device.polls.shift() ?? 'pending';
        if (next === 'token') return json({ access_token: DEVICE_USER_TOKEN, token_type: 'bearer', scope: '' });
        if (next === 'slow_down') return json({ error: 'slow_down', interval: 10 });
        return json({ error: next === 'pending' ? 'authorization_pending' : next });
    }
    return undefined;
}

/** What GET /installation/repositories serves, 100 per page like GitHub. */
const DEFAULT_REPOSITORIES = ['octo/repo', 'octo/other'];

function fakeGithub(calls: string[], relay: RelayFake = relayFake(), device: DeviceFake = deviceFake(), repositories: string[] = DEFAULT_REPOSITORIES, githubResponse?: WizardOverrides['githubResponse']): typeof fetch {
    return (async (input: string | URL | Request, init?: RequestInit) => {
        const url = new URL(String(input));
        const key = `${init?.method ?? 'GET'} ${url.host}${url.pathname}`;
        calls.push(key);
        const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
        const relayed = await relayRoute(relay, key, init, json);
        if (relayed) return relayed;
        const deviced = deviceRoute(device, key, init, json);
        if (deviced) return deviced;
        const overridden = await githubResponse?.(key);
        if (overridden) return overridden;
        switch (key) {
            case 'POST api.github.com/app-manifests/manifest-code/conversions': return json(credentials(), 201);
            case 'GET api.github.com/app/installations/7': return json({ id: 7, app_id: 42 });
            case 'GET api.github.com/app/installations/8': return json({ id: 8, app_id: 99 });
            case 'POST api.github.com/app/installations/7/access_tokens': return json({ token: 'ghs_installation' }, 201);
            case 'GET api.github.com/installation/repositories': {
                assert.equal(url.searchParams.get('per_page'), '100');
                const page = Number(url.searchParams.get('page'));
                return json({ total_count: repositories.length, repositories: repositories.slice((page - 1) * 100, page * 100).map(full_name => ({ full_name })) });
            }
            case 'POST github.com/login/oauth/access_token': return json({ access_token: 'gho_user' });
            case 'GET api.github.com/user': return json(await device.profile?.() ?? { login: 'Octo', id: 1001 });
            case 'GET api.github.com/user/installations':
                assert.ok([DEVICE_USER_TOKEN, USER_TOKEN].some(token => new Headers(init?.headers).get('authorization') === `Bearer ${token}`));
                await device.checkInstallations?.();
                return json({ installations: (device.userInstallations ?? [77]).map(id => ({ id })) });
            default: return json({ message: 'not found' }, 404);
        }
    }) as typeof fetch;
}

interface Harness {
    store: LaunchStore;
    relay: RelayFake;
    device: DeviceFake;
    /** Moves the device sign-in's clock forward. */
    advance(ms: number): void;
    options: SetupWizardOptions;
    /** Resolves with the final config: on Finish, or (`run`) once runSetupWizard has closed its server. */
    completed: Promise<LaunchConfig>;
    port: number;
    calls: string[];
    logs: string[];
    code: string;
    request(path: string, options?: { method?: string; form?: Record<string, string>; cookie?: string; origin?: string; signal?: AbortSignal }): Promise<Response>;
}

/**
 * `run: true` serves through the real runSetupWizard lifecycle (listen, Finish,
 * bounded close) instead of a test server around createSetupWizard.
 */
interface WizardOverrides {
    hostedGates?: SetupWizardOptions['hostedGates'];
    hostedFetch?: typeof fetch;
    validators?: Partial<RuntimeValidators>;
    run?: boolean;
    closeGraceMs?: number;
    relay?: RelayFake;
    device?: DeviceFake;
    relayUrl?: string;
    deviceClientId?: string;
    /** Reuse a volume (a restart); the claim on it carries over. */
    store?: LaunchStore;
    countMachines?: () => Promise<number | undefined>;
    /** The installation's repositories; two by default. */
    repositories?: string[];
    githubResponse?: (key: string) => Response | Promise<Response> | undefined;
    dashboardSession?: boolean;
}

async function startWizard(overrides: WizardOverrides = {}): Promise<Harness> {
    let store = overrides.store;
    if (!store) {
        const root = mkdtempSync(join(tmpdir(), 'fly-launch-wizard-'));
        cleanups.push(() => rmSync(root, { recursive: true, force: true }));
        store = createLaunchStore(join(root, 'fly-launch'));
    }
    const access = createSetupAccess(store);
    const code = access.issueCode()!;
    const relay = overrides.relay ?? relayFake();
    const device = overrides.device ?? deviceFake();
    let clock = Date.now();
    const calls: string[] = [];
    const logs: string[] = [];
    const options: SetupWizardOptions = {
        store, access, publicUrl: PUBLIC_URL, controlPlaneApp: 'propr-test', labelHost: 'machine-1', hostedGates: overrides.hostedGates, fetcher: overrides.hostedFetch ?? fakeGithub(calls, relay, device, overrides.repositories, overrides.githubResponse), log: message => logs.push(message),
        now: () => clock,
        dashboardSession: overrides.dashboardSession ? createFlySetupSession(() => clock) : undefined,
        ...(overrides.relayUrl ? { relayUrl: overrides.relayUrl } : {}),
        ...(overrides.deviceClientId ? { deviceClientId: overrides.deviceClientId } : {}),
        dataDir: mkdtempSync(join(tmpdir(), 'fly-launch-data-')), countMachines: overrides.countMachines ?? (async () => undefined),
        validators: {
            sprites: async token => { if (token !== 'good-sprites') throw new Error('401'); },
            flyApp: async (app, token) => (app === 'propr-agents' && token === 'FlyV1 agent' ? 200 : 403),
            ...overrides.validators,
        },
    };
    let port: number;
    let completed: Promise<LaunchConfig>;
    if (overrides.run) {
        let listening!: (port: number) => void;
        const bound = new Promise<number>(resolve => { listening = resolve; });
        completed = runSetupWizard({ ...options, host: '127.0.0.1', port: 0, closeGraceMs: overrides.closeGraceMs, onListening: listening });
        completed.catch(() => undefined);
        port = await Promise.race([bound, completed.then(() => { throw new Error('the wizard closed before listening'); })]);
    } else {
        const wizard = createSetupWizard(options);
        completed = wizard.completed;
        const server: Server = createServer((req, res) => { void wizard.handle(req, res); });
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
        cleanups.push(() => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }));
        port = (server.address() as { port: number }).port;
    }
    const base = `http://127.0.0.1:${port}`;
    return {
        store, relay, device, options, completed, port, calls, logs, code,
        advance(ms) { clock += ms; },
        request(path, options = {}) {
            const headers: Record<string, string> = {};
            if (options.cookie) headers.Cookie = options.cookie;
            if (options.form) headers['Content-Type'] = 'application/x-www-form-urlencoded';
            if (options.method === 'POST') headers.Origin = options.origin ?? PUBLIC_URL;
            return fetch(`${base}${path}`, {
                method: options.method ?? 'GET', headers, redirect: 'manual', signal: options.signal,
                body: options.form ? new URLSearchParams(options.form).toString() : undefined,
            });
        },
    };
}

async function claim(h: Harness): Promise<string> {
    const response = await h.request('/setup/claim', { method: 'POST', form: { code: h.code } });
    assert.equal(response.status, 303);
    const setCookie = response.headers.get('set-cookie')!;
    assert.match(setCookie, /HttpOnly/);
    assert.match(setCookie, /SameSite=Lax/);
    assert.match(setCookie, /Secure/);
    return setCookie.split(';')[0];
}

const stateIn = (text: string): string => /state=([A-Za-z0-9_-]+)/.exec(text.replace(/&amp;/g, '&'))![1];

test('an unclaimed instance shows only the code form; health stays up; other paths send to /setup', async () => {
    const h = await startWizard();
    const page = await (await h.request('/setup')).text();
    assert.match(page, /Enter the setup code/);
    assert.equal((await h.request('/health')).status, 200);
    const other = await h.request('/settings');
    assert.equal(other.status, 303);
    assert.equal(other.headers.get('location'), '/setup');
    assert.equal((await h.request('/webhook', { method: 'POST' })).status, 503);
    // Steps are refused without the claim, even straight to a callback.
    assert.match(await (await h.request('/setup/github/created?code=manifest-code&state=x')).text(), /Enter the setup code/);
    assert.equal(h.calls.length, 0);
});

test('a wrong code does not claim; the right code claims once and a second browser is shut out', async () => {
    const h = await startWizard();
    const form = await h.request('/setup');
    // Under no-referrer browsers send `Origin: null` with the form POST, which the origin check refuses.
    assert.equal(form.headers.get('referrer-policy'), 'same-origin');
    const wrong = await h.request('/setup/claim', { method: 'POST', form: { code: 'AAAA-AAAA-AAAA' } });
    assert.equal(wrong.status, 400);
    assert.equal(wrong.headers.get('set-cookie'), null);
    const cookie = await claim(h);
    assert.match(await (await h.request('/setup', { cookie })).text(), /Connect GitHub/);
    const stranger = await h.request('/setup/claim', { method: 'POST', form: { code: h.code } });
    assert.equal(stranger.status, 403);
    assert.equal((await h.request('/setup')).status, 403);
    assert.equal((await h.request('/setup', { cookie: `${SETUP_CLAIM_COOKIE}=forged` })).status, 403);
});

test('POSTs from another origin are refused', async () => {
    const h = await startWizard();
    const response = await h.request('/setup/claim', { method: 'POST', form: { code: h.code }, origin: 'https://evil.example' });
    assert.equal(response.status, 403);
    assert.equal(response.headers.get('set-cookie'), null);
});

test('the full wizard: manifest flow, install, administrator, runtime, finish; then it is closed for good', async () => {
    const h = await startWizard();
    const cookie = await claim(h);

    // 1. The manifest form posts to GitHub with this instance's URLs and a state.
    const start = await h.request('/setup/github/start', { method: 'POST', cookie, form: { org: '', name: 'ProPR test' } });
    const startPage = await start.text();
    assert.match(start.headers.get('content-security-policy')!, /script-src 'self' 'nonce-/);
    assert.match(startPage, /action="https:\/\/github.com\/settings\/apps\/new\?state=/);
    const manifest = JSON.parse(/name="manifest" value="([^"]+)"/.exec(startPage)![1].replace(/&quot;/g, '"').replace(/&amp;/g, '&'));
    assert.equal(manifest.name, 'ProPR test');
    assert.equal(manifest.hook_attributes.url, `${PUBLIC_URL}/webhook`);
    assert.deepEqual(manifest.callback_urls, [`${PUBLIC_URL}/api/auth/github/callback`, `${PUBLIC_URL}/setup/github/admin`]);
    assert.equal(manifest.redirect_url, `${PUBLIC_URL}/setup/github/created`);
    assert.equal(manifest.setup_url, `${PUBLIC_URL}/setup/github/installed`);
    const manifestState = stateIn(startPage);

    // A callback with a state this wizard did not issue is refused before GitHub is called.
    assert.equal((await h.request('/setup/github/created?code=manifest-code&state=forged', { cookie })).status, 400);
    assert.equal(h.calls.length, 0);

    // 2. GitHub returns to the instance; the conversion is stored and the install page opens.
    const created = await h.request(`/setup/github/created?code=manifest-code&state=${manifestState}`, { cookie });
    assert.equal(created.status, 303);
    assert.match(created.headers.get('location')!, /^https:\/\/github.com\/apps\/propr-test\/installations\/new\?state=/);
    const keyPath = h.store.path(GITHUB_APP_KEY_FILE);
    assert.equal(readFileSync(keyPath, 'utf8'), PEM);
    assert.equal(statSync(keyPath).mode & 0o777, 0o600);
    assert.equal((await h.request(`/setup/github/created?code=manifest-code&state=${manifestState}`, { cookie })).status, 400, 'state is single use');

    // 3. An installation of another App is refused; this App's installation is stored with its repositories.
    const install = await h.request('/setup/github/install', { cookie });
    const otherApp = await h.request(`/setup/github/installed?installation_id=8&setup_action=install&state=${stateIn(install.headers.get('location')!)}`, { cookie });
    assert.equal(otherApp.status, 400);
    assert.match(await otherApp.text(), /different GitHub App/);
    const again = await h.request('/setup/github/install', { cookie });
    const installed = await h.request(`/setup/github/installed?installation_id=7&setup_action=install&state=${stateIn(again.headers.get('location')!)}`, { cookie });
    assert.equal(installed.status, 303);
    const summary = await (await h.request('/setup', { cookie })).text();
    const $summary = load(summary);
    assert.equal($summary('.notice strong').text(), '✓ App installed');
    assert.deepEqual($summary('.notice .hint li').map((_, item) => $summary(item).text()).get(), DEFAULT_REPOSITORIES);
    assert.doesNotMatch(summary, /ProPR will monitor every repository/);

    // 4. The administrator signs in with the App's OAuth client.
    const signin = await h.request('/setup/github/signin', { cookie });
    const authorize = new URL(signin.headers.get('location')!);
    assert.equal(authorize.origin + authorize.pathname, 'https://github.com/login/oauth/authorize');
    assert.equal(authorize.searchParams.get('client_id'), 'Iv1.client');
    assert.equal(authorize.searchParams.get('redirect_uri'), `${PUBLIC_URL}/setup/github/admin`);
    assert.equal((await h.request(`/setup/github/admin?code=oauth-code&state=${authorize.searchParams.get('state')}`, { cookie })).status, 303);

    // 5. Runtime choices are validated before they are saved.
    const badSprites = await h.request('/setup/runtime', { method: 'POST', cookie, form: { runtime: 'sprites', spritesToken: 'bad' } });
    assert.equal(badSprites.status, 400);
    const badFly = await h.request('/setup/runtime', { method: 'POST', cookie, form: { runtime: 'fly-machines', flyApp: 'propr-test', flyToken: 'x', flyImage: 'registry.fly.io/propr-test:latest' } });
    const badFlyPage = await badFly.text();
    assert.match(badFlyPage, /separate Fly app/);
    assert.match(badFlyPage, /value="fly-machines" checked/, 'the chosen runtime stays selected');
    assert.match(badFlyPage, /id="flyApp"[^>]*value="propr-test"/);
    assert.doesNotMatch(badFlyPage, /id="flyToken"[^>]*value=/, 'tokens are never rendered back');
    const fly = await h.request('/setup/runtime', {
        method: 'POST', cookie,
        form: { runtime: 'fly-machines', flyApp: 'propr-agents', flyToken: 'FlyV1 agent', flyImage: `registry.fly.io/propr-agents@sha256:${'a'.repeat(64)}`, flyMachinesMax: '2' },
    });
    assert.equal(fly.status, 303);
    const sprites = await h.request('/setup/runtime', { method: 'POST', cookie, form: { runtime: 'sprites', spritesToken: 'good-sprites' } });
    assert.equal(sprites.status, 303);
    const finishPage = await (await h.request('/setup', { cookie })).text();
    assert.match(finishPage, /Agent runtime: <strong>Sprites/);
    assert.match(finishPage, /name="repository" value="octo\/repo">/);
    assert.match(finishPage, /name="idleShutdown" value="on" aria-describedby="idle-shutdown-hint" checked> Sleep when idle to save Fly compute/);
    assert.match(finishPage, /Your settings are kept when ProPR sleeps or restarts/);
    assert.match(finishPage, /After 15 minutes without work, the Machine stops and uses less of your Fly allowance/);
    assert.match(finishPage, /A GitHub event or opening the dashboard wakes it in about 10–20 seconds/);
    assert.match(finishPage, /GitHub webhooks wake the Machine directly/);
    assert.match(finishPage, /A browser tab polling the dashboard keeps it awake/);
    assert.ok(!finishPage.includes('good-sprites'), 'tokens are never echoed');

    // 6. Finish with the default idle shutdown setting; the wizard completes and closes.
    const done = await h.request('/setup/finish', { method: 'POST', cookie, form: { idleShutdown: 'on' } });
    assert.equal(done.status, 200);
    const final = await h.completed;
    assert.ok(final.completedAt);
    assert.equal(existsSync(h.store.path(SETUP_ACCESS_FILE)), false);
    assert.equal((await h.request('/setup', { cookie })).status, 503);

    const config = readLaunchConfig(h.store);
    assert.equal(setupRequired(config, {}), false, 'the wizard never starts again');
    assert.equal(config.env.GH_APP_ID, '42');
    assert.equal(config.env.GH_INSTALLATION_ID, '7');
    assert.deepEqual(config.repositories, DEFAULT_REPOSITORIES);
    assert.deepEqual(config.selectedRepositories, []);
    assert.equal(config.env.GITHUB_REPOS_TO_MONITOR, undefined);
    assert.equal(config.env.PROPR_ADMIN_USERS, 'Octo');
    assert.equal(config.env.PROPR_AGENT_RUNTIME, 'sprites');
    assert.equal(config.env.SPRITES_TOKEN, 'good-sprites');
    assert.equal(config.env.PROPR_FLY_API_TOKEN, undefined, 'the earlier runtime choice is cleared');
    assert.equal(config.env.PROPR_IDLE_SHUTDOWN, 'on');
    assert.equal(config.env.PROPR_IDLE_SHUTDOWN_AFTER, '15m');
    assert.equal(statSync(h.store.path('config.json')).mode & 0o777, 0o600);

    const logged = h.logs.join('\n');
    for (const secret of ['hook-secret', 'client-secret', 'good-sprites', 'FlyV1 agent', 'gho_user', 'ghs_installation', h.code]) {
        assert.ok(!logged.includes(secret), `logs must not contain ${secret}`);
    }
});

/** Claim, create and install the App, and sign the administrator in: the wizard is at the runtime step. */
async function throughAdministrator(h: Harness): Promise<string> {
    const cookie = await claim(h);
    const start = await (await h.request('/setup/github/start', { method: 'POST', cookie, form: { org: '' } })).text();
    assert.equal((await h.request(`/setup/github/created?code=manifest-code&state=${stateIn(start)}`, { cookie })).status, 303);
    const install = await h.request('/setup/github/install', { cookie });
    assert.equal((await h.request(`/setup/github/installed?installation_id=7&state=${stateIn(install.headers.get('location')!)}`, { cookie })).status, 303);
    const signin = new URL((await h.request('/setup/github/signin', { cookie })).headers.get('location')!);
    assert.equal((await h.request(`/setup/github/admin?code=oauth-code&state=${signin.searchParams.get('state')}`, { cookie })).status, 303);
    return cookie;
}

/** A Sprites check that holds until released; `started` resolves once a check is waiting. */
function heldSpritesCheck(): { started: Promise<void>; release: () => void; validators: Partial<RuntimeValidators> } {
    let checking!: () => void;
    let release!: () => void;
    const started = new Promise<void>(resolve => { checking = resolve; });
    const held = new Promise<void>(resolve => { release = resolve; });
    return { started, release, validators: { sprites: async () => { checking(); await held; } } };
}

/** Whether a fresh TCP connection to the port is refused (the listener is closed). */
function refused(port: number): Promise<boolean> {
    return new Promise(resolve => {
        const socket = connect(port, '127.0.0.1');
        socket.once('connect', () => { socket.destroy(); resolve(false); });
        socket.once('error', error => resolve((error as NodeJS.ErrnoException).code === 'ECONNREFUSED'));
    });
}

async function eventuallyRefused(port: number): Promise<void> {
    for (let attempt = 0; attempt < 100; attempt++) {
        if (await refused(port)) return;
        await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.fail('the wizard still accepts connections after Finish');
}

const pendingMarker = Symbol('pending');
const isPending = async (promise: Promise<unknown>): Promise<boolean> =>
    (await Promise.race([promise, new Promise(resolve => setImmediate(() => resolve(pendingMarker)))])) === pendingMarker;

test('a runtime save still checking when Finish completes is refused with 409 and does not undo the finish', async () => {
    const check = heldSpritesCheck();
    // The real runSetupWizard lifecycle; the grace is far longer than the test may take, so only the drain can end it.
    const h = await startWizard({ run: true, closeGraceMs: 60_000, validators: check.validators });
    const cookie = await throughAdministrator(h);
    assert.equal((await h.request('/setup/runtime', { method: 'POST', cookie, form: { runtime: 'none' } })).status, 303);

    // A second runtime choice is still being checked when Finish is sent.
    const pendingSave = h.request('/setup/runtime', { method: 'POST', cookie, form: { runtime: 'sprites', spritesToken: 'late-sprites' } });
    await check.started;
    const done = await h.request('/setup/finish', { method: 'POST', cookie, form: {} });
    assert.equal(done.status, 200);
    assert.equal(done.headers.get('connection'), 'close');
    const finished = readLaunchConfig(h.store);
    assert.ok(finished.completedAt);

    // After Finish no new connection is accepted, but the server waits for the pending check.
    await eventuallyRefused(h.port);
    assert.ok(await isPending(h.completed), 'runSetupWizard waits for the in-flight request');

    const released = Date.now();
    check.release();
    const late = await pendingSave;
    assert.equal(late.status, 409);
    assert.equal(late.headers.get('connection'), 'close');
    assert.match(await late.text(), /Setup already completed/);
    assert.match(h.logs.join('\n'), /its result was not saved/);

    const final = await h.completed;
    assert.ok(Date.now() - released < 5_000, 'the server closes once the last answer is sent, not at the grace deadline');
    assert.deepEqual(final, finished);

    const stored = readLaunchConfig(h.store);
    assert.equal(stored.completedAt, final.completedAt, 'the late save keeps completedAt');
    assert.deepEqual(stored, final, 'nothing of the late save is stored');
    assert.equal(stored.runtime, 'none');
    assert.equal(stored.env.SPRITES_TOKEN, undefined);
    assert.equal(setupRequired(readLaunchConfig(h.store), {}), false, 'the wizard does not start again on restart');
});

test('after Finish a request that never answers is cut at the grace deadline, so shutdown stays bounded', async () => {
    const check = heldSpritesCheck();
    cleanups.push(() => check.release());
    const h = await startWizard({ run: true, closeGraceMs: 300, validators: check.validators });
    assert.ok(SETUP_WIZARD_CLOSE_GRACE_MS <= 10_000, 'the default grace is a few seconds');
    const cookie = await throughAdministrator(h);
    assert.equal((await h.request('/setup/runtime', { method: 'POST', cookie, form: { runtime: 'none' } })).status, 303);

    const pendingSave = h.request('/setup/runtime', { method: 'POST', cookie, form: { runtime: 'sprites', spritesToken: 'stuck' } });
    pendingSave.catch(() => undefined);
    await check.started;
    const finishedAt = Date.now();
    assert.equal((await h.request('/setup/finish', { method: 'POST', cookie, form: {} })).status, 200);

    const final = await h.completed;
    const elapsed = Date.now() - finishedAt;
    assert.ok(elapsed >= 250, `closed after ${elapsed}ms, before the grace deadline`);
    assert.ok(elapsed < 5_000, `closed after ${elapsed}ms`);
    await assert.rejects(pendingSave, 'the stuck connection is cut');
    assert.ok(final.completedAt);
    assert.equal(await refused(h.port), true);
});

test('storing manifest credentials: key file 0600, App env for direct webhooks, earlier install and admin cleared', () => {
    const root = mkdtempSync(join(tmpdir(), 'fly-launch-store-'));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const store = createLaunchStore(join(root, 'fly-launch'));
    const earlier: LaunchConfig = { version: 1, env: { GH_INSTALLATION_ID: '1', PROPR_ADMIN_USERS: 'old', SPRITES_TOKEN: 'keep' }, admin: { login: 'old', id: 1 } };
    const config = storeManifestCredentials(store, earlier, credentials());
    assert.deepEqual(config.github, { appId: 42, slug: 'propr-test', ownerLogin: 'octo', htmlUrl: 'https://github.com/apps/propr-test' });
    assert.equal(config.admin, undefined);
    assert.deepEqual(config.env, {
        SPRITES_TOKEN: 'keep', GH_APP_ID: '42', GH_WEBHOOK_SECRET: 'hook-secret', GH_OAUTH_CLIENT_ID: 'Iv1.client', GH_OAUTH_CLIENT_SECRET: 'client-secret',
        GH_AUTH_MODE: 'app', GITHUB_EVENT_INTAKE_MODE: 'direct_webhook', PROPR_DEMO_MODE: 'false',
    });
    assert.equal(statSync(store.path(GITHUB_APP_KEY_FILE)).mode & 0o777, 0o600);

    // On boot the stored values fill unset variables; Fly secrets win.
    const env: NodeJS.ProcessEnv = { FLY_APP_NAME: 'propr-test', GH_WEBHOOK_SECRET: 'from-fly' };
    const applied = applyLaunchEnv(env, store, config, { mcp: true, keyExists: existsSync });
    assert.equal(env.GH_APP_ID, '42');
    assert.equal(env.GH_WEBHOOK_SECRET, 'from-fly');
    assert.equal(env.GH_PRIVATE_KEY_PATH, store.path(GITHUB_APP_KEY_FILE));
    assert.deepEqual(applied.overridden, ['GH_WEBHOOK_SECRET']);
    assert.ok(!JSON.stringify(applied).includes('client-secret'));
});

test('an instance configured with Fly secrets (or a propr deploy fly redeploy) never shows the wizard', () => {
    const config: LaunchConfig = { version: 1, env: {} };
    assert.equal(setupRequired(config, {}), true);
    assert.equal(setupRequired(config, { GH_APP_ID: '1' }), false);
    assert.equal(setupRequired(config, { PROPR_GH_RELAY_TOKEN: 'relay' }), false);
    assert.equal(setupRequired(config, { PROPR_DEMO_MODE: 'true' }), false);
});

// ── The ProPR App path (ProPR Connect), the default ──────────────────────────

/** Every byte the wizard keeps on the volume. */
function volumeText(store: LaunchStore): string {
    return readdirSync(store.dir).map(name => readFileSync(join(store.dir, name), 'utf8')).join('\n');
}

async function enroll(h: Harness, cookie: string, form: Record<string, string> = {}): Promise<Response> {
    return h.request('/setup/connect/enroll', { method: 'POST', cookie, form: { githubToken: USER_TOKEN, ...form } });
}

async function startAdminDevice(h: Harness, cookie: string): Promise<void> {
    const started = await h.request('/setup/admin/device', { method: 'POST', cookie });
    assert.equal(started.status, 303);
    assert.equal(started.headers.get('location'), '/setup/admin/device');
}

async function confirmAdministrator(h: Harness, cookie: string): Promise<void> {
    assert.equal((await h.request('/setup/admin/confirm', { method: 'POST', cookie })).status, 303);
}

async function connectThroughAdministrator(h: Harness, cookie: string): Promise<void> {
    assert.equal((await enroll(h, cookie)).status, 303);
    await confirmAdministrator(h, cookie);
}

async function deviceEnroll(h: Harness, cookie: string): Promise<void> {
    assert.equal((await startDevice(h, cookie)).headers.get('location'), '/setup/connect/device');
    h.advance(5_000);
    assert.equal((await h.request('/setup/connect/device', { cookie })).status, 303);
}

async function startDashboard(h: Harness, admin: string): Promise<void> {
    const previousFilename = process.env.DB_FILENAME;
    process.env.DB_FILENAME = join(dashboardData, 'propr.sqlite');
    cleanups.push(() => {
        if (previousFilename === undefined) delete process.env.DB_FILENAME;
        else process.env.DB_FILENAME = previousFilename;
    });
    const { createFlySetupSessionHandler, ensureAuthenticated } = await import('../packages/api/auth.ts');
    const { resolveAuthorization } = await import('../packages/api/authorization.ts');
    if (!closeDatabase) {
        const { closeConnection, runMigrations } = await import('@propr/core');
        closeDatabase = closeConnection;
        await runMigrations();
    }
    const previous = process.env.PROPR_ADMIN_USERS;
    process.env.PROPR_ADMIN_USERS = admin;
    cleanups.push(() => {
        if (previous === undefined) delete process.env.PROPR_ADMIN_USERS;
        else process.env.PROPR_ADMIN_USERS = previous;
    });
    const app = express();
    const passport = new Passport();
    passport.serializeUser((user, done) => done(null, user));
    passport.deserializeUser((user: Express.User, done) => done(null, user));
    app.use(session({ secret: 'fly-setup-test-session-secret', resave: false, saveUninitialized: false }));
    app.use(passport.initialize());
    app.use(passport.session());
    app.get(FLY_SETUP_SESSION_PATH, createFlySetupSessionHandler(h.options.dashboardSession!));
    app.get('/api/auth/user', ensureAuthenticated, resolveAuthorization, (req, res) => {
        res.json({ ...req.user, role: req.authorization?.role });
    });
    const server = app.listen(h.port, '127.0.0.1');
    await new Promise<void>((resolve, reject) => { server.once('listening', resolve); server.once('error', reject); });
    cleanups.push(() => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }));
}

async function assertDashboardSignIn(h: Harness, finished: Response, claimCookie: string, admin: { login: string; id: number }): Promise<void> {
    assert.match(await finished.text(), /content="20;url=\/api\/auth\/fly-setup"/);
    const header = finished.headers.get('set-cookie')!;
    assert.match(header, /Path=\/api\/auth\/fly-setup; HttpOnly; SameSite=Strict; Max-Age=600; Secure/);
    const handoffCookie = header.split(';')[0];
    await h.completed;
    await startDashboard(h, admin.login);
    const authCookie = (response: Response) => response.headers.getSetCookie().find(value => value.startsWith('connect.sid='));
    for (const cookie of [undefined, claimCookie, 'propr_fly_setup_session=' + 'A'.repeat(43)]) {
        assert.equal(authCookie(await h.request(FLY_SETUP_SESSION_PATH, { cookie })), undefined);
    }
    assert.equal(authCookie(await h.request(FLY_SETUP_SESSION_PATH, { method: 'HEAD', cookie: handoffCookie })), undefined);
    const redeemed = await h.request(FLY_SETUP_SESSION_PATH, { cookie: handoffCookie });
    assert.equal(redeemed.status, 302);
    assert.match(redeemed.headers.get('set-cookie')!, /Max-Age=0/);
    const sessionCookie = authCookie(redeemed)!.split(';')[0];
    const profile = await h.request('/api/auth/user', { cookie: sessionCookie });
    assert.equal(profile.status, 200);
    assert.deepEqual(await profile.json(), {
        id: String(admin.id), login: admin.login, username: admin.login, displayName: admin.login, email: null, avatarUrl: null, role: 'admin',
    });
    assert.equal(authCookie(await h.request(FLY_SETUP_SESSION_PATH, { cookie: handoffCookie })), undefined);
    assert.equal((await h.request('/api/auth/user')).status, 401);
}

test('the GitHub step offers the ProPR App first (recommended) and your own App as the advanced choice', async () => {
    const h = await startWizard();
    const page = await (await h.request('/setup', { cookie: await claim(h) })).text();
    const connect = page.indexOf('Use the ProPR App');
    const advanced = page.indexOf('Advanced: Create your own GitHub App');
    assert.ok(connect > 0 && advanced > connect, 'the ProPR App comes first');
    assert.match(page, /Recommended/);
    assert.ok(page.includes(`href="${PROPR_APP_INSTALL_URL}"`), 'links the shared App install page');
    assert.match(page, /<details class="path"><summary>Advanced/, 'the own-App form starts collapsed');
    assert.match(page, /action="\/setup\/connect\/enroll"/);
    assert.match(page, /action="\/setup\/github\/start"/, 'the manifest form is still there');
    assert.match(page, /<li class="current" aria-current="step"><span class="dot" aria-hidden="true">2<\/span><span class="label"><span class="sr">2\. <\/span>GitHub</);
    assert.match(page, /<li class="upcoming">.*?3\. <\/span>Administrator/);
    assert.equal(h.calls.length, 0, 'nothing is sent anywhere until a path is chosen');
});

test('one ProPR App device sign-in enrolls, verifies the administrator and signs the claimant in to the dashboard', async () => {
    const h = await startWizard({ run: true, dashboardSession: true, device: deviceFake({ polls: ['token'] }) });
    const cookie = await claim(h);
    await deviceEnroll(h, cookie);
    const confirmation = await (await h.request('/setup', { cookie })).text();
    assert.match(confirmation, /You are <strong>@Octo<\/strong>/);
    assert.match(confirmation, /Use a different GitHub account/);
    assert.equal(readLaunchConfig(h.store).env.PROPR_ADMIN_USERS, undefined);
    await confirmAdministrator(h, cookie);

    // Enrollment: discovery and enrollment with the user token, the label the CLI uses, then one installation token with the relay token.
    assert.deepEqual(h.relay.enrolled, [{ installation_id: 77, label: 'fly:propr-test@machine-1' }]);
    assert.deepEqual(h.relay.auth.slice(0, 3), [`me Bearer ${DEVICE_USER_TOKEN}`, `enroll Bearer ${DEVICE_USER_TOKEN}`, `mint Bearer ${RELAY_TOKEN}`]);
    assert.deepEqual(h.relay.revoked, []);

    assert.equal((await h.request('/setup/runtime', { method: 'POST', cookie, form: { runtime: 'none' } })).status, 303);
    const finish = await (await h.request('/setup', { cookie })).text();
    assert.equal(load(finish)('input[name="idleShutdown"]').is(':checked'), true);
    assert.match(finish, /ProPR Connect holds GitHub events and delivers them when the Machine wakes/);
    assert.match(finish, /The free Connect tier keeps the newest 25 events for up to an hour/);
    assert.doesNotMatch(finish, /\/wake\b|wake hint|acknowledge/);
    assert.equal((await h.request('/setup/finish', { method: 'POST', form: {} })).headers.get('set-cookie'), null);
    const finished = await h.request('/setup/finish', { method: 'POST', cookie, form: { idleShutdown: 'on' } });
    assert.equal(finished.status, 200);
    await assertDashboardSignIn(h, finished, cookie, { login: 'Octo', id: 1001 });
    assert.equal(h.device.started.length, 1);
    const final = await h.completed;

    // Idle shutdown registered this instance's /wake with Connect, with the relay token.
    assert.deepEqual(h.relay.wake, [{ url: `${PUBLIC_URL}/wake` }]);
    assert.equal(h.relay.auth.at(-1), `wake Bearer ${RELAY_TOKEN}`);

    const stored = readLaunchConfig(h.store);
    assert.deepEqual(stored, final);
    assert.deepEqual(stored.connect, { installationId: '77', accountLogin: 'octo', label: 'fly:propr-test@machine-1', tokenId: 'tok-1', tokenPrefix: 'prt_rel', wakeTarget: `${PUBLIC_URL}/wake` });
    assert.equal(stored.github, undefined);
    assert.deepEqual(
        Object.fromEntries(['GH_AUTH_MODE', 'PROPR_GH_RELAY_URL', 'PROPR_GH_RELAY_TOKEN', 'GH_INSTALLATION_ID', 'GITHUB_EVENT_INTAKE_MODE', 'PROPR_WEB_AUTH_MODE', 'PROPR_ADMIN_USERS', 'PROPR_IDLE_SHUTDOWN'].map(key => [key, stored.env[key]])),
        {
            GH_AUTH_MODE: 'relay', PROPR_GH_RELAY_URL: 'https://webhook.propr.dev/v1', PROPR_GH_RELAY_TOKEN: RELAY_TOKEN, GH_INSTALLATION_ID: '77',
            GITHUB_EVENT_INTAKE_MODE: 'routing_websocket', PROPR_WEB_AUTH_MODE: 'device',
            PROPR_ADMIN_USERS: 'Octo', PROPR_IDLE_SHUTDOWN: 'on',
        },
    );
    for (const key of ['GH_APP_ID', 'GH_WEBHOOK_SECRET', 'GH_OAUTH_CLIENT_ID', 'GH_OAUTH_CLIENT_SECRET', 'GITHUB_REPOS_TO_MONITOR']) assert.equal(stored.env[key], undefined, `no ${key}`);
    assert.deepEqual(stored.repositories, DEFAULT_REPOSITORIES);
    assert.equal(existsSync(h.store.path(GITHUB_APP_KEY_FILE)), false);
    assert.equal(statSync(h.store.path('config.json')).mode & 0o777, 0o600);

    // The user token and everything Connect returns besides the relay token never reach the volume or the logs.
    const volume = volumeText(h.store);
    for (const secret of [USER_TOKEN, 'ghs_relay_installation', DEVICE_USER_TOKEN, DEVICE_CODE, USER_CODE, 'pws_generated']) assert.ok(!volume.includes(secret), `the volume must not contain ${secret}`);
    const logged = h.logs.join('\n');
    for (const secret of [USER_TOKEN, RELAY_TOKEN, DEVICE_USER_TOKEN, DEVICE_CODE, USER_CODE, 'ghs_relay_installation', h.code]) assert.ok(!logged.includes(secret), `logs must not contain ${secret}`);
    assert.match(logged, /labelled fly:propr-test@machine-1/);

    // A restart boots the control plane, not the wizard, in relay mode with no public webhook.
    assert.equal(setupRequired(stored, {}), false);
    const env: NodeJS.ProcessEnv = { FLY_APP_NAME: 'propr-test' };
    applyLaunchEnv(env, h.store, stored, { mcp: true, keyExists: existsSync });
    assert.equal(env.GH_AUTH_MODE, 'relay');
    assert.equal(env.GITHUB_EVENT_INTAKE_MODE, 'routing_websocket');
    assert.equal(env.PROPR_CONNECT_WAKE_TARGET, `${PUBLIC_URL}/wake`);
    assert.equal(env.PROPR_GH_RELAY_TOKEN, RELAY_TOKEN);
    assert.equal(env.GH_PRIVATE_KEY_PATH, undefined);
    assert.equal(resolveBrowserAuthMode(env), 'device');
    assert.equal(env.GH_OAUTH_CLIENT_ID, undefined);
    assert.equal(env.GH_OAUTH_CLIENT_SECRET, undefined);
});

async function assertDashboardRepositoryRegistration(repository?: string): Promise<void> {
    const h = await startWizard({ run: true });
    const cookie = await claim(h);
    assert.equal((await enroll(h, cookie)).status, 303);
    const summary = await (await h.request('/setup', { cookie })).text();
    const $summary = load(summary);
    assert.equal($summary('.notice strong').text(), '✓ ProPR App installed');
    assert.deepEqual($summary('.notice .hint li').map((_, item) => $summary(item).text()).get(), DEFAULT_REPOSITORIES);
    await confirmAdministrator(h, cookie);
    assert.equal(h.device.started.length, 0);
    assert.equal((await h.request('/setup/runtime', { method: 'POST', cookie, form: { runtime: 'none' } })).status, 303);
    const finish = await (await h.request('/setup', { cookie })).text();
    const $finish = load(finish);
    assert.equal($finish('.repository-choices').closest('fieldset').attr('aria-describedby'), 'repository-help');
    assert.deepEqual($finish('#repository-help .hint').map((_, hint) => $finish(hint).text()).get(), [
        'Leave all boxes unchecked to skip repository monitoring.',
        'You can change this on the Repositories page.',
    ]);
    assert.doesNotMatch(finish, /repository-warning|Another ProPR instance may already monitor/);
    for (const name of DEFAULT_REPOSITORIES) assert.ok(finish.includes(`name="repository" value="${name}">`));
    assert.doesNotMatch(finish, /name="repository"[^>]* checked/);

    const invalid = await h.request('/setup/finish', { method: 'POST', cookie, form: { repository: 'someone/else' } });
    assert.equal(invalid.status, 400);
    const invalidPage = await invalid.text();
    assert.match(invalidPage, /Choose repositories from this GitHub App installation/);
    assert.equal(load(invalidPage)('input[name="idleShutdown"]').is(':checked'), false);
    assert.equal(readLaunchConfig(h.store).completedAt, undefined);

    const selected = repository ? [repository] : [];
    assert.equal((await h.request('/setup/finish', { method: 'POST', cookie, form: repository ? { repository } : {} })).status, 200);
    assert.deepEqual((await h.completed).selectedRepositories, selected);

    // Use a fresh process to point the real database singleton at this wizard's volume.
    const boot = spawnSync(process.execPath, ['--import', 'tsx', '-e', `
        import assert from 'node:assert/strict';
        import { prepareFlyLaunch } from './src/flyLaunch.ts';
        const register = await prepareFlyLaunch();
        assert.equal(process.env.GITHUB_REPOS_TO_MONITOR, undefined);
        const core = await import('@propr/core');
        try {
            await core.runMigrations();
            await register();
            await core.bootstrapEnvironmentSettings();
            await core.loadReposFromConfig();
            const selected = ${JSON.stringify(selected)};
            assert.deepEqual(core.getRepos(), selected);
            const saved = await core.loadMonitoredReposStrict();
            assert.deepEqual(saved.map(repo => repo.name), selected);
            const row = await core.db('system_configs').where({ key: 'repos_to_monitor' }).first('value');
            assert.deepEqual(JSON.parse(row.value), saved);
            const disabled = saved.map(repo => ({ ...repo, enabled: false }));
            if (disabled.length) await core.saveMonitoredRepos(disabled);

            const restart = await prepareFlyLaunch();
            await restart();
            assert.deepEqual(await core.loadMonitoredReposStrict(), disabled);
        } finally {
            await core.closeConnection();
        }
    `], {
        encoding: 'utf8',
        env: { PATH: process.env.PATH, NODE_ENV: 'test', FLY_APP_NAME: 'propr-test', DATA_DIR: dirname(h.store.dir), LOG_LEVEL: 'info' },
        timeout: 30_000,
    });
    const logs = boot.stdout + boot.stderr;
    assert.ifError(boot.error);
    assert.equal(boot.status, 0, logs);
    assert.doesNotMatch(logs, /GITHUB_REPOS_TO_MONITOR is no longer used/);
    assert.equal(readLaunchConfig(h.store).repositoriesRegistered, true);
}

test('finishing dashboard setup without choosing a repository monitors nothing', () => assertDashboardRepositoryRegistration());
test('dashboard setup stores only explicitly selected repositories in SQLite once', () => assertDashboardRepositoryRegistration('octo/other'));

test('a legacy setup recovers its available repositories without selecting them', async () => {
    const h = await startWizard();
    const env = { FLY_APP_NAME: 'propr-test' };
    writeLaunchConfig(h.store, {
        version: 1,
        env: { GITHUB_REPOS_TO_MONITOR: 'octo/repo, octo/other' },
        completedAt: '2026-11-29T20:00:00.000Z',
    });
    const config = readLaunchConfig(h.store);
    assert.deepEqual(config.repositories, DEFAULT_REPOSITORIES);
    assert.equal(config.selectedRepositories, undefined);
    applyLaunchEnv(env, h.store, config, { mcp: false, keyExists: existsSync });
    assert.ok(!Object.hasOwn(env, 'GITHUB_REPOS_TO_MONITOR'));
});

test('a Fly secret still wins over every value the ProPR App path stored', async () => {
    const h = await startWizard();
    assert.equal((await enroll(h, await claim(h))).status, 303);
    const stored = readLaunchConfig(h.store);
    const env: NodeJS.ProcessEnv = { FLY_APP_NAME: 'propr-test', GITHUB_EVENT_INTAKE_MODE: 'polling', GH_INSTALLATION_ID: '900', PROPR_GH_RELAY_URL: 'https://relay.example/v1' };
    const applied = applyLaunchEnv(env, h.store, stored, { mcp: true, keyExists: existsSync });
    assert.equal(env.GITHUB_EVENT_INTAKE_MODE, 'polling');
    assert.equal(env.GH_INSTALLATION_ID, '900');
    assert.equal(env.PROPR_GH_RELAY_URL, 'https://relay.example/v1');
    assert.equal(env.PROPR_GH_RELAY_TOKEN, RELAY_TOKEN, 'unset values still come from the volume');
    assert.deepEqual(applied.overridden.sort(), ['GH_INSTALLATION_ID', 'GITHUB_EVENT_INTAKE_MODE', 'PROPR_GH_RELAY_URL']);
    assert.ok(!JSON.stringify(applied).includes(RELAY_TOKEN), 'only names are reported');
});

test('a restart mid-setup resumes the ProPR App path where it stopped, with the same claim', async () => {
    const first = await startWizard();
    const cookie = await claim(first);
    assert.equal((await enroll(first, cookie)).status, 303);
    assert.match(await (await first.request('/setup', { cookie })).text(), /Confirm the administrator/);

    // Same volume, new process: no new code is printed, the claim cookie still works, the step is the same.
    const second = await startWizard({ store: first.store });
    assert.equal(createSetupAccess(first.store).issueCode(), null);
    const page = await (await second.request('/setup', { cookie })).text();
    assert.match(page, /Confirm the administrator/);
    assert.match(page, /action="\/setup\/admin\/device"/);
    assert.doesNotMatch(page, /sign-in app|Client secret/);
    assert.equal(second.relay.enrolled.length, 0, 'nothing is enrolled again');
    assert.equal((await enroll(second, cookie)).status, 303, 'a stale enroll form only returns to the current step');
    assert.equal(second.relay.enrolled.length, 0);

    await startAdminDevice(second, cookie);
    const third = await startWizard({ store: first.store });
    assert.equal((await third.request('/setup/admin/device', { cookie })).headers.get('location'), '/setup');
    assert.match(await (await third.request('/setup', { cookie })).text(), /Confirm the administrator/);
});

test('more than one installation: the wizard asks which one, keeps no token, and enrolls the one picked', async () => {
    const relay = relayFake({
        installations: [
            { installation_id: 77, account_login: 'octo', account_type: 'User' },
            { installation_id: 78, account_login: 'octo-org', account_type: 'Organization' },
        ],
    });
    const h = await startWizard({ relay });
    const cookie = await claim(h);
    const pick = await enroll(h, cookie);
    assert.equal(pick.status, 200);
    const page = await pick.text();
    assert.match(page, /name="installation" value="77" checked/);
    assert.match(page, /name="installation" value="78"/);
    assert.match(page, /octo-org/);
    assert.match(page, /paste the token again/);
    assert.ok(!page.includes(USER_TOKEN), 'the token is not rendered back');
    assert.deepEqual(relay.enrolled, []);
    assert.equal(existsSync(h.store.path('config.json')), false, 'nothing is stored before enrollment');

    assert.equal((await enroll(h, cookie, { installation: '999' })).status, 400, 'an installation the account cannot use is refused');
    assert.equal((await enroll(h, cookie, { installation: '78' })).status, 303);
    assert.deepEqual(relay.enrolled, [{ installation_id: 78, label: 'fly:propr-test@machine-1' }]);
    assert.equal(readLaunchConfig(h.store).env.GH_INSTALLATION_ID, '78');
});

test('an installation with more than 1,000 repositories is stored whole on both paths', async () => {
    const repositories = Array.from({ length: 1001 }, (_, index) => `octo/repo-${index}`);
    const pages = (h: Harness) => h.calls.filter(call => call === 'GET api.github.com/installation/repositories').length;

    // Own App: the install callback lists every page before storing the installation.
    const own = await startWizard({ repositories });
    const ownCookie = await claim(own);
    const start = await (await own.request('/setup/github/start', { method: 'POST', cookie: ownCookie, form: { org: '', name: 'ProPR test' } })).text();
    assert.equal((await own.request(`/setup/github/created?code=manifest-code&state=${stateIn(start)}`, { cookie: ownCookie })).status, 303);
    const install = await own.request('/setup/github/install', { cookie: ownCookie });
    assert.equal((await own.request(`/setup/github/installed?installation_id=7&setup_action=install&state=${stateIn(install.headers.get('location')!)}`, { cookie: ownCookie })).status, 303);
    assert.equal(pages(own), 11);
    assert.deepEqual(readLaunchConfig(own.store).repositories, repositories);

    // ProPR App: enrollment lists every page with the minted installation token.
    const connected = await startWizard({ repositories });
    assert.equal((await enroll(connected, await claim(connected))).status, 303);
    assert.equal(pages(connected), 11);
    assert.deepEqual(readLaunchConfig(connected.store).repositories, repositories);
});

test('an installation listing that never ends is an error, never a partial repository list', async () => {
    const endless = Array.from({ length: 100_000 }, (_, index) => `octo/repo-${index}`);
    const h = await startWizard({ repositories: endless });
    const response = await enroll(h, await claim(h));
    assert.equal(response.status, 400);
    assert.match(await response.text(), /could not read them all, so nothing was saved/);
    assert.equal(readLaunchConfig(h.store).connect, undefined);
    assert.equal(readLaunchConfig(h.store).repositories, undefined);
    assert.deepEqual(h.relay.revoked, [{ installation_id: 77, token_id: 'tok-1' }]);
});

test('enrollment failures store nothing and say what to do', async () => {
    const cases: Array<{ name: string; relay: RelayFake; form?: Record<string, string>; message: RegExp; revoked?: boolean }> = [
        { name: 'malformed token', relay: relayFake(), form: { githubToken: 'not a token' }, message: /Paste a GitHub token/ },
        { name: 'no installation', relay: relayFake({ installations: [] }), message: /Install the ProPR App first/ },
        { name: 'token GitHub refuses', relay: relayFake({ fail: { me: 401 } }), message: /did not accept that token/ },
        { name: 'not the installation owner', relay: relayFake({ fail: { enroll: 403 } }), message: /Only the owner/ },
        { name: 'relay down', relay: relayFake({ fail: { enroll: 503 } }), message: /answered HTTP 503/ },
        { name: 'new relay token cannot mint', relay: relayFake({ fail: { mint: 500 } }), message: /answered HTTP 500/, revoked: true },
    ];
    for (const entry of cases) {
        const h = await startWizard({ relay: entry.relay });
        const cookie = await claim(h);
        const response = await enroll(h, cookie, entry.form);
        assert.equal(response.status, 400, entry.name);
        const page = await response.text();
        assert.match(page, entry.message, entry.name);
        assert.match(page, /Use the ProPR App/, `${entry.name}: the GitHub step is shown again`);
        assert.ok(!page.includes(USER_TOKEN), `${entry.name}: the token is not rendered back`);
        assert.equal(readLaunchConfig(h.store).connect, undefined, `${entry.name}: nothing stored`);
        assert.deepEqual(entry.relay.revoked, entry.revoked ? [{ installation_id: 77, token_id: 'tok-1' }] : [], `${entry.name}: revoke`);
        assert.ok(!h.logs.join('\n').includes(USER_TOKEN));
    }
});

test('an enrollment still running when the own App is stored is refused under the write lock, and its relay token revoked', async () => {
    let release!: () => void;
    let started!: () => void;
    const enrolling = new Promise<void>(resolve => { started = resolve; });
    const relay = relayFake({ holdEnroll: new Promise<void>(resolve => { release = resolve; }), enrollStarted: () => started() });
    const h = await startWizard({ relay });
    const cookie = await claim(h);

    const pending = enroll(h, cookie);
    await enrolling;
    // Meanwhile the same browser finishes the advanced path's manifest flow.
    const start = await (await h.request('/setup/github/start', { method: 'POST', cookie, form: { org: '' } })).text();
    assert.equal((await h.request(`/setup/github/created?code=manifest-code&state=${stateIn(start)}`, { cookie })).status, 303);
    const withApp = readLaunchConfig(h.store);
    release();

    const late = await pending;
    assert.equal(late.status, 400);
    assert.match(await late.text(), /Another setup step finished/);
    assert.deepEqual(relay.revoked, [{ installation_id: 77, token_id: 'tok-1' }], 'the relay token issued for the refused result is revoked');
    const stored = readLaunchConfig(h.store);
    assert.deepEqual(stored, withApp, 'the own App stays as stored');
    assert.equal(stored.env.PROPR_GH_RELAY_TOKEN, undefined);
    assert.equal(existsSync(h.store.path(GITHUB_APP_KEY_FILE)), true);
    assert.deepEqual(readdirSync(h.store.dir).filter(name => name.endsWith('.tmp')), [], 'every write was a complete rename');
});

test('a delayed manifest conversion preserves the accepted Connect enrollment and administrator', { timeout: 5_000 }, async () => {
    const converting = Promise.withResolvers<void>();
    const conversion = Promise.withResolvers<Response>();
    const h = await startWizard({ githubResponse: key => {
        if (key !== 'POST api.github.com/app-manifests/manifest-code/conversions') return undefined;
        converting.resolve();
        return conversion.promise;
    } });
    const cookie = await claim(h);
    const manifestCallback = async () => {
        const start = await h.request('/setup/github/start', { method: 'POST', cookie, form: { org: '' } });
        return `/setup/github/created?code=manifest-code&state=${stateIn(await start.text())}`;
    };
    const afterEnrollment = await manifestCallback();
    const pending = h.request(await manifestCallback(), { cookie });
    await converting.promise;
    let accepted: LaunchConfig;
    try {
        await connectThroughAdministrator(h, cookie);
        accepted = readLaunchConfig(h.store);
        assert.equal(accepted.env.PROPR_GH_RELAY_TOKEN, RELAY_TOKEN);
        assert.equal(accepted.connect?.tokenId, 'tok-1');
        assert.deepEqual(accepted.admin, { login: 'Octo', id: 1001 });
    } finally {
        conversion.resolve(Response.json(credentials(), { status: 201 }));
    }

    const late = await pending;
    assert.equal(late.status, 400);
    assert.match(await late.text(), /The GitHub setup step changed/);
    assert.equal((await h.request('/setup/github/start', { method: 'POST', cookie, form: { org: '' } })).status, 400);
    assert.equal((await h.request(afterEnrollment, { cookie })).status, 400);
    assert.equal(h.calls.filter(key => key.endsWith('/conversions')).length, 1, 'a stale callback never calls GitHub');
    assert.deepEqual(readLaunchConfig(h.store), accepted);
    assert.deepEqual(h.relay.revoked, [], 'the accepted relay token remains active');
    assert.equal(existsSync(h.store.path(GITHUB_APP_KEY_FILE)), false);
});

test('a delayed installation check preserves the installation accepted for the same App', { timeout: 5_000 }, async () => {
    const checking = Promise.withResolvers<void>();
    const installation = Promise.withResolvers<Response>();
    const h = await startWizard({ githubResponse: key => {
        if (key === 'GET api.github.com/app/installations/9') {
            checking.resolve();
            return installation.promise;
        }
        if (key === 'POST api.github.com/app/installations/9/access_tokens') return Response.json({ token: 'ghs_other_installation' }, { status: 201 });
        return undefined;
    } });
    const cookie = await claim(h);
    const start = await h.request('/setup/github/start', { method: 'POST', cookie, form: { org: '' } });
    const created = await h.request(`/setup/github/created?code=manifest-code&state=${stateIn(await start.text())}`, { cookie });
    assert.equal(created.status, 303);
    const installationCallback = async () => {
        const install = await h.request('/setup/github/install', { cookie });
        return `/setup/github/installed?installation_id=9&state=${stateIn(install.headers.get('location')!)}`;
    };
    const afterSignIn = await installationCallback();
    const pending = h.request(await installationCallback(), { cookie });
    await checking.promise;
    let accepted: LaunchConfig;
    try {
        assert.equal((await h.request(`/setup/github/installed?installation_id=7&state=${stateIn(created.headers.get('location')!)}`, { cookie })).status, 303);
        const signin = await h.request('/setup/github/signin', { cookie });
        assert.equal((await h.request(`/setup/github/admin?code=oauth-code&state=${stateIn(signin.headers.get('location')!)}`, { cookie })).status, 303);
        accepted = readLaunchConfig(h.store);
        assert.equal(accepted.env.GH_INSTALLATION_ID, '7');
        assert.deepEqual(accepted.admin, { login: 'Octo', id: 1001 });
    } finally {
        installation.resolve(Response.json({ id: 9, app_id: 42 }));
    }

    const late = await pending;
    assert.equal(late.status, 400);
    assert.match(await late.text(), /The installation step changed/);
    assert.equal((await h.request('/setup/github/install', { cookie })).headers.get('location'), '/setup');
    assert.equal((await h.request(afterSignIn, { cookie })).status, 400);
    assert.equal(h.calls.filter(key => key === 'GET api.github.com/app/installations/9').length, 1);
    assert.deepEqual(readLaunchConfig(h.store), accepted);
});

test('a Finish whose browser disconnects while the wake URL registers still completes setup and closes the wizard', async () => {
    let wakeStarted!: () => void;
    const started = new Promise<void>(resolve => { wakeStarted = resolve; });
    let releaseWake!: () => void;
    const holdWake = new Promise<void>(resolve => { releaseWake = resolve; });
    cleanups.push(() => releaseWake());
    const relay = relayFake({ holdWake, wakeStarted });
    // The real runSetupWizard lifecycle; the grace is far longer than the test may take, so only settling completion can end it.
    const h = await startWizard({ run: true, closeGraceMs: 60_000, relay });
    const cookie = await claim(h);
    await connectThroughAdministrator(h, cookie);
    assert.equal((await h.request('/setup/runtime', { method: 'POST', cookie, form: { runtime: 'none' } })).status, 303);

    // Finish with idle shutdown; the browser goes away while Connect registers the wake URL.
    const abort = new AbortController();
    const finishing = h.request('/setup/finish', { method: 'POST', cookie, form: { idleShutdown: 'on' }, signal: abort.signal });
    finishing.catch(() => undefined);
    await started;
    abort.abort();
    await assert.rejects(finishing);
    // Let the server see the closed connection before the handler resumes.
    await new Promise(resolve => setTimeout(resolve, 100));
    assert.ok(await isPending(h.completed), 'nothing completes before the wake URL is registered');

    const released = Date.now();
    releaseWake();
    let timer: NodeJS.Timeout | undefined;
    const final = await Promise.race([
        h.completed,
        new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('the wizard never closed after Finish')), 5_000); }),
    ]).finally(() => clearTimeout(timer));
    assert.ok(Date.now() - released < 5_000, 'the wizard closes once completion is stored, not at the grace deadline');
    assert.ok(final.completedAt);
    assert.equal(final.env.PROPR_IDLE_SHUTDOWN, 'on');
    assert.equal(final.connect?.wakeTarget, `${PUBLIC_URL}/wake`);
    assert.deepEqual(readLaunchConfig(h.store), final, 'the returned config is the stored one');
    assert.equal(setupRequired(final, {}), false);
    assert.equal(await refused(h.port), true, 'the port is free for the control plane');
});

test('idle shutdown on the ProPR App path needs the wake URL registered: a failure keeps the wizard open', async () => {
    const relay = relayFake({ fail: { wake: 500 } });
    const h = await startWizard({ relay });
    const cookie = await claim(h);
    await connectThroughAdministrator(h, cookie);
    assert.equal((await h.request('/setup/runtime', { method: 'POST', cookie, form: { runtime: 'none' } })).status, 303);

    const refusedFinish = await h.request('/setup/finish', { method: 'POST', cookie, form: { idleShutdown: 'on' } });
    assert.equal(refusedFinish.status, 400);
    const refusedPage = await refusedFinish.text();
    assert.match(refusedPage, /could not register this instance&#39;s wake URL/);
    assert.equal(load(refusedPage)('input[name="idleShutdown"]').is(':checked'), true);
    assert.equal(readLaunchConfig(h.store).completedAt, undefined);
    assert.ok(await isPending(h.completed));

    // Without idle shutdown nothing is registered and setup finishes.
    assert.equal((await h.request('/setup/finish', { method: 'POST', cookie, form: {} })).status, 200);
    const final = await h.completed;
    assert.equal(final.env.PROPR_IDLE_SHUTDOWN, undefined);
    assert.equal(final.env.PROPR_IDLE_SHUTDOWN_AFTER, undefined);
    assert.equal(final.connect?.wakeTarget, undefined);
    assert.equal(relay.auth.filter(entry => entry.startsWith('wake ')).length, 1, 'only the failed attempt');
});

test('a late own-App OAuth callback cannot replace the administrator already saved by another tab', async () => {
    const checking = Promise.withResolvers<void>();
    const late = Promise.withResolvers<{ login: string; id: number }>();
    let profiles = 0;
    const h = await startWizard({ device: deviceFake({
        profile: async () => {
            if (profiles++ > 0) return { login: 'Octo', id: 1001 };
            checking.resolve();
            return late.promise;
        },
    }) });
    const cookie = await claim(h);
    const start = await (await h.request('/setup/github/start', { method: 'POST', cookie, form: { org: '' } })).text();
    assert.equal((await h.request(`/setup/github/created?code=manifest-code&state=${stateIn(start)}`, { cookie })).status, 303);
    const install = await h.request('/setup/github/install', { cookie });
    assert.equal((await h.request(`/setup/github/installed?installation_id=7&state=${stateIn(install.headers.get('location')!)}`, { cookie })).status, 303);

    const callbackPath = async () => {
        const signin = new URL((await h.request('/setup/github/signin', { cookie })).headers.get('location')!);
        return `/setup/github/admin?code=oauth-code&state=${signin.searchParams.get('state')}`;
    };
    const first = h.request(await callbackPath(), { cookie });
    await checking.promise;
    try {
        assert.equal((await h.request(await callbackPath(), { cookie })).status, 303);
    } finally {
        late.resolve({ login: 'Late', id: 1002 });
    }
    assert.equal((await first).status, 400);
    assert.equal(readLaunchConfig(h.store).env.PROPR_ADMIN_USERS, 'Octo');
});

test('an unfinished legacy OAuth setup resumes at device sign-in and drops the old client after saving', async () => {
    const h = await startWizard();
    const cookie = await claim(h);
    assert.equal((await enroll(h, cookie)).status, 303);
    const legacy = readLaunchConfig(h.store);
    delete legacy.env.PROPR_WEB_AUTH_MODE;
    Object.assign(legacy.env, { GH_OAUTH_CLIENT_ID: 'legacy-id', GH_OAUTH_CLIENT_SECRET: 'legacy-secret', PROPR_ADMIN_USERS: 'Legacy' });
    writeLaunchConfig(h.store, { ...legacy, runtime: 'none', admin: { login: 'Legacy', id: 1000 } });
    const page = await (await h.request('/setup', { cookie })).text();
    assert.match(page, /Sign in as the administrator/);
    assert.doesNotMatch(page, /legacy-id|legacy-secret/);
    for (const obsolete of ['/setup/connect/signin-app', '/setup/github/signin', '/api/auth/github/callback?code=old']) {
        assert.equal((await h.request(obsolete, { cookie })).headers.get('location'), '/setup');
    }
    await startAdminDevice(h, cookie);
    h.device.polls.push('token');
    h.advance(5_000);
    assert.equal((await h.request('/setup/admin/device', { cookie })).status, 303);
    assert.equal(readLaunchConfig(h.store).env.PROPR_ADMIN_USERS, 'Octo');
    assert.equal(readLaunchConfig(h.store).runtime, 'none');
    assert.doesNotMatch(volumeText(h.store), /legacy-id|legacy-secret/);
});

test('administrator device sign-in requires the claimant and access to the enrolled installation', async () => {
    const h = await startWizard({ device: deviceFake({ polls: ['token', 'token'], userInstallations: [78] }) });
    const cookie = await claim(h);
    assert.equal((await enroll(h, cookie)).status, 303);
    assert.equal((await h.request('/setup/admin/device', { method: 'POST' })).status, 403);
    assert.equal((await h.request('/setup/admin/device', { method: 'POST', cookie, origin: 'https://other.example' })).status, 403);
    assert.deepEqual(h.device.started, []);

    await startAdminDevice(h, cookie);
    assert.equal((await h.request('/setup/admin/device')).status, 403);
    const codePage = await (await h.request('/setup/admin/device', { cookie })).text();
    assert.match(codePage, /<meta http-equiv="refresh" content="5;url=\/setup\/admin\/device">/);
    assert.match(codePage, /authorize the ProPR App\.<\/p>\s*<p class="hint">This signs you in as the administrator\./);
    assert.ok(codePage.includes(USER_CODE));
    assert.ok(!codePage.includes(DEVICE_CODE));
    assertPageConventions(codePage, 'administrator device sign-in');
    h.advance(5_000);
    const denied = await h.request('/setup/admin/device', { cookie });
    assert.equal(denied.status, 400);
    assert.match(await denied.text(), /cannot access the enrolled ProPR App installation/);
    assert.equal(readLaunchConfig(h.store).admin, undefined);

    h.device.userInstallations = [77];
    await startAdminDevice(h, cookie);
    h.advance(5_000);
    assert.equal((await h.request('/setup/admin/device', { cookie })).status, 303);
    assert.equal(readLaunchConfig(h.store).admin?.login, 'Octo');
});

test('a pasted token without installation access still needs administrator device sign-in', async () => {
    const h = await startWizard({ device: deviceFake({ disabled: true, userInstallations: [] }) });
    const cookie = await claim(h);
    assert.equal((await enroll(h, cookie)).status, 303);
    assert.match(await (await h.request('/setup', { cookie })).text(), /Sign in as the administrator/);
    const denied = await h.request('/setup/admin/device', { method: 'POST', cookie });
    assert.equal(denied.status, 400);
    assert.match(await denied.text(), /Device sign-in isn&#39;t enabled/);
    assert.equal(readLaunchConfig(h.store).admin, undefined);
});

test('cancel and restart discard an in-flight administrator installation check', async () => {
    const started = Promise.withResolvers<void>();
    const held = Promise.withResolvers<void>();
    const h = await startWizard({ device: deviceFake({ polls: ['token', 'token'], userInstallations: [] }) });
    const cookie = await claim(h);
    assert.equal((await enroll(h, cookie)).status, 303);
    h.device.userInstallations = [77];
    h.device.checkInstallations = async () => { started.resolve(); await held.promise; };
    await startAdminDevice(h, cookie);
    h.advance(5_000);
    const stale = h.request('/setup/admin/device', { cookie });
    await started.promise;
    assert.equal((await h.request('/setup/admin/device/cancel', { method: 'POST', cookie })).status, 303);
    await startAdminDevice(h, cookie);
    held.resolve();
    assert.equal((await stale).headers.get('location'), '/setup');
    assert.equal(readLaunchConfig(h.store).admin, undefined);
    h.advance(5_000);
    assert.equal((await h.request('/setup/admin/device', { cookie })).status, 303);
    assert.equal(readLaunchConfig(h.store).admin?.login, 'Octo');
});

test('a different verified GitHub account becomes the first administrator and dashboard user', async () => {
    const device = deviceFake({ polls: ['token', 'access_denied', 'token'] });
    const h = await startWizard({ run: true, dashboardSession: true, device });
    const cookie = await claim(h);
    await deviceEnroll(h, cookie);
    await startAdminDevice(h, cookie);
    h.advance(5_000);
    const cancelled = await h.request('/setup/admin/device', { cookie });
    assert.match(await cancelled.text(), /The sign-in was cancelled on GitHub/);
    assert.equal(readLaunchConfig(h.store).env.PROPR_ADMIN_USERS, undefined);
    assert.equal(readLaunchConfig(h.store).admin?.login, 'Octo');
    device.profile = async () => ({ login: 'SetupMaintainer', id: 1002 });
    await startAdminDevice(h, cookie);
    h.advance(5_000);
    assert.equal((await h.request('/setup/admin/device', { cookie })).status, 303);
    assert.equal(readLaunchConfig(h.store).env.PROPR_ADMIN_USERS, 'SetupMaintainer');
    assert.equal((await h.request('/setup/runtime', { method: 'POST', cookie, form: { runtime: 'none' } })).status, 303);
    const finished = await h.request('/setup/finish', { method: 'POST', cookie, form: {} });
    await assertDashboardSignIn(h, finished, cookie, { login: 'SetupMaintainer', id: 1002 });
});

test('a pasted token that can verify installation access signs the claimant in without device flow', async () => {
    const h = await startWizard({ run: true, dashboardSession: true, device: deviceFake({ disabled: true }) });
    const cookie = await claim(h);
    await connectThroughAdministrator(h, cookie);
    assert.equal((await h.request('/setup/runtime', { method: 'POST', cookie, form: { runtime: 'none' } })).status, 303);
    const finished = await h.request('/setup/finish', { method: 'POST', cookie, form: {} });
    await assertDashboardSignIn(h, finished, cookie, { login: 'Octo', id: 1001 });
    assert.deepEqual(h.device.started, []);
    assert.ok(!volumeText(h.store).includes(USER_TOKEN));
});

test('an expired dashboard handoff cannot create a session', async () => {
    const h = await startWizard({ run: true, dashboardSession: true });
    const cookie = await claim(h);
    await connectThroughAdministrator(h, cookie);
    assert.equal((await h.request('/setup/runtime', { method: 'POST', cookie, form: { runtime: 'none' } })).status, 303);
    const finished = await h.request('/setup/finish', { method: 'POST', cookie, form: {} });
    const handoffCookie = finished.headers.get('set-cookie')!.split(';')[0];
    h.advance(600_000);
    await h.completed;
    await startDashboard(h, 'Octo');
    const expired = await h.request(FLY_SETUP_SESSION_PATH, { cookie: handoffCookie });
    assert.equal(expired.headers.get('set-cookie'), null);
});

test('the two paths never mix: storing one clears the other, including the App key file', () => {
    const root = mkdtempSync(join(tmpdir(), 'fly-launch-paths-'));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const store = createLaunchStore(join(root, 'fly-launch'));
    const withApp = storeManifestCredentials(store, { version: 1, env: { SPRITES_TOKEN: 'keep' } }, credentials());
    const enrollment: ConnectEnrollment = {
        relayUrl: 'https://webhook.propr.dev/v1', relayToken: RELAY_TOKEN, repositories: [], installationId: '77',
        accountLogin: 'octo', label: 'fly:a@b', tokenId: 'tok-1', tokenPrefix: 'prt_rel',
    };
    const connected = storeConnectEnrollment(store, withApp, enrollment);
    assert.equal(existsSync(store.path(GITHUB_APP_KEY_FILE)), false);
    assert.equal(connected.github, undefined);
    for (const key of ['GH_APP_ID', 'GH_WEBHOOK_SECRET', 'GH_OAUTH_CLIENT_ID', 'GH_OAUTH_CLIENT_SECRET', 'GITHUB_REPOS_TO_MONITOR']) assert.equal(connected.env[key], undefined, key);
    assert.equal(connected.env.SPRITES_TOKEN, 'keep');
    assert.equal(connected.env.GH_AUTH_MODE, 'relay');

    const back = storeManifestCredentials(store, connected, credentials());
    assert.equal(back.connect, undefined);
    assert.equal(back.env.PROPR_GH_RELAY_TOKEN, undefined);
    assert.equal(back.env.PROPR_GH_RELAY_URL, undefined);
    assert.equal(back.env.PROPR_WEB_AUTH_MODE, undefined);
    assert.equal(back.env.GH_AUTH_MODE, 'app');
    assert.equal(back.env.GITHUB_EVENT_INTAKE_MODE, 'direct_webhook');
});

/** Every link that leaves the wizard opens in a new tab; every submit button names its busy label. */
function assertPageConventions(page: string, name: string): void {
    for (const [tag, href] of page.matchAll(/<a\b[^>]*href="(https?:[^"]+)"[^>]*>/g)) {
        assert.match(tag, /target="_blank" rel="noopener noreferrer"/, `${name}: ${href} opens in a new tab`);
        assert.match(tag, /class="external(?: |")/, `${name}: ${href} keeps its label and arrow together`);
    }
    for (const [button] of page.matchAll(/<button type="submit"[^>]*>/g)) assert.match(button, /data-busy="[^"]+…"/, `${name}: ${button} has a busy label`);
    assert.match(page, /<script src="\/setup\/assets\/wizard.js" defer><\/script>/, `${name}: loads the busy-state script`);
}

test('setup wizard links to MCP client setup after launch', () => {
    const $ = load(startingPage({ host: 'propr-test.fly.dev', app: 'propr-test' }));
    assert.equal($('a[href="/connect-agent"]').text(), 'Connect via MCP');
});

test('setup wizard keeps primary paragraphs and list rows short', () => {
    const instance = { host: 'propr-test.fly.dev', app: 'propr-test' };
    const waiting = { userCode: 'ABCD-EFGH', verificationUri: 'https://github.com/login/device', interval: 5 };
    const runtime = { admin: 'octo', controlPlaneApp: instance.app, spritesPrefix: 'propr-0123456789abcdef-' };
    const pages = {
        claim: claimPage(instance),
        claimed: claimedElsewherePage(instance),
        github: githubPage(instance, PUBLIC_URL, { device: 'available' }),
        token: githubPage(instance, PUBLIC_URL),
        'github code': deviceCodePage(instance, waiting),
        'admin code': deviceCodePage(instance, waiting, 'admin'),
        manifest: manifestRedirectPage(instance, 'https://github.com/settings/apps/new', {}, 'test'),
        install: installPage(instance, 'propr-test'),
        admin: adminPage(instance, DEFAULT_REPOSITORIES, undefined, { path: 'connect' }),
        runtime: runtimePage(instance, runtime),
        finish: finishPage(instance, 'Sprites', undefined, { repositories: DEFAULT_REPOSITORIES }),
        starting: startingPage(instance),
        completed: setupCompletedPage(instance),
    };

    for (const [name, page] of Object.entries(pages)) {
        assertPageConventions(page, name);
        const $ = load(page);
        assert.match($('style').text(), /code,\.badge,a\.external\{white-space:nowrap\}/);
        $('.hint, details.why, .sr').remove();
        $('br').replaceWith('\u2028');
        $('.card p, .card li').each((_, row) => {
            for (const line of $(row).clone().find('ul, ol').remove().end().text().split('\u2028')) {
                const text = line.trim().replace(/\s+/g, ' ');
                assert.ok(text.length <= 90, `${name}: ${text.length} characters in "${text}"`);
            }
        });
    }
});

test('branding: ProPR logo and favicon served by the wizard itself, "on Fly.io" linking the app, progress steps', async () => {
    const h = await startWizard();
    const claimPage = await (await h.request('/setup')).text();
    assert.match(claimPage, /<img src="\/setup\/assets\/logo.png" alt="ProPR"/);
    assert.match(claimPage, /<link rel="icon" type="image\/png" href="\/setup\/assets\/favicon.png">/);
    assert.match(claimPage, /class="on-fly">on <a class="external" href="https:\/\/fly.io\/apps\/propr-test" target="_blank"[^>]*>Fly.io<.*<span class="host">propr-test.fly.dev<\/span>/);
    assert.match(claimPage, /<li class="current" aria-current="step">.*1\. <\/span>Setup code<span class="sr"> \(current\)/);
    assertPageConventions(claimPage, 'claim');

    // Assets need no claim: they hold nothing about the instance.
    const favicon = await h.request('/setup/assets/favicon.png');
    assert.equal(favicon.headers.get('content-type'), 'image/png');
    assert.deepEqual(Buffer.from(await favicon.arrayBuffer()), readFileSync(join(import.meta.dirname, '../propr-ui/public/logo.png')), 'the Web UI favicon, byte for byte');
    const logo = Buffer.from(await (await h.request('/setup/assets/logo.png')).arrayBuffer());
    assert.equal(logo.subarray(1, 4).toString(), 'PNG');
    assert.deepEqual([logo.readUInt32BE(16), logo.readUInt32BE(20)], [208, 64], 'the logo, at twice its 32px display height');
    const script = await h.request('/setup/assets/wizard.js');
    assert.match(script.headers.get('content-type')!, /^text\/javascript/);
    assert.equal(await script.text(), WIZARD_SCRIPT);
    assert.doesNotThrow(() => new Function(WIZARD_SCRIPT), 'the script parses');

    const cookie = await claim(h);
    const github = await h.request('/setup', { cookie });
    assert.match(github.headers.get('content-security-policy')!, /img-src 'self'; script-src 'self'; /);
    const githubPage = await github.text();
    assertPageConventions(githubPage, 'github');
    assert.match(githubPage, /<li class="done"><span class="dot" aria-hidden="true">✓<\/span><span class="label"><span class="sr">1\. <\/span>Setup code<span class="sr"> \(done\)/);
});

test('agent runtime: Sprites token page and scope with the exact prefix; Fly Machines prefilled; one form at a time', async () => {
    const h = await startWizard({ countMachines: async () => 1 });
    const cookie = await throughAdministrator(h);
    const page = await (await h.request('/setup', { cookie })).text();
    assertPageConventions(page, 'runtime');
    const prefix = spritesNamePrefix('propr-test', h.options.dataDir!);
    assert.ok(page.includes(`href="${SPRITES_TOKENS_URL}" target="_blank"`), 'links the Sprites tokens page in a new tab');
    const $ = load(page);
    const scope = $('ol.scope > li').toArray().map(item => $(item).text());
    assert.match(scope[0], /Click Create Token and copy the token\. Fly only shows it once\./);
    assert.match(scope[1], /New tokens are unrestricted\./);
    assert.match(scope[1], /Open the token's settings dropdown to scope it \(optional, recommended\)/);
    assert.equal($('ol.scope code').text(), prefix);
    assert.match(scope[1], /Max sprites 3 \(or your plan's limit\)/);
    assert.match(scope[1], /Expiry if you want one/);
    assert.equal(scope[2], 'Paste the token here.');
    assert.match(page, /<p>Setup starts with a pool of 2 Sprites for up to 2 parallel tasks\.<\/p>/);
    assert.match(page, /<p>The Free Plan allows 3 Sprites per organization\.<\/p>/);
    assert.match(page, /<p>With a token cap of 3, one Sprite is reserved for interactive logins\.<\/p>/);
    assert.match(page, /name="runtime" value="sprites" checked/, 'Sprites is the default');
    // Removing ProPR: the Sprites outlive the Fly app; the Settings action or the Sprites dashboard removes them.
    assert.match(page, /<details class="why"><summary>Removing ProPR<\/summary><div>The Sprites belong to the Sprites organization, not to the Fly app/);
    assert.ok(page.includes('Settings → Maintenance → Agent runtime</strong> and select <strong>Remove all Sprites of this instance</strong>'));
    assert.ok(page.includes(`delete the Sprites named <code>${prefix}*</code>`));
    assert.ok(page.includes('href="https://docs.propr.dev/docs/tutorials/setup-fly#removing-propr" target="_blank"'));
    // Fly Machines: everything prefilled, the build-your-own image behind Advanced.
    assert.match(page, /id="flyApp"[^>]*value="propr-test-agents"/);
    assert.equal(DEFAULT_AGENT_IMAGE, `propr/agent:${PROPR_VERSION}`);
    assert.ok(page.includes(`id="flyImage" name="flyImage" type="text" autocomplete="off" spellcheck="false" placeholder="${DEFAULT_AGENT_IMAGE}" value="${DEFAULT_AGENT_IMAGE}"`));
    assert.match(page, /id="flyMachinesMax"[^>]*value="2"/, '3 minus this app\'s one Machine');
    assert.ok(page.includes('<pre>fly apps create <span data-agent-app>propr-test-agents</span> &amp;&amp; fly tokens create deploy --app <span data-agent-app>propr-test-agents</span> --expiry 8760h</pre>'));
    assert.match(page, /href="https:\/\/fly.io\/dashboard\/personal" target="_blank"/);
    assert.match(page, /<details class="advanced"><summary>Advanced: build your own agent image<\/summary>[^]*Dockerfile.agent/);
    assert.match(page, /\.option:not\(:has\(input\[name=runtime\]:checked\)\) \.panel\{display:none\}/, 'unchosen options are collapsed');
    // Hints are one sentence; longer explanations sit behind "Why?".
    const hints = $('p.hint');
    assert.ok(hints.length > 0, 'the runtime page has hints');
    for (const hint of hints.toArray()) {
        const text = $(hint).text();
        const sentences = text.split(/[.!?](?:\s|$)/).filter(part => part.trim());
        assert.ok(sentences.length <= 1, `expected at most one sentence in "${text}"`);
    }
    assert.ok((page.match(/<details class="why">/g) ?? []).length >= 2);
});

test('pasted wizard secrets render empty with masking and password manager opt-outs', async () => {
    const h = await startWizard();
    const claimPage = await (await h.request('/setup')).text();
    const cookie = await claim(h);
    const github = await (await h.request('/setup', { cookie })).text();
    const runtime = runtimePage({ host: 'propr-test.fly.dev' }, {
        admin: 'demo', controlPlaneApp: 'propr-test', spritesPrefix: 'propr-example-',
    });

    for (const [page, ids] of [[claimPage, ['code']], [github, ['githubToken']], [runtime, ['spritesToken', 'flyToken']]] as const) {
        const $ = load(page);
        assert.equal($('input[type="password"]').length, 0);
        for (const id of ids) {
            const input = $(`input#${id}.secret-masked`);
            assert.equal(input.attr('type'), 'text');
            assert.equal(input.attr('value'), undefined);
            assert.equal(input.attr('autocomplete'), 'off');
            assert.equal(input.attr('autocapitalize'), 'off');
            assert.equal(input.attr('spellcheck'), 'false');
            assert.equal(input.attr('data-lpignore'), 'true');
            assert.ok(input.is('[data-1p-ignore][data-bwignore]'));
            assert.equal($(`button[type="button"][aria-controls="${id}"]`).text(), 'Show');
        }
    }
});

test('agent runtime: the defaults save as shown, and the next step shows what the check found', async () => {
    const seen: Array<string | undefined> = [];
    const h = await startWizard({
        countMachines: async () => 2,
        validators: {
            sprites: async (token, prefix) => { seen.push(prefix); if (token !== 'good-sprites') throw new Error('401'); return { organization: 'personal', running: 1, runningLimit: 3 }; },
            flyMachineCount: async () => 0,
        },
    });
    const cookie = await throughAdministrator(h);
    assert.match(await (await h.request('/setup', { cookie })).text(), /id="flyMachinesMax"[^>]*value="1"/, '3 minus this app\'s two Machines');
    // Fly Machines with the prefilled image (left as shown) and the computed default.
    const fly = await h.request('/setup/runtime', { method: 'POST', cookie, form: { runtime: 'fly-machines', flyApp: 'propr-agents', flyToken: 'FlyV1 agent', flyImage: DEFAULT_AGENT_IMAGE, flyMachinesMax: '1' } });
    assert.equal(fly.status, 303);
    let finish = await (await h.request('/setup', { cookie })).text();
    assert.match(finish, /<div class="notice" role="status"><strong>✓ Checked:<\/strong> Token works · agent app propr-agents<p class="hint">0 Machines in it now · up to 1 agent Machine at once<\/p><\/div>/);
    assert.equal(readLaunchConfig(h.store).env.PROPR_FLY_IMAGE, DEFAULT_AGENT_IMAGE);
    assertPageConventions(finish, 'finish');
    // Sprites: listed under this instance's prefix; the summary replaces the earlier one.
    assert.equal((await h.request('/setup/runtime', { method: 'POST', cookie, form: { runtime: 'sprites', spritesToken: 'good-sprites' } })).status, 303);
    assert.deepEqual(seen, [spritesNamePrefix('propr-test', h.options.dataDir!)]);
    assert.equal(readLaunchConfig(h.store).env.PROPR_SPRITES_MAX, '2');
    assert.equal(readLaunchConfig(h.store).env.WORKER_CONCURRENCY, '2');
    finish = await (await h.request('/setup', { cookie })).text();
    assert.match(finish, /✓ Checked:<\/strong> Token works · organization personal<p class="hint">2 of 3 Sprites free<\/p>/);
    assert.ok(!finish.includes('good-sprites'));
    const runtimeHelp = load(runtimePage({ host: 'propr-test.fly.dev' }, {
        admin: 'demo', controlPlaneApp: 'propr-test', spritesPrefix: 'propr-example-',
    }, undefined, { runtime: 'none' }));
    const notYet = runtimeHelp('input[value="none"]').closest('.option');
    assert.match(notYet.text(), /leaves labeled issues and PR follow-ups untouched/);
    assert.match(notYet.text(), /picked up on the next scan/);
    // "Not yet" checks nothing, so it claims nothing.
    assert.equal((await h.request('/setup/runtime', { method: 'POST', cookie, form: { runtime: 'none' } })).status, 303);
    assert.doesNotMatch(await (await h.request('/setup', { cookie })).text(), /class="notice"/);
    assert.equal(readLaunchConfig(h.store).runtimeCheck, undefined);
});

test('a failed check re-renders the step with an inline error and a fresh button', async () => {
    const h = await startWizard();
    const cookie = await throughAdministrator(h);
    const secret = 'unrecognized-sprites-token';
    const failed = await h.request('/setup/runtime', { method: 'POST', cookie, form: { runtime: 'sprites', spritesToken: secret } });
    assert.equal(failed.status, 400);
    const page = await failed.text();
    assert.match(page, /<p class="error" role="alert">That Sprites token could not list Sprites/);
    assert.match(page, /<button type="submit" data-busy="Checking…">Check and save<\/button>/);
    assert.doesNotMatch(page, /class="notice"/);
    assert.ok(!page.includes(secret));
});

/** Start a device sign-in from the GitHub step; returns the code page's path. */
async function startDevice(h: Harness, cookie: string): Promise<Response> {
    return h.request('/setup/connect/device', { method: 'POST', cookie, form: {} });
}

test('device sign-in: the default ProPR App path shows a GitHub code, polls on GitHub\'s interval and enrolls; nothing of it is kept or logged', async () => {
    const device = deviceFake({ polls: ['pending', 'slow_down', 'token'] });
    const h = await startWizard({ device });
    const cookie = await claim(h);
    const step = await (await h.request('/setup', { cookie })).text();
    assert.match(step, /action="\/setup\/connect\/device"/, 'signing in with GitHub is the default');
    assert.match(step, /<details class="advanced"><summary>Paste a GitHub token instead/, 'the pasted token is the collapsed fallback');
    assert.equal(h.calls.length, 0, 'nothing is sent to GitHub before the click');

    const started = await startDevice(h, cookie);
    assert.equal(started.status, 303);
    assert.equal(started.headers.get('location'), '/setup/connect/device');
    assert.deepEqual(device.started, ['Iv23liTCmmSNYyD0NtZA'], 'the shared ProPR App\'s public client ID');

    const waiting = await (await h.request('/setup/connect/device', { cookie })).text();
    assert.ok(waiting.includes(USER_CODE), 'the claimant sees the user code');
    assert.ok(waiting.includes('href="https://github.com/login/device"'));
    assert.match(waiting, /<meta http-equiv="refresh" content="5;url=\/setup\/connect\/device">/, 'no-JS polling through a refresh');
    assert.ok(!waiting.includes(DEVICE_CODE), 'the device code is never rendered');
    assert.equal(device.tokenPolls, 0, 'GitHub is not asked before its interval');

    h.advance(5_000);
    assert.equal((await h.request('/setup/connect/device', { cookie })).status, 200);
    assert.equal(device.tokenPolls, 1, 'authorization_pending');
    h.advance(5_000);
    const slowed = await (await h.request('/setup/connect/device', { cookie })).text();
    assert.equal(device.tokenPolls, 2);
    assert.match(slowed, /content="10;url=/, 'slow_down raises the interval');
    h.advance(5_000);
    await h.request('/setup/connect/device', { cookie });
    assert.equal(device.tokenPolls, 2, 'the slower interval is honoured');
    h.advance(5_000);
    const done = await h.request('/setup/connect/device', { cookie });
    assert.equal(done.status, 303);
    assert.equal(done.headers.get('location'), '/setup');
    assert.equal(device.tokenPolls, 3);

    assert.deepEqual(h.relay.enrolled, [{ installation_id: 77, label: 'fly:propr-test@machine-1' }]);
    assert.deepEqual(h.relay.auth.slice(0, 2), [`me Bearer ${DEVICE_USER_TOKEN}`, `enroll Bearer ${DEVICE_USER_TOKEN}`]);
    assert.equal(readLaunchConfig(h.store).env.PROPR_GH_RELAY_TOKEN, RELAY_TOKEN);
    assert.match(await (await h.request('/setup', { cookie })).text(), /Confirm the administrator/);
    assert.equal((await h.request('/setup/connect/device', { cookie })).headers.get('location'), '/setup', 'the code page is gone');

    const volume = volumeText(h.store);
    const logged = h.logs.join('\n');
    for (const secret of [DEVICE_USER_TOKEN, DEVICE_CODE, USER_CODE]) {
        assert.ok(!volume.includes(secret), `the volume must not contain ${secret}`);
        assert.ok(!logged.includes(secret), `logs must not contain ${secret}`);
    }
    assert.match(logged, /GitHub device sign-in/);
});

test('device flow not enabled on the ProPR App: the step falls back to a pasted token, says why, and stops offering the button', async () => {
    const device = deviceFake({ disabled: true });
    const h = await startWizard({ device });
    const cookie = await claim(h);
    const fallback = await startDevice(h, cookie);
    assert.equal(fallback.status, 200);
    const page = await fallback.text();
    assert.match(page, /Device sign-in isn't enabled for the ProPR App yet, so paste a token instead/);
    assert.match(page, /name="githubToken"/);
    assert.ok(!page.includes('action="/setup/connect/device"'), 'no button that would fail again');
    assert.ok(!/<p class="error"/.test(page), 'a fallback, not an error');

    const again = await (await h.request('/setup', { cookie })).text();
    assert.ok(!again.includes('action="/setup/connect/device"'));
    assert.equal(device.started.length, 1, 'GitHub is not asked again on every page');
    assert.equal((await enroll(h, cookie)).status, 303, 'the pasted token still enrolls');
    assert.deepEqual(h.relay.enrolled, [{ installation_id: 77, label: 'fly:propr-test@machine-1' }]);
});

test('device sign-in refused, expired or cancelled: back to the GitHub step with what to do, nothing stored', async () => {
    for (const [answer, message] of [['access_denied', /cancelled on GitHub/], ['expired_token', /code expired/]] as const) {
        const h = await startWizard({ device: deviceFake({ polls: [answer] }) });
        const cookie = await claim(h);
        await startDevice(h, cookie);
        h.advance(5_000);
        const failed = await h.request('/setup/connect/device', { cookie });
        assert.equal(failed.status, 400, answer);
        const page = await failed.text();
        assert.match(page, message, answer);
        assert.match(page, /action="\/setup\/connect\/device"/, `${answer}: start again offered`);
        assert.equal((await h.request('/setup/connect/device', { cookie })).headers.get('location'), '/setup', `${answer}: the code is dropped`);
        assert.equal(readLaunchConfig(h.store).connect, undefined);
    }

    // The code's own expiry, without asking GitHub.
    const expiring = await startWizard();
    const cookie = await claim(expiring);
    await startDevice(expiring, cookie);
    expiring.advance(901_000);
    assert.match(await (await expiring.request('/setup/connect/device', { cookie })).text(), /code expired/);
    assert.equal(expiring.device.tokenPolls, 0);

    const cancelled = await startWizard();
    const cancelCookie = await claim(cancelled);
    await startDevice(cancelled, cancelCookie);
    const cancel = await cancelled.request('/setup/connect/device/cancel', { method: 'POST', cookie: cancelCookie, form: {} });
    assert.equal(cancel.headers.get('location'), '/setup');
    assert.equal((await cancelled.request('/setup/connect/device', { cookie: cancelCookie })).headers.get('location'), '/setup');
});

test('device sign-in with more than one installation: pick without pasting anything; the held sign-in works once', async () => {
    const relay = relayFake({
        installations: [
            { installation_id: 77, account_login: 'octo', account_type: 'User' },
            { installation_id: 78, account_login: 'octo-org', account_type: 'Organization' },
        ],
    });
    const h = await startWizard({ relay, device: deviceFake({ polls: ['token'] }) });
    const cookie = await claim(h);
    await startDevice(h, cookie);
    h.advance(5_000);
    const pick = await h.request('/setup/connect/device', { cookie });
    assert.equal(pick.status, 200);
    const page = await pick.text();
    assert.match(page, /Pick one to finish connecting/);
    assert.ok(!page.includes('name="githubToken"'), 'no token to paste');
    assert.ok(!page.includes(DEVICE_USER_TOKEN));

    const picked = await h.request('/setup/connect/enroll', { method: 'POST', cookie, form: { installation: '78' } });
    assert.equal(picked.status, 303);
    assert.deepEqual(relay.enrolled, [{ installation_id: 78, label: 'fly:propr-test@machine-1' }]);
    assert.ok(!volumeText(h.store).includes(DEVICE_USER_TOKEN));
});

test('cancelling device enrollment during relay issuance revokes the unused grant', async () => {
    const enrolling = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const relay = relayFake({ holdEnroll: release.promise, enrollStarted: () => enrolling.resolve() });
    const h = await startWizard({ relay, device: deviceFake({ polls: ['token'] }) });
    const cookie = await claim(h);
    await startDevice(h, cookie);
    h.advance(5_000);
    const pending = h.request('/setup/connect/device', { cookie });
    await enrolling.promise;
    assert.equal((await h.request('/setup/connect/device/cancel', { method: 'POST', cookie })).status, 303);
    release.resolve();

    const stale = await pending;
    assert.equal(stale.status, 400);
    assert.match(await stale.text(), /GitHub sign-in changed/);
    assert.equal(readLaunchConfig(h.store).connect, undefined);
    assert.deepEqual(relay.revoked, [{ installation_id: 77, token_id: 'tok-1' }]);
    assert.equal(relay.auth.some(entry => entry.startsWith('mint ')), false);
});

test('a held device sign-in is used once: a second pick asks to sign in again', async () => {
    const relay = relayFake({
        installations: [
            { installation_id: 77, account_login: 'octo', account_type: 'User' },
            { installation_id: 78, account_login: 'octo-org', account_type: 'Organization' },
        ],
        fail: { enroll: 503 },
    });
    const h = await startWizard({ relay, device: deviceFake({ polls: ['token'] }) });
    const cookie = await claim(h);
    await startDevice(h, cookie);
    h.advance(5_000);
    await h.request('/setup/connect/device', { cookie });
    assert.equal((await h.request('/setup/connect/enroll', { method: 'POST', cookie, form: { installation: '78' } })).status, 400);
    const again = await h.request('/setup/connect/enroll', { method: 'POST', cookie, form: { installation: '78' } });
    assert.equal(again.status, 400);
    assert.match(await again.text(), /sign-in for this choice has expired/);
});

test('a relay of its own without PROPR_GH_DEVICE_CLIENT_ID gets the pasted token only; with one, its App is used', async () => {
    const custom = await startWizard({ relayUrl: 'https://relay.example/v1' });
    const page = await (await custom.request('/setup', { cookie: await claim(custom) })).text();
    assert.ok(!page.includes('action="/setup/connect/device"'));
    assert.match(page, /name="githubToken"/);
    assert.ok(!page.includes("isn't enabled"), 'not reported as disabled: it was never offered');

    const own = await startWizard({ relayUrl: 'https://relay.example/v1', deviceClientId: 'Iv23liOwnRelayApp00' });
    const cookie = await claim(own);
    assert.match(await (await own.request('/setup', { cookie })).text(), /action="\/setup\/connect\/device"/);
    await startDevice(own, cookie);
    assert.deepEqual(own.device.started, ['Iv23liOwnRelayApp00']);
});

test('claimed hosted wizard: PKCE, provisional challenge, verified credentials, then separately confirmed administrator', async () => {
    const gates = { proof: 'enabled', enroll: 'enabled', signIn: 'enabled' };
    const token = 'prt_' + 'a'.repeat(43), reg = '30677363-2b89-4044-8684-ceec566980a7';
    const tokenId = 'c41b92a3-5474-4019-afd3-e84ed3f0aa51';
    const code = 'pie_' + 'A'.repeat(43), authCode = 'pia_origin_' + 'A'.repeat(43);
    const path = '/.well-known/propr-instance?nonce=' + 'A'.repeat(43);
    let pkce: string | null = null;
    let pairingHtml = '';
    const adminStarted = Promise.withResolvers<void>(), finishAdmin = Promise.withResolvers<void>();
    const calls: string[] = [];
    let h!: Harness;
    h = await startWizard({ hostedGates: gates, hostedFetch: async (target, init) => {
        const url = new URL(String(target)), headers = new Headers(init?.headers);
        calls.push(url.href);
        assert.equal(init?.redirect, 'error');
        if (url.href === 'https://webhook.propr.dev/v1/relay-tokens/enroll/redeem') {
            assert.equal(headers.has('authorization'), false);
            const body = JSON.parse(String(init?.body));
            assert.equal(createHash('sha256').update(body.code_verifier).digest('base64url'), pkce);
            assert.ok(!pairingHtml.includes(body.code_verifier), 'the verifier is never rendered in the browser');
            assert.equal(body.origin, PUBLIC_URL);
            assert.equal(body.code, code);
            return Response.json({ status: 'pending', origin: PUBLIC_URL, token, expires_in: 600, challenge_path: '/.well-known/propr-instance', activation_path: '/v1/relay-tokens/enroll/activate' });
        }
        if (url.href === 'https://webhook.propr.dev/v1/relay-tokens/enroll/activate') {
            assert.equal(headers.get('authorization'), 'Bearer ' + token);
            assert.equal(readLaunchConfig(h.store).env.PROPR_GH_RELAY_TOKEN, undefined);
            const proof = await h.request(path);
            assert.ok(typeof (await proof.json()).proof === 'string');
            return Response.json({ status: 'verified', origin: PUBLIC_URL, token_id: tokenId, installation_id: 77, account_login: 'octo', label: 'fly:propr-test.fly.dev', registration: reg });
        }
        if (url.href === 'https://webhook.propr.dev/v1/installation-token') {
            assert.equal(readLaunchConfig(h.store).connect?.originRegistration, reg);
            assert.equal(headers.get('authorization'), 'Bearer ' + token);
            return Response.json({ token: 'ghs_test_installation' });
        }
        if (url.origin === 'https://api.github.com' && url.pathname === '/installation/repositories') {
            assert.equal(headers.get('authorization'), 'token ghs_test_installation');
            return Response.json({ repositories: [{ full_name: 'fixture/repository' }] });
        }
        if (url.href === 'https://webhook.propr.dev/v1/auth/instance-grants/redeem') {
            assert.equal(headers.get('authorization'), 'Bearer ' + token);
            assert.deepEqual(JSON.parse(String(init?.body)), { code: authCode });
            adminStarted.resolve();
            await finishAdmin.promise;
            return Response.json({ username: 'admin', avatar_url: null, access_token: 'gho_synthetic' });
        }
        assert.equal(url.href, 'https://api.github.com/user');
        assert.equal(headers.get('authorization'), 'Bearer gho_synthetic');
        return Response.json({ login: 'admin', id: 651 });
    } });
    const cookie = await claim(h);
    const post = (p: string) => h.request(p, { method: 'POST', cookie });
    assert.equal((await h.request(path)).status, 404);
    assert.equal((await h.request('/setup/connect/hosted', { method: 'POST', cookie, origin: 'https://else.invalid' })).status, 403);
    const begin = await post('/setup/connect/hosted');
    assert.equal(begin.status, 303);
    assert.equal(begin.headers.get('location'), '/setup/connect/hosted', 'the owner sees the local pairing page before any cross-origin consent');
    const pairing = await h.request(begin.headers.get('location')!, { cookie });
    assert.equal(pairing.status, 200);
    assert.equal(pairing.headers.get('cache-control'), 'no-store');
    assert.equal(pairing.headers.get('x-frame-options'), 'DENY');
    assert.match(pairing.headers.get('content-security-policy')!, /frame-ancestors 'none'/);
    pairingHtml = await pairing.text();
    const page = load(pairingHtml);
    const link = page('a[href^="https://connect.propr.dev/instance-enroll"]');
    assert.equal(link.attr('target'), '_blank');
    assert.equal(link.attr('rel'), 'noopener noreferrer');
    const handoff = new URL(link.attr('href')!);
    assert.equal(handoff.origin, 'https://connect.propr.dev');
    assert.equal(handoff.pathname, '/instance-enroll');
    assert.equal(handoff.searchParams.get('origin'), PUBLIC_URL);
    assert.equal(handoff.searchParams.get('code_challenge_method'), 'S256');
    pkce = handoff.searchParams.get('code_challenge');
    const expectedCode = (createHash('sha256').update(pkce!, 'utf8').digest().readUInt32BE(0) % 1_000_000).toString().padStart(6, '0');
    assert.equal(page('#hosted-pairing-code').text(), expectedCode);
    assert.match(page('.card').text(), /Only approve if both pages show the same six-digit code and exact Fly address, and you started setup here yourself/);
    assert.strictEqual(handoff.searchParams.has('pairing_code'), false);
    assert.deepEqual([...handoff.searchParams.keys()].sort(), ['code_challenge', 'code_challenge_method', 'origin', 'state']);
    assert.ok(!pairingHtml.includes(token));
    assert.match(page('meta[http-equiv="refresh"]').attr('content')!, /^10;url=\/setup\/connect\/hosted$/);
    const refreshed = load(await (await h.request('/setup/connect/hosted', { cookie })).text());
    assert.equal(refreshed('#hosted-pairing-code').text(), expectedCode);
    assert.equal(refreshed('a[href^="https://connect.propr.dev/instance-enroll"]').attr('href'), handoff.href);
    assert.equal(calls.length, 0);
    const cb = '/setup/enroll/callback?code=' + code + '&state=' + handoff.searchParams.get('state');
    assert.equal((await h.request(cb)).status, 403);
    assert.equal((await h.request(cb + '&state=duplicate', { cookie })).status, 400);
    assert.equal(calls.length, 0);
    assert.equal((await h.request(cb, { cookie })).status, 303);
    assert.equal(calls.length, 4);
    const c = readLaunchConfig(h.store);
    assert.equal(c.env.PROPR_GH_RELAY_TOKEN, token);
    assert.equal(c.connect?.originRegistration, reg);
    assert.equal(c.env.PROPR_FLY_CONNECT_REGISTRATION, reg);
    assert.deepEqual(c.repositories, ['fixture/repository']);
    assert.equal(c.selectedRepositories, undefined);
    assert.equal(c.env.PROPR_ADMIN_USERS, undefined);
    assert.equal(c.admin, undefined);
    await h.request(cb, { cookie });
    assert.equal(calls.length, 4);
    const login = new URL((await post('/setup/admin/hosted')).headers.get('location')!);
    // The original pairing page can refresh while the new browser tab handles
    // administrator consent. It must retire the old code without cancelling admin.
    assert.equal((await h.request('/setup/connect/hosted', { cookie })).headers.get('location'), '/setup');
    assert.equal((await post('/setup/connect/hosted/cancel')).headers.get('location'), '/setup');
    assert.equal(login.searchParams.get('origin_registration'), reg);
    const bridge = await h.request('/api/auth/github/callback?code=' + authCode + '&state=' + login.searchParams.get('state'));
    assert.equal(bridge.headers.get('referrer-policy'), 'no-referrer');
    const local = bridge.headers.get('location')!;
    assert.ok(local.startsWith('/setup/admin/hosted/callback?'));
    assert.equal((await h.request(local)).status, 403);
    assert.equal(calls.length, 4);
    const adminCallback = h.request(local, { cookie });
    try {
        await adminStarted.promise;
        // The original tab can refresh during the exclusive admin callback too.
        for (const path of ['/setup/connect/hosted', '/setup', '/setup']) {
            const waiting = await h.request(path, { cookie });
            assert.equal(waiting.status, 200);
            assert.equal(waiting.headers.get('location'), null);
            const html = await waiting.text();
            assert.match(html, /Finishing setup/);
            assert.doesNotMatch(html, /name="githubToken"|id="hosted-pairing-code"|instance-enroll|gho_synthetic/);
            assert.equal(load(html)('form').length, 0);
        }
        const unclaimed = await h.request('/setup', { cookie: SETUP_CLAIM_COOKIE + '=invalid' });
        assert.equal(unclaimed.status, 403);
        assert.doesNotMatch(await unclaimed.text(), /Finishing setup/);
        assert.equal((await h.request(local, { cookie })).headers.get('location'), '/setup');
        assert.equal((await post('/setup/admin/confirm')).headers.get('location'), '/setup');
        assert.equal(readLaunchConfig(h.store).admin, undefined);
        assert.equal(calls.filter(url => url.endsWith('/instance-grants/redeem')).length, 1);
    } finally { finishAdmin.resolve(); await adminCallback.catch(() => undefined); }
    assert.equal((await adminCallback).status, 303);
    const signedIn = readLaunchConfig(h.store);
    assert.deepEqual(signedIn.admin, { id: 651, login: 'admin' });
    assert.equal(signedIn.env.PROPR_ADMIN_USERS, undefined);
    assert.equal((await post('/setup/admin/confirm')).status, 303);
    assert.equal(readLaunchConfig(h.store).env.PROPR_ADMIN_USERS, 'admin');
    assert.ok(!JSON.stringify(readLaunchConfig(h.store)).includes('gho_synthetic'));
    assert.ok(!h.logs.join('\n').includes(token));
    assert.equal((await h.request(path)).status, 200);
});

for (const succeeds of [true, false]) {
    test(`pairing tab waits without redirects or new credentials during hosted activation (${succeeds ? 'success' : 'failure'})`, async () => {
        const redeemStarted = Promise.withResolvers<void>(), finishRedeem = Promise.withResolvers<void>();
        const activateStarted = Promise.withResolvers<void>(), finishActivate = Promise.withResolvers<void>();
        const token = 'prt_' + 't'.repeat(43), code = 'pie_' + 'C'.repeat(43);
        const registration = '30677363-2b89-4044-8684-ceec566980a7';
        const tokenId = 'c41b92a3-5474-4019-afd3-e84ed3f0aa51';
        const calls: string[] = [];
        let verifier = '';
        const h = await startWizard({ hostedGates: { proof: 'enabled', enroll: 'enabled' }, hostedFetch: async (target, init) => {
            const url = new URL(String(target));
            calls.push(url.pathname);
            if (url.pathname === '/v1/relay-tokens/enroll/redeem') {
                verifier = JSON.parse(String(init?.body)).code_verifier;
                redeemStarted.resolve();
                await finishRedeem.promise;
                return Response.json({ status: 'pending', origin: PUBLIC_URL, token, expires_in: 600, challenge_path: '/.well-known/propr-instance', activation_path: '/v1/relay-tokens/enroll/activate' });
            }
            if (url.pathname === '/v1/relay-tokens/enroll/activate') {
                assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer ' + token);
                activateStarted.resolve();
                await finishActivate.promise;
                return succeeds
                    ? Response.json({ status: 'verified', origin: PUBLIC_URL, token_id: tokenId, installation_id: 77, account_login: 'octo', label: 'fly:propr-test.fly.dev', registration })
                    : Response.json({ error: 'failed' }, { status: 503 });
            }
            if (url.pathname === '/v1/installation-token') return Response.json({ token: 'ghs_test_installation' });
            if (url.pathname === '/installation/repositories') return Response.json({ repositories: [{ full_name: 'fixture/repository' }] });
            throw new Error('Unexpected request');
        } });
        const cookie = await claim(h), route = '/setup/connect/hosted';
        const post = (path: string) => h.request(path, { method: 'POST', cookie });
        assert.equal((await post(route)).headers.get('location'), route);
        const first = load(await (await h.request(route, { cookie })).text());
        const handoff = new URL(first('a[href^="https://connect.propr.dev/instance-enroll"]').attr('href')!);
        const pairingCode = first('#hosted-pairing-code').text();
        assert.match(pairingCode, /^\d{6}$/);
        assert.equal(calls.length, 0);
        const callbackPath = '/setup/enroll/callback?code=' + code + '&state=' + handoff.searchParams.get('state');
        // The confirmation tab owns the callback while the original tab is still refreshing.
        const callback = h.request(callbackPath, { cookie });
        async function expectWaiting() {
            for (const path of [route, '/setup', '/setup']) {
                const response = await h.request(path, { cookie });
                assert.equal(response.status, 200, 'a claimant read during activation must not redirect to itself');
                assert.equal(response.headers.get('location'), null);
                assert.equal(response.headers.get('cache-control'), 'no-store');
                assert.equal(response.headers.get('x-frame-options'), 'DENY');
                const html = await response.text(), page = load(html);
                assert.match(page('.card').text(), /Finishing setup/);
                assert.match(page('meta[http-equiv="refresh"]').attr('content')!, /^3;url=\/setup$/);
                assert.equal(page('form,#hosted-pairing-code,a[href*="instance-enroll"]').length, 0);
                assert.ok(!page('.card').text().includes(pairingCode));
                for (const privateValue of [handoff.searchParams.get('state')!, handoff.searchParams.get('code_challenge')!, verifier, token, code]) {
                    assert.ok(!html.includes(privateValue), 'no enrollment data in the waiting page');
                }
            }
            for (const foreignCookie of [undefined, SETUP_CLAIM_COOKIE + '=invalid']) {
                const unclaimed = await h.request(route, { cookie: foreignCookie });
                assert.equal(unclaimed.status, 403);
                assert.doesNotMatch(await unclaimed.text(), /Finishing setup/);
            }
            assert.equal(readLaunchConfig(h.store).env.PROPR_GH_RELAY_TOKEN, undefined);
            // Writes and duplicate callbacks remain fenced. They can safely return
            // to /setup, which now renders a finite waiting response.
            assert.equal((await post(route)).headers.get('location'), '/setup');
            assert.equal((await post(route + '/cancel')).headers.get('location'), '/setup');
            assert.equal((await h.request(callbackPath, { cookie })).headers.get('location'), '/setup');
        }
        try {
            await redeemStarted.promise;
            await expectWaiting();
            assert.deepEqual(calls, ['/v1/relay-tokens/enroll/redeem']);
            const probe = '/.well-known/propr-instance?nonce=' + 'A'.repeat(43);
            assert.equal((await h.request(probe)).status, 404, 'no provisional proof before redemption');
            finishRedeem.resolve();
            await activateStarted.promise;
            await expectWaiting();
            assert.equal((await h.request(probe)).status, 200, 'proof remains available during activation');
            assert.deepEqual(calls, ['/v1/relay-tokens/enroll/redeem', '/v1/relay-tokens/enroll/activate']);
        } finally {
            // Always release the held real HTTP callback, including on an assertion failure.
            finishRedeem.resolve();
            finishActivate.resolve();
            await callback.catch(() => undefined);
        }
        const result = await callback;
        assert.equal(result.status, succeeds ? 303 : 400);
        const saved = readLaunchConfig(h.store);
        assert.equal(saved.env.PROPR_GH_RELAY_TOKEN, succeeds ? token : undefined);
        assert.equal(saved.connect?.originRegistration, succeeds ? registration : undefined);
        assert.equal((await h.request(route, { cookie })).headers.get('location'), '/setup');
        for (let tab = 0; tab < 2; tab++) {
            const page = load(await (await h.request('/setup', { cookie })).text());
            assert.doesNotMatch(page('.card').text(), /Finishing setup/);
            assert.equal(page('#hosted-pairing-code').length, 0);
            assert.equal(page('form[action="/setup/admin/device"]').length + page('form[action="/setup/admin/hosted"]').length > 0, succeeds);
            assert.equal(page('form[action="/setup/connect/hosted"]').length > 0, !succeeds);
        }
    });
}

test('claimed pairing page does not leak or renew attempts; expiry, retries and cancellation clear obsolete codes', async () => {
    const h = await startWizard({ hostedGates: { proof: 'enabled', enroll: 'enabled' }, hostedFetch: async () => assert.fail('no relay calls before consent') });
    const cookie = await claim(h);
    const route = '/setup/connect/hosted';
    const post = () => h.request(route, { method: 'POST', cookie });
    const read = async () => load(await (await h.request(route, { cookie })).text());
    const href = ($: ReturnType<typeof load>) => new URL($('a[href^="https://connect.propr.dev/instance-enroll"]').attr('href')!);
    const callback = (url: URL) => '/setup/enroll/callback?code=pie_' + 'A'.repeat(43) + '&state=' + url.searchParams.get('state');
    assert.equal((await h.request(route, { cookie })).headers.get('location'), '/setup');
    assert.equal((await post()).headers.get('location'), route);
    const first = href(await read());
    const unclaimed = await h.request(route);
    assert.equal(unclaimed.status, 403);
    assert.doesNotMatch(await unclaimed.text(), /id="hosted-pairing-code"|instance-enroll/);
    assert.equal((await h.request(route + '?code=untrusted', { cookie })).status, 200);
    assert.equal(href(await read()).href, first.href);
    assert.equal((await post()).headers.get('location'), route);
    const retry = href(await read());
    assert.notEqual(retry.searchParams.get('state'), first.searchParams.get('state'));
    assert.notEqual(retry.searchParams.get('code_challenge'), first.searchParams.get('code_challenge'));
    assert.equal((await h.request(callback(first), { cookie })).status, 400);
    assert.equal(href(await read()).href, retry.href);
    assert.equal((await h.request(route + '/cancel', { method: 'POST', cookie, origin: 'null' })).status, 403);
    assert.equal(href(await read()).href, retry.href);
    assert.equal((await h.request(route + '/cancel', { method: 'POST', cookie })).headers.get('location'), '/setup');
    assert.equal((await h.request(route, { cookie })).headers.get('location'), '/setup');
    assert.equal((await h.request(callback(retry), { cookie })).status, 400);
    await post();
    const expiring = href(await read());
    h.advance(300_000);
    assert.equal((await h.request(route, { cookie })).headers.get('location'), '/setup');
    assert.equal((await h.request(callback(expiring), { cookie })).status, 400);
    assert.equal(readLaunchConfig(h.store).env.PROPR_GH_RELAY_TOKEN, undefined);
});

test('hosted enrollment does not appear on an ordinary or custom relay; it makes no calls', async () => {
    for (const opts of [{}, { hostedGates: { proof: 'enabled', enroll: 'enabled' }, relayUrl: 'https://relay.example/v1' }]) {
        const h = await startWizard({ ...opts, hostedFetch: () => { throw new Error('unexpected network request'); } });
        const cookie = await claim(h);
        assert.doesNotMatch(await (await h.request('/setup', { cookie })).text(), /action="\/setup\/connect\/hosted"/);
        assert.equal((await h.request('/setup/connect/hosted', { method: 'POST', cookie })).headers.get('location'), '/setup');
    }
});

test('a hosted callback error offers a clean setup page for retries without relaxing the Origin check', async () => {
    const h = await startWizard({ hostedGates: { proof: 'enabled', enroll: 'enabled', signIn: 'enabled' } });
    const cookie = await claim(h);
    for (const path of ['/setup/enroll/callback', '/setup/admin/hosted/callback']) {
        for (const claimant of [cookie, undefined]) {
            const error = await h.request(path + '?state=old&code=sensitive-synthetic-code', { cookie: claimant });
            assert.equal(error.status, claimant ? 400 : 403);
            assert.equal(error.headers.get('referrer-policy'), 'no-referrer');
            assert.equal(error.headers.get('cache-control'), 'no-store');
            const html = await error.text();
            assert.doesNotMatch(html, /<form\b|sensitive-synthetic-code/);
            const back = load(html)('a[href="/setup"]').attr('href');
            assert.equal(back, '/setup');
            const clean = await h.request(back!, { cookie });
            assert.equal(clean.headers.get('referrer-policy'), 'same-origin');
            assert.match(await clean.text(), /action="\/setup\/connect\/hosted"/);
        }
    }
    assert.equal((await h.request('/setup/connect/hosted', { method: 'POST', cookie, origin: 'null' })).status, 403);
    assert.equal((await h.request('/setup/connect/hosted', { method: 'POST', cookie })).status, 303);
});
