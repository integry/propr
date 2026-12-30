/** Hosted owner enrollment and verified first-admin routes, used only inside the claimed Fly wizard. */
import { randomBytes } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { acceptsConnectGrant, buildConnectAuthorizationUrl, redeemConnectAuthorizationCode } from '../../packages/api/connectAuth.js';
import { answerFlyOriginProof, FLY_ORIGIN_PROOF_PATH } from '../../packages/api/flyConnectOrigin.js';
import { relayRepositories, storeConnectEnrollment } from './connectSetup.js';
import { GithubSetupError } from './githubSetup.js';
import { createHostedEnrollment, hostedSetupAvailable, type HostedSetupGates } from './hostedEnrollment.js';
import { readLaunchConfig, type LaunchConfig } from './launchConfig.js';
import type { LaunchStore } from './launchStore.js';
import { SETUP_CLAIM_COOKIE, type SetupAccess } from './setupAccess.js';
import { readCookie, sendSetupPage } from './setupHttp.js';
import { hostedPairingPage, type InstanceInfo, type SetupStep } from './setupPages.js';
import { currentSetupStep } from './setupSteps.js';

interface RouteContext {
    request: IncomingMessage;
    response: ServerResponse;
    url: URL;
    config: LaunchConfig;
    step: Exclude<SetupStep, 'claim'>;
}
export type Route = (context: RouteContext) => Promise<void> | void;

interface HostedWizardOptions {
    store: LaunchStore; access: SetupAccess; publicUrl: string; instance: InstanceInfo; relayUrl: string; hostedGates?: HostedSetupGates;
    fetcher?: typeof fetch; now?: () => number;
    keyExists: () => boolean;
    commitConfig: (update: (latest: LaunchConfig) => LaunchConfig) => Promise<LaunchConfig>;
    cancelDeviceEnrollment: () => void;
    redirect: (response: ServerResponse, location: string) => void;
    log: (message: string) => void;
}
export function createHostedWizardRoutes(options: HostedWizardOptions) {
    const { store, access, publicUrl, relayUrl, keyExists, commitConfig, redirect, log } = options;
    const origin = publicUrl;
    const hosted = hostedSetupAvailable(options.hostedGates, publicUrl, relayUrl) ? createHostedEnrollment(publicUrl, options.fetcher, options.now, options.hostedGates?.installation) : undefined;
    const hostedSignIn = (c: LaunchConfig) => Boolean(hosted && options.hostedGates?.signIn === 'enabled'
        && (!options.hostedGates.browserMode || options.hostedGates.browserMode === 'connect')
        && c.connect?.originRegistration && c.connect.originRegistration === c.env.PROPR_FLY_CONNECT_REGISTRATION && c.env.PROPR_GH_RELAY_URL === relayUrl);
    const clock = options.now ?? Date.now;
    let pendingAdmin: { state: string; expires: number; tokenId: string; registration: string } | undefined;
    const hostedRoutes: Record<string, Route> = hosted ? {
        'POST /setup/connect/hosted': ({ response, step }) => {
            if (step !== 'github') throw new GithubSetupError('The setup step changed.');
            hosted.start();
            redirect(response, '/setup/connect/hosted');
        },
        'GET /setup/connect/hosted': ({ response, step }) => {
            const consent = step === 'github' ? hosted.consent() : undefined;
            if (!consent) return redirect(response, '/setup');
            sendSetupPage(response, 200, hostedPairingPage(options.instance, consent), { hostedConnect: true });
        },
        'POST /setup/connect/hosted/cancel': ({ response, step }) => {
            if (step === 'github') hosted.cancel();
            redirect(response, '/setup');
        },
        'GET /setup/enroll/callback': async ({ request, response, url, step }) => {
            if (step !== 'github') throw new GithubSetupError('The setup step changed.');
            const stillClaimed = () => access.isClaimant(readCookie(request, SETUP_CLAIM_COOKIE))
                && currentSetupStep(readLaunchConfig(store), keyExists()) === 'github';
            await hosted.redeem(url.searchParams, stillClaimed, async (v) => {
                await commitConfig(latest => {
                    if (!stillClaimed() || currentSetupStep(latest, keyExists()) !== 'github') throw new GithubSetupError('The setup step changed.');
                    return storeConnectEnrollment(store, latest, {
                        ...v, originRegistration: v.registration, relayUrl, tokenPrefix: v.relayToken.slice(0, 12), repositories: [],
                    });
                });
            });
            options.cancelDeviceEnrollment();
            // The token is durable and verified before using ordinary relay APIs.
            // Listing is read-only: a transient failure must never repeat activation.
            const saved = readLaunchConfig(store);
            if (saved.connect?.originRegistration && access.isClaimant(readCookie(request, SETUP_CLAIM_COOKIE))) {
                try {
                    const repos = await relayRepositories({ relayUrl, bearer: saved.env.PROPR_GH_RELAY_TOKEN, fetcher: options.fetcher ?? fetch }, saved.connect.installationId);
                    await commitConfig(latest => {
                        if (latest.connect?.tokenId !== saved.connect!.tokenId || latest.env.PROPR_GH_RELAY_TOKEN !== saved.env.PROPR_GH_RELAY_TOKEN
                            || !access.isClaimant(readCookie(request, SETUP_CLAIM_COOKIE))) return latest;
                        return { ...latest, repositories: repos };
                    });
                } catch { log('fly-launch: connected; repository list unavailable, add repositories after setup'); }
            }
            redirect(response, '/setup');
        },
        'POST /setup/admin/hosted': ({ response, config, step }) => {
            if (!hostedSignIn(config) || step !== 'admin') throw new GithubSetupError('Enrolled sign-in is unavailable.');
            const registration = config.connect!.originRegistration!;
            const state = randomBytes(32).toString('base64url');
            pendingAdmin = { state, expires: clock() + 300_000, tokenId: config.connect!.tokenId, registration };
            redirect(response, buildConnectAuthorizationUrl({ callbackUrl: origin + '/api/auth/github/callback',
                state, installationId: config.connect!.installationId, originRegistration: registration }));
        },
        'GET /setup/admin/hosted/callback': async ({ request, response, config, step, url }) => {
            const attempt = pendingAdmin;
            const state = url.searchParams.get('state'), code = url.searchParams.get('code');
            if (!hostedSignIn(config) || step !== 'admin' || !attempt || attempt.expires <= clock() || attempt.state !== state
                || attempt.tokenId !== config.connect?.tokenId || attempt.registration !== config.connect?.originRegistration
                || url.searchParams.getAll('state').length !== 1 || url.searchParams.getAll('code').length !== 1 || !code
                || !acceptsConnectGrant(code, attempt.registration, { ...config.env, API_PUBLIC_URL: origin, FRONTEND_URL: origin,
                    GH_OAUTH_CALLBACK_URL: origin + '/api/auth/github/callback', PROPR_FLY_CONNECT_ORIGIN_PROOF: 'enabled', PROPR_FLY_CONNECT_SIGN_IN: 'enabled' })) {
                throw new GithubSetupError('This sign-in did not start in this setup session. Start again.');
            }
            pendingAdmin = undefined;
            const user = await redeemConnectAuthorizationCode({ code, relayUrl, relayToken: config.env.PROPR_GH_RELAY_TOKEN, fetchImpl: options.fetcher });
            await commitConfig(latest => {
                if (clock() >= attempt.expires || !access.isClaimant(readCookie(request, SETUP_CLAIM_COOKIE)) || currentSetupStep(latest, keyExists()) !== 'admin' || latest.connect?.tokenId !== attempt.tokenId
                    || latest.connect.originRegistration !== attempt.registration || latest.env.PROPR_GH_RELAY_TOKEN !== config.env.PROPR_GH_RELAY_TOKEN) {
                    throw new GithubSetupError('The administrator step changed. Start again.');
                }
                // Owner enrollment is not administrator authorization. Confirm the verified identity on the next page.
                return { ...latest, admin: { login: user.login, id: Number(user.id) } };
            });
            redirect(response, '/setup');
        },
    } : {};

    let probeWindow = { since: 0, requests: 0 };
    function serveOriginProbe(request: IncomingMessage, response: ServerResponse, done: boolean): void {
        // Provisional credential exists only during this activation and never reaches normal API auth.
        if (hosted && !done) {
            if (clock() - probeWindow.since >= 60_000) probeWindow = { since: clock(), requests: 0 };
            if (++probeWindow.requests > 60) { response.writeHead(429, { 'Cache-Control': 'no-store' }).end(); return; }
        }
        const saved = hosted && !done ? readLaunchConfig(store) : undefined;
        answerFlyOriginProof(request, response, { gate: hosted && !done ? 'enabled' : undefined,
            origin: publicUrl, relayToken: hosted?.provisionalToken() ?? (saved?.connect?.originRegistration ? saved.env.PROPR_GH_RELAY_TOKEN : undefined) });
    }

    /** The claim cookie has Path=/setup. Never redeem on the unclaimed /api hop. */
    function bridgeAdminCallback(response: ServerResponse, url: URL): void {
        if (!pendingAdmin || pendingAdmin.expires <= clock() || url.searchParams.getAll('state').length !== 1
            || url.searchParams.get('state') !== pendingAdmin.state || url.searchParams.getAll('code').length !== 1
            || !/^pia_origin_[A-Za-z0-9_-]{43}$/.test(url.searchParams.get('code') ?? '')) {
            redirect(response, '/setup');
            return;
        }
        const query = new URLSearchParams({ state: pendingAdmin.state, code: url.searchParams.get('code')! });
        response.writeHead(303, { Location: '/setup/admin/hosted/callback?' + query, 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' }).end();
    }

    return {
        enabled: Boolean(hosted), routes: hostedRoutes, signIn: hostedSignIn,
        exclusive: (path: string) => Boolean(hosted && ['/setup/enroll/callback', '/setup/admin/hosted/callback'].includes(path)),
        prepare(request: IncomingMessage, response: ServerResponse, url: URL, done: boolean): boolean {
            if (hosted && ['/setup/enroll/callback', '/setup/admin/hosted/callback', '/api/auth/github/callback'].includes(url.pathname)) {
                response.setHeader('Referrer-Policy', 'no-referrer');
            }
            if (url.pathname === FLY_ORIGIN_PROOF_PATH) {
                serveOriginProbe(request, response, done);
                return true;
            }
            if (hosted && !done && request.method === 'GET' && url.pathname === '/api/auth/github/callback') {
                bridgeAdminCallback(response, url);
                return true;
            }
            return false;
        },
        onClaimantRoute(path: string) {
            // The original pairing page can still refresh after the owner
            // returns in a second tab. Reads and stale buttons must not cancel
            // their administrator sign-in; the hosted routes own their state.
            if (!hosted || path === '/setup' || path === '/setup/connect/hosted' || path === '/setup/connect/hosted/cancel') return;
            if (path !== '/setup/enroll/callback') hosted.cancel();
            if (path !== '/setup/admin/hosted/callback' && path !== '/setup/admin/hosted') pendingAdmin = undefined;
        },
    };
}
