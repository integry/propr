import { BrowserSessionLifecycle } from './authSession.js';
/* eslint-disable max-lines -- browser, GitHub bearer, instance-token, Socket.IO, and preview auth share one policy boundary */
import passport from 'passport';
import { Strategy as GitHubStrategy, Profile } from 'passport-github2';
import session from 'express-session';
import { RedisStore } from 'connect-redis';
import { createClient } from 'redis';
import { randomBytes } from 'node:crypto';
import type { Express, Request, Response, NextFunction, RequestHandler } from 'express';
import { issueOAuthGrantRevision } from '@propr/core';
import { pollGitHubDeviceToken, requestGitHubDeviceCode, validateSessionSecret } from '@propr/shared';
import { validateGitHubToken } from './authBearer.js';
import { desktopAuthService, INSTANCE_TOKEN_PREFIX } from './desktopAuthService.js';
import { configureDemoMode, getDemoUser, isDemoMode } from './demoMode.js';
import { clearSessionForReauth, isGitHubTokenExpired, refreshGitHubTokenWithResult } from './authGithubTokens.js';
import { DEVICE_SIGN_IN_EXPIRED, githubReauthResponseBody, isDeviceGrant } from './deviceGrantRenewal.js';
import {
    clearReauthReason,
    clearReauthReasonHandler,
    destroyedSessionReason,
    generateSessionId,
    reauthReasonHandler,
    rememberDestroyedSessionReason,
    rememberReauthReason,
    rememberedReauthReason,
    unauthenticatedResponseBody,
} from './reauthReasonCookie.js';
import { getValidatedRedirectTo, getDefaultRedirectUrl } from './authRedirect.js';
import { isUserWhitelisted } from './userWhitelist.js';
import type { GitHubUser } from './authTypes.js';
import { createAuthRequestRateLimiter } from './requestRateLimits.js';
import {
    clearSessionCookie,
    completeAuthenticatedSession,
    getSessionCookieDomain,
    redirectAuthError,
    shouldUseSecureSessionCookie,
    type AuthSession,
} from './authSession.js';
import {
    acceptsConnectGrant,
    buildConnectAuthorizationUrl,
    flyLoginRegistration,
    redeemConnectAuthorizationCode,
    resolveBrowserAuthMode,
    type BrowserAuthMode,
} from './connectAuth.js';
import {
    authenticatedUserResponse,
    isBootstrapAdmin,
    resolveAuthorization,
    resolveInstanceAuthorization,
    type InstanceAuthorization,
} from './authorization.js';
import { captureVisualPreviewCredentialFromAdminLogin } from './services/visualPreviewOAuth.js';
import { githubUserGrantService } from './githubUserGrantService.js';
import { rememberCreator } from './services/creatorProjection.js';
import './authTypes.js';
import { timeApiStage } from './apiPerformanceTiming.js';
import { createCorsOriginValidator } from './corsValidation.js';
import { loopbackOAuthStartRedirect } from './authLoopbackOrigin.js';
import { registerDeviceSignInRoutes, type DeviceSignInDependencies } from './deviceAuth.js';
import type { FlySetupSession } from './flySetupSession.js';

declare module 'express-session' {
    interface SessionData {
        csrfToken?: string;
    }
}

export { refreshGitHubTokenIfNeeded } from './authGithubTokens.js';
export { getSessionCookieDomain, shouldUseSecureSessionCookie } from './authSession.js';
export type { GitHubUser } from './authTypes.js';

export interface SocketAuthMiddlewareBundle {
    /** Express-compatible middleware that must run on the Engine.IO handshake. */
    engineMiddleware: RequestHandler[];
    close(): Promise<void>;
}

export interface SocketPrincipal {
    user: GitHubUser;
    authorization: InstanceAuthorization;
}

export interface SocketAuthenticationDependencies {
    validateToken: typeof validateGitHubToken;
    validateInstanceToken?: typeof desktopAuthService.validateToken;
    isWhitelisted: typeof isUserWhitelisted;
    resolveInstanceAuthorization: typeof resolveInstanceAuthorization;
    refreshToken: typeof refreshGitHubTokenWithResult;
}

const defaultSocketAuthenticationDependencies: SocketAuthenticationDependencies = {
    validateToken: validateGitHubToken,
    validateInstanceToken: token => desktopAuthService.validateToken(token),
    isWhitelisted: isUserWhitelisted,
    resolveInstanceAuthorization,
    refreshToken: refreshGitHubTokenWithResult,
};

export class SocketAuthenticationError extends Error {
    constructor(
        public readonly code: string,
        message: string,
        /** Why a new sign-in is needed, e.g. `device_sign_in_expired`; the UI explains it on the login page. */
        public readonly reason?: string,
    ) {
        super(message);
        this.name = 'SocketAuthenticationError';
    }
}

export interface GitHubOAuthStrategyConfig {
    clientID: string;
    clientSecret: string;
    callbackURL: string;
}

export function createGitHubOAuthStrategy(config: GitHubOAuthStrategyConfig): GitHubStrategy {
    return new GitHubStrategy({
        ...config,
        // passport-github2's types narrow the inherited OAuth2 option to a
        // string, but passport-oauth2 uses the boolean form to enable its
        // random, session-backed state store.
        state: true as unknown as string,
    },
    // eslint-disable-next-line max-params
    function verifyCallback(accessToken: string, refreshToken: string, params: { expires_in?: number; refresh_token_expires_in?: number }, profile: Profile, done: (error: Error | null, user?: GitHubUser) => void) {
        console.log('User authenticated:', profile.username);

        const tokenExpiresAt = params.expires_in ? Date.now() + (params.expires_in * 1000) : undefined;
        const user: GitHubUser = {
            id: profile.id,
            login: profile.username || '',
            username: profile.username || '',
            displayName: profile.displayName || profile.username || '',
            email: profile.emails?.[0]?.value || null,
            avatarUrl: profile.photos?.[0]?.value || null,
            accessToken,
            refreshToken: refreshToken || undefined,
            tokenExpiresAt,
            refreshTokenExpiresAt: params.refresh_token_expires_in
                ? Date.now() + (params.refresh_token_expires_in * 1000)
                : undefined,
            oauthSource: 'github',
        };
        return done(null, user);
    });
}

/** Build the Connect callback with an injectable redeemer for route-level tests. */
export function createConnectCallbackHandler(
    redeem: typeof redeemConnectAuthorizationCode = redeemConnectAuthorizationCode,
): RequestHandler {
    return async (req: Request, res: Response) => {
        const authSession = req.session as AuthSession;
        const state = typeof req.query.state === 'string' ? req.query.state : '';
        const code = typeof req.query.code === 'string' ? req.query.code : '';
        const registration = authSession.flyOriginRegistration;
        delete authSession.flyOriginRegistration;
        if (!authSession.connectOAuthState || state !== authSession.connectOAuthState || !code
            || !acceptsConnectGrant(code, registration, process.env)) {
            delete authSession.connectOAuthState;
            redirectAuthError(res, 'oauth_state_mismatch');
            return;
        }

        // Consume local state before the network exchange. The Connect grant
        // itself is also one-use, so retrying this callback cannot create a
        // second session if the browser replays the URL.
        delete authSession.connectOAuthState;
        try {
            const user = await redeem({
                code,
                relayUrl: process.env.PROPR_GH_RELAY_URL!,
                relayToken: process.env.PROPR_GH_RELAY_TOKEN!,
            });
            req.login(user, { session: true, keepSessionInfo: true }, (loginError) => {
                if (loginError) {
                    console.error('Connect session login failed:', loginError);
                    redirectAuthError(res, 'session_unavailable');
                    return;
                }
                void completeAuthenticatedSessionWithPreviewCredential(req, res);
            });
        } catch (error) {
            console.error('Connect instance login failed:', error);
            redirectAuthError(res, 'connect_login_failed');
        }
    };
}

async function completeAuthenticatedSessionWithPreviewCredential(req: Request, res: Response): Promise<void> {
    clearReauthReason(req, res);
    await captureLoginGrants(req);
    completeAuthenticatedSession(req, res);
}

export function createFlySetupSessionHandler(handoff: FlySetupSession): RequestHandler {
    return (req, res, next) => {
        res.set('Cache-Control', 'no-store');
        const claim = handoff.take(req);
        if (claim) res.append('Set-Cookie', claim.clearCookie);
        if (!claim || !isBootstrapAdmin(claim.user.username) || !isUserWhitelisted(claim.user.username)) {
            res.redirect(getDefaultRedirectUrl());
            return;
        }
        req.login(claim.user, { session: true }, error => {
            if (error) {
                console.error('Fly setup session could not be saved');
                res.redirect(getDefaultRedirectUrl());
                return;
            }
            void completeAuthenticatedSessionWithPreviewCredential(req, res).catch(next);
        });
    };
}

/** Durable grant capture shared by every browser sign-in path. Never fails the login. */
async function captureLoginGrants(req: Request): Promise<void> {
    if (req.user && isUserWhitelisted(req.user.username)) {
        const grantRevision = issueOAuthGrantRevision();
        try {
            // Both stores receive the same revision. If this optional write
            // fails, the durable capture below is still newer than any prior
            // singleton credential and remains authoritative.
            const captured = await captureVisualPreviewCredentialFromAdminLogin(req.user, grantRevision);
            if (captured) console.log(`[visual-preview] Captured OAuth upload credential for administrator ${req.user.username}`);
        } catch (error) {
            // Preview uploads are optional; a storage or encryption issue must not
            // prevent an otherwise valid administrator from logging in.
            console.warn('[visual-preview] Could not capture OAuth upload credential during login:', (error as Error).message);
        }
        try {
            const captured = await githubUserGrantService.capture(req.user, grantRevision);
            if (captured) console.log(`Captured server-side GitHub grant for ${req.user.username}`);
        } catch (error) {
            // Browser sessions remain usable even if durable desktop metadata
            // authorization cannot be stored. Desktop callers receive bounded
            // reauthorization guidance from the metadata routes.
            console.warn('Could not capture GitHub user grant during login:', (error as Error).message);
        }
    }
    // The GitHub profile is in hand once per session: cache it so whatever this
    // user creates renders with their avatar without a GitHub lookup.
    if (req.user) await rememberCreator(req.user);
}

function getDeviceRedirectPath(redirectTo: unknown): string | undefined {
    if (typeof redirectTo !== 'string' || redirectTo.startsWith('//')) return undefined;
    const frontend = getValidatedRedirectTo(process.env.FRONTEND_URL);
    if (!frontend) return undefined;

    const origin = new URL(frontend).origin;
    const validated = getValidatedRedirectTo(redirectTo.startsWith('/') ? origin + redirectTo : redirectTo);
    if (!validated) return undefined;
    const target = new URL(validated);
    // URL normalization can turn a path like /a/..//host into //host.
    if (target.origin !== origin || target.pathname.startsWith('//')) return undefined;
    return target.pathname + target.search + target.hash;
}

/**
 * Finish a device sign-in poll with the normal session: whitelist first, then
 * Passport login (which regenerates the session id), grant capture, and a
 * JSON answer instead of a redirect.
 */
export function createDeviceFinishLogin(
    captureGrants: (req: Request) => Promise<void> = captureLoginGrants,
): DeviceSignInDependencies['finishLogin'] {
    return (req, res, user) => {
        const fail = (status: number, error: string, message: string) => {
            res.status(status).json({ status: 'failed', error, message });
        };
        if (!isUserWhitelisted(user.username)) {
            fail(403, 'not_authorized', 'This GitHub account is not authorized to use this instance.');
            return;
        }
        req.login(user, { session: true, keepSessionInfo: true }, (loginError) => {
            if (loginError) {
                console.error('Device sign-in session login failed:', (loginError as Error).message);
                fail(503, 'session_unavailable', 'GitHub sign-in could not be saved because the instance session store is unavailable. Try again shortly.');
                return;
            }
            void (async () => {
                clearReauthReason(req, res);
                await captureGrants(req);
                const authSession = req.session as AuthSession;
                const redirectTo = getDeviceRedirectPath(authSession.redirectTo);
                delete authSession.redirectTo;
                delete authSession.connectOAuthState;
                req.session.save((saveError) => {
                    if (saveError) {
                        console.error('Device sign-in session save failed:', saveError.message);
                        fail(503, 'session_unavailable', 'GitHub sign-in could not be saved because the instance session store is unavailable. Try again shortly.');
                        return;
                    }
                    res.json({ status: 'complete', redirectTo });
                });
            })();
        });
    };
}

/** Protect extension management without changing unrelated session routes. */
export function createSessionCsrfProtection(
    frontendUrl: string,
    cookieDomain: string | undefined,
): RequestHandler {
    const validateOrigin = createCorsOriginValidator(frontendUrl, cookieDomain);
    return (req, res, next) => {
        // Installed after Passport's session middleware and before any bearer
        // authentication. Explicit credentials without a logged-in session do
        // not confer ambient browser authority.
        if (!/^\/api\/instance\/extensions\/v1(?:\/|$)/i.test(req.path) || !req.isAuthenticated()) { next(); return; }

        if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) {
            req.session.csrfToken ??= randomBytes(32).toString('base64url');
            res.set('X-CSRF-Token', req.session.csrfToken);
            res.set('Cache-Control', 'no-store');
            next();
            return;
        }
        if (req.session.csrfToken && req.get('X-CSRF-Token') === req.session.csrfToken) {
            next();
            return;
        }

        // Browser mutations supply Origin even on same-origin requests. Never
        // accept a missing Origin merely because the CORS validator permits
        // native clients: cookie clients without Origin must send the token.
        const origin = req.get('Origin');
        if (!origin) { res.status(403).json({ error: 'CSRF validation failed' }); return; }
        validateOrigin(origin, (error, allowed) => {
            if (error || !allowed) { res.status(403).json({ error: 'CSRF validation failed' }); return; }
            next();
        });
    };
}

/** Start browser OAuth; exported with the callback factory for cookie-jar route tests. */
export function createOAuthStartHandler(browserAuthMode: BrowserAuthMode, demoModeAtStartup: boolean): RequestHandler {
    return (req: Request, res: Response, next: NextFunction) => {
        const useDeviceSignIn = browserAuthMode === 'device' && !demoModeAtStartup;
        const redirectTo = useDeviceSignIn
            ? getDeviceRedirectPath(req.query.redirect_to)
            : getValidatedRedirectTo(req.query.redirect_to as string | undefined);

        if (demoModeAtStartup) {
            res.redirect(redirectTo || getDefaultRedirectUrl());
            return;
        }

        if (useDeviceSignIn) {
            const authSession = req.session as AuthSession;
            const login = new URL('/login', process.env.FRONTEND_URL);
            if (redirectTo) login.searchParams.set('redirect_to', redirectTo);
            const loginUrl = login.toString();
            if (authSession.redirectTo === redirectTo) {
                res.redirect(loginUrl);
                return;
            }
            if (redirectTo) {
                authSession.redirectTo = redirectTo;
            } else {
                delete authSession.redirectTo;
            }
            req.session.save((error) => {
                if (error) {
                    console.error('Could not save device sign-in redirect:', error);
                    redirectAuthError(res, 'session_unavailable');
                    return;
                }
                res.redirect(loginUrl);
            });
            return;
        }

        // Create cookie-bound OAuth state only on the origin that receives the callback.
        const canonicalStart = browserAuthMode === 'disabled'
            ? null
            : loopbackOAuthStartRedirect(req, process.env.GH_OAUTH_CALLBACK_URL);
        if (canonicalStart) {
            res.redirect(canonicalStart);
            return;
        }

        if (redirectTo) {
            (req.session as AuthSession).redirectTo = redirectTo;
        } else {
            delete (req.session as AuthSession).redirectTo;
        }

        if (browserAuthMode === 'connect') {
            const state = randomBytes(32).toString('base64url');
            const authSession = req.session as AuthSession;
            const registration = flyLoginRegistration(process.env);
            authSession.connectOAuthState = state;
            authSession.flyOriginRegistration = registration;
            req.session.save((error) => {
                if (error) {
                    console.error('Could not save Connect OAuth state:', error);
                    redirectAuthError(res, 'session_unavailable');
                    return;
                }
                try {
                    res.redirect(buildConnectAuthorizationUrl({
                        connectOrigin: process.env.PROPR_CONNECT_URL,
                        callbackUrl: process.env.GH_OAUTH_CALLBACK_URL!,
                        state,
                        installationId: process.env.GH_INSTALLATION_ID,
                        originRegistration: registration,
                    }));
                } catch (buildError) {
                    console.error('Could not build Connect authorization URL:', buildError);
                    redirectAuthError(res, 'connect_not_configured');
                }
            });
            return;
        }

        if (browserAuthMode === 'disabled') {
            redirectAuthError(res, 'web_auth_not_configured');
            return;
        }
        passport.authenticate('github', { scope: ['user:email', 'read:org', 'repo'] })(req, res, next);
    };
}

export function setupAuth(app: Express, demoModeAtStartup = isDemoMode()): SocketAuthMiddlewareBundle {
    configureDemoMode(demoModeAtStartup);
    const browserAuthMode = demoModeAtStartup ? 'disabled' : resolveBrowserAuthMode();
    const requiredEnvVars = browserAuthMode === 'github'
        ? ['GH_OAUTH_CLIENT_ID', 'GH_OAUTH_CLIENT_SECRET', 'GH_OAUTH_CALLBACK_URL', 'FRONTEND_URL']
        : browserAuthMode === 'connect'
            ? ['PROPR_GH_RELAY_URL', 'PROPR_GH_RELAY_TOKEN', 'GH_OAUTH_CALLBACK_URL', 'FRONTEND_URL']
            : browserAuthMode === 'device'
                ? ['PROPR_GH_RELAY_URL', 'PROPR_GH_RELAY_TOKEN', 'FRONTEND_URL']
                : ['FRONTEND_URL'];
    const missingVars = requiredEnvVars.filter(v => !process.env[v]);
    if (missingVars.length > 0) {
        throw new Error(`Missing required environment variables: ${missingVars.join(', ')}`);
    }

    const sessionSecret = process.env.SESSION_SECRET;
    if (!demoModeAtStartup) {
        const sessionSecretError = validateSessionSecret(sessionSecret);
        if (sessionSecretError) throw new Error(sessionSecretError);
    }
    const engineMiddleware: RequestHandler[] = [];
    let close = async () => {};

    // Keep OAuth starts and callbacks bounded independently from the general
    // API quota. Session checks, logout, and auth metadata remain covered by
    // the general API limiter and must not exhaust the much smaller OAuth
    // bucket during normal UI use.
    app.use('/api/auth/github', createAuthRequestRateLimiter());

    if (!demoModeAtStartup) {
        // Create Redis client for session store
        // SESSION_REDIS_HOST allows PR previews to share sessions with main API via host Redis
        const sessionRedisHost = process.env.SESSION_REDIS_HOST || process.env.REDIS_HOST || 'redis';
        const sessionRedisPort = process.env.SESSION_REDIS_PORT || process.env.REDIS_PORT || '6379';
        const redisClient = createClient({ url: `redis://${sessionRedisHost}:${sessionRedisPort}` });
        redisClient.on('error', (err) => {
            console.error('Session Redis Client Error', err);
        });
        const connecting = redisClient.connect().catch(error => { console.error(error); });
        const lifecycle = new BrowserSessionLifecycle();
        close = () => lifecycle.close(async () => {
            // Destroy also cancels an in-progress connect/reconnect. Store work is drained.
            if (redisClient.isOpen) redisClient.destroy();
            await connecting;
            if (redisClient.isOpen) throw new Error('Browser session Redis remained open');
        });

        // Use Redis store for sessions to share across subdomains
        const redisStore = new RedisStore({ client: redisClient, prefix: 'propr:session:' });
        lifecycle.trackStore(redisStore);

        const cookieDomain = getSessionCookieDomain();
        const sessionMiddleware = session({
            store: redisStore,
            secret: sessionSecret!,
            genid: generateSessionId,
            resave: false,
            saveUninitialized: false,
            rolling: true, // Extend session expiration on each request
            cookie: {
                secure: shouldUseSecureSessionCookie(cookieDomain),
                httpOnly: true,
                maxAge: 30 * 24 * 60 * 60 * 1000, // 30 days
                ...(cookieDomain ? { domain: cookieDomain } : {}),
                sameSite: 'lax'
            }
        });
        const passportInitializeMiddleware = passport.initialize();
        const passportSessionMiddleware = passport.session();
        engineMiddleware.push(
            lifecycle.middleware,
            sessionMiddleware,
            passportInitializeMiddleware,
            passportSessionMiddleware,
        );
        app.use(lifecycle.middleware);
        app.use(sessionMiddleware);
        app.use(passportInitializeMiddleware);
        app.use(passportSessionMiddleware);
        app.use(createSessionCsrfProtection(process.env.FRONTEND_URL!, cookieDomain));

        if (browserAuthMode === 'github') {
            passport.use(createGitHubOAuthStrategy({
                clientID: process.env.GH_OAUTH_CLIENT_ID!,
                clientSecret: process.env.GH_OAUTH_CLIENT_SECRET!,
                callbackURL: process.env.GH_OAUTH_CALLBACK_URL!,
            }));
        }

        passport.serializeUser((user, done) => done(null, user));
        passport.deserializeUser((obj: Express.User, done) => done(null, obj));
    }

    // Routes
    // Accept optional redirect_to parameter for PR preview environments
    app.get('/api/auth/github', createOAuthStartHandler(browserAuthMode, demoModeAtStartup));

    if (demoModeAtStartup) {
        app.get('/api/auth/github/callback', (req: Request, res: Response) => {
            const redirectTo = getValidatedRedirectTo(req.query.redirect_to as string | undefined);
            res.redirect(redirectTo || getDefaultRedirectUrl());
        });
    } else if (browserAuthMode === 'github') {
        app.get('/api/auth/github/callback',
            (req: Request, res: Response, next: NextFunction) => {
                // Passport regenerates the session on login. Carry only the
                // validated return intent across it, without retaining other
                // anonymous session data or accepting callback query overrides.
                const redirectTo = getValidatedRedirectTo((req.session as AuthSession).redirectTo);
                delete (req.session as AuthSession).redirectTo;
                passport.authenticate('github', { failureRedirect: '/login' })(req, res, (error?: unknown) => {
                    if (error) {
                        next(error);
                        return;
                    }
                    if (redirectTo) (req.session as AuthSession).redirectTo = redirectTo;
                    next();
                });
            },
            completeAuthenticatedSessionWithPreviewCredential
        );
    } else if (browserAuthMode === 'connect') {
        app.get('/api/auth/github/callback', createConnectCallbackHandler());
    } else if (browserAuthMode === 'device') {
        app.get('/api/auth/github/callback', (_req: Request, res: Response) => {
            res.redirect(`${process.env.FRONTEND_URL}/login`);
        });
        registerDeviceSignInRoutes(app, {
            env: process.env,
            now: Date.now,
            fetchImpl: fetch,
            requestCode: requestGitHubDeviceCode,
            pollToken: pollGitHubDeviceToken,
            // Lazy: suites mock @propr/core with an enumerated export list.
            relayInstallationToken: async () => (await import('@propr/core')).getGitHubInstallationToken(),
            finishLogin: createDeviceFinishLogin(),
        });
    } else {
        app.get('/api/auth/github/callback', (_req: Request, res: Response) => {
            redirectAuthError(res, 'web_auth_not_configured');
        });
    }

    app.get('/api/auth/logout', (req: Request, res: Response) => {
        if (demoModeAtStartup) {
            res.redirect(`${process.env.FRONTEND_URL}/`);
            return;
        }

        req.logout((err) => {
            if (err) {
                console.error('Logout error:', err);
            }
            req.session.destroy((sessionErr) => {
                if (sessionErr) {
                    console.error('Session destroy error:', sessionErr);
                }
                clearSessionCookie(res);
                clearReauthReason(req, res);
                res.redirect(`${process.env.FRONTEND_URL}/login?logged_out=true`);
            });
        });
    });

    app.get('/api/auth/user', ensureAuthenticated, resolveAuthorization, (req: Request, res: Response) => {
        if (!req.user || !req.authorization) {
            res.status(500).json({ error: 'Instance authorization was not resolved' });
            return;
        }
        res.json(authenticatedUserResponse(req.user, req.authorization));
    });

    // Let the login page read the remembered reason and clear it after showing it.
    app.get('/api/auth/reauth-reason', reauthReasonHandler);
    app.post('/api/auth/reauth-reason/clear', clearReauthReasonHandler);

    app.get('/api/auth/demo-mode', (_req: Request, res: Response) => {
        res.json({ demoMode: demoModeAtStartup });
    });

    // Which sign-in the login page offers. Public, like demo-mode.
    app.get('/api/auth/sign-in-method', (_req: Request, res: Response) => {
        res.json({ mode: demoModeAtStartup ? 'demo' : browserAuthMode });
    });

    return { engineMiddleware, close };
}

/**
 * Authenticate a Socket.IO handshake using the same identities accepted by the
 * HTTP API. Browser clients normally arrive with a Passport session cookie;
 * non-browser clients may provide the normal Authorization: Bearer header.
 */
// Session refresh and two bearer credential classes intentionally fail closed here.
// eslint-disable-next-line complexity
export async function authenticateSocketRequest(
    req: Request,
    dependencies: SocketAuthenticationDependencies = defaultSocketAuthenticationDependencies,
): Promise<SocketPrincipal> {
    if (req.isAuthenticated?.() && req.user) {
        if (req.user.githubAuthInvalid) throw socketReauthRequired(req.user);

        if (isGitHubTokenExpired(req)) {
            const refreshResult = await dependencies.refreshToken(req, true);
            if (refreshResult.status === 'reauth-required' || req.user.githubAuthInvalid) throw socketReauthRequired(req.user);
            if (refreshResult.status === 'temporarily-unavailable') {
                throw new SocketAuthenticationError(
                    'GITHUB_TOKEN_REFRESH_UNAVAILABLE',
                    'GitHub authentication could not be refreshed',
                );
            }
        }

        if (!dependencies.isWhitelisted(req.user.username)) {
            throw new SocketAuthenticationError('USER_NOT_WHITELISTED', 'GitHub user is not allowed');
        }

        req.authenticationMethod = 'session';
        return {
            user: req.user,
            authorization: await dependencies.resolveInstanceAuthorization(req.user),
        };
    }

    const rawAuthHeader = req.headers.authorization;
    const authHeader = Array.isArray(rawAuthHeader) ? rawAuthHeader[0] : rawAuthHeader;
    if (authHeader?.startsWith('Bearer ')) {
        const token = authHeader.slice(7).trim();
        if (!token) {
            throw new SocketAuthenticationError('INVALID_BEARER_TOKEN', 'Bearer token is empty');
        }
        if (token.startsWith(INSTANCE_TOKEN_PREFIX)) {
            const identity = await (dependencies.validateInstanceToken
                ? dependencies.validateInstanceToken(token)
                : desktopAuthService.validateToken(token));
            if (!identity) {
                throw new SocketAuthenticationError('INVALID_INSTANCE_TOKEN', 'Instance token is invalid');
            }
            if (!dependencies.isWhitelisted(identity.user.username)) {
                throw new SocketAuthenticationError('USER_NOT_WHITELISTED', 'GitHub user is not allowed');
            }
            req.authenticationMethod = 'instance_token';
            req.instanceTokenId = identity.tokenId;
            return {
                user: identity.user,
                authorization: await dependencies.resolveInstanceAuthorization(identity.user),
            };
        }
        const bearerEnabled = process.env.ENABLE_BEARER_AUTH !== 'false';
        if (!bearerEnabled) {
            throw new SocketAuthenticationError('AUTHENTICATION_REQUIRED', 'Authentication required');
        }
        const user = await dependencies.validateToken(token);
        if (!user) {
            throw new SocketAuthenticationError('INVALID_BEARER_TOKEN', 'Bearer token is invalid');
        }
        if (!dependencies.isWhitelisted(user.username)) {
            throw new SocketAuthenticationError('USER_NOT_WHITELISTED', 'GitHub user is not allowed');
        }
        req.authenticationMethod = 'github_bearer';
        return {
            user,
            authorization: await dependencies.resolveInstanceAuthorization(user),
        };
    }

    // A session cleared for a new sign-in leaves its reason behind for this browser.
    const rememberedReason = rememberedReauthReason(req);
    if (rememberedReason) throw new SocketAuthenticationError('GITHUB_REAUTH_REQUIRED', 'GitHub authentication expired', rememberedReason);
    throw new SocketAuthenticationError('AUTHENTICATION_REQUIRED', 'Authentication required');
}

function socketReauthRequired(user: GitHubUser): SocketAuthenticationError {
    return new SocketAuthenticationError('GITHUB_REAUTH_REQUIRED', 'GitHub authentication expired', githubReauthResponseBody(user).reason);
}

/** Report a rejected renewal. Each concurrent response can be the first one the browser sees. */
async function rejectGitHubSession(req: Request, res: Response): Promise<void> {
    const body = githubReauthResponseBody(req.user);
    if (body.reason === DEVICE_SIGN_IN_EXPIRED) {
        // Publish before destroying the session so a store miss can still report why.
        await rememberDestroyedSessionReason(req, body.reason);
        await new Promise<void>(resolve => {
            req.session.destroy(error => {
                if (error) console.error('Error destroying session after GitHub auth invalidation:', error);
                resolve();
            });
        });
        clearSessionCookie(res);
        rememberReauthReason(res, body.reason);
    } else if (req.user?.githubAuthInvalid) {
        await clearSessionForReauth(req);
    }
    res.status(401).json(body);
}

// Keep REST precedence identical to Socket.IO: demo, session, instance token, GitHub bearer.
// eslint-disable-next-line complexity
export async function ensureAuthenticated(
    req: Request,
    res: Response,
    next: NextFunction,
    validateInstanceToken: (token: string) => ReturnType<typeof desktopAuthService.validateToken> = token => desktopAuthService.validateToken(token),
): Promise<void> {
    if (isDemoMode()) {
        res.set('X-ProPR-Demo-Mode', 'true');
        // Demo mode is deployment-wide: browser callers receive the synthetic read-only user.
        // Stale bearer headers are ignored so public demo visitors are treated consistently.
        (req as Request & { user: GitHubUser }).user = getDemoUser();
        req.authenticationMethod = 'demo';
        return next();
    }

    // Session-based auth (Passport)
    if (req.isAuthenticated()) {
        if (req.user?.githubAuthInvalid) {
            await rejectGitHubSession(req, res);
            return;
        }

        if (!isUserWhitelisted(req.user?.username)) {
            req.logout(() => {
                req.session.destroy(() => {
                    clearSessionCookie(res);
                    res.status(403).json({ error: 'Forbidden', code: 'USER_NOT_WHITELISTED', message: 'Your GitHub account is not authorized for this ProPR instance. Ask an admin to add you to the user whitelist.' });
                });
            });
            return;
        }

        if (isGitHubTokenExpired(req)) {
            const refreshResult = await timeApiStage('auth.session-grant-sync', () => refreshGitHubTokenWithResult(req, true));
            if (refreshResult.status === 'reauth-required' || req.user?.githubAuthInvalid) {
                await rejectGitHubSession(req, res);
                return;
            }
            if (refreshResult.status === 'temporarily-unavailable') {
                res.status(503).json({ error: 'GitHub token refresh unavailable', code: 'GITHUB_TOKEN_REFRESH_UNAVAILABLE', message: 'GitHub authentication could not be refreshed right now. Please retry shortly.' });
                return;
            }
        } else {
            // Await synchronization with the durable upload grant before a
            // downstream route can use an access token invalidated by rotation.
            // Temporary proactive-refresh failures do not invalidate a token
            // whose recorded expiry is still in the future.
            const refreshResult = await timeApiStage('auth.session-grant-sync', () => refreshGitHubTokenWithResult(req));
            if (req.user?.githubAuthInvalid || (refreshResult.status === 'reauth-required' && isDeviceGrant(req.user))) {
                await rejectGitHubSession(req, res);
                return;
            }
        }
        req.authenticationMethod = 'session';
        return next();
    }

    // Bearer token auth (desktop instance token or optional GitHub token for CLI)
    const authHeader = req.headers.authorization;

    if (authHeader?.startsWith('Bearer ')) {
        const token = authHeader.slice(7).trim();

        if (token.startsWith(INSTANCE_TOKEN_PREFIX)) {
            try {
                const identity = await validateInstanceToken(token);
                if (!identity) {
                    res.status(401).json({ error: 'Unauthorized: invalid instance token', code: 'INVALID_INSTANCE_TOKEN' });
                    return;
                }
                if (!isUserWhitelisted(identity.user.username)) {
                    res.status(403).json({ error: 'Forbidden', code: 'USER_NOT_WHITELISTED', message: 'Your GitHub account is not authorized for this ProPR instance. Ask an admin to add you to the user whitelist.' });
                    return;
                }
                (req as Request & { user: GitHubUser }).user = identity.user;
                req.authenticationMethod = 'instance_token';
                req.instanceTokenId = identity.tokenId;
                return next();
            } catch {
                res.status(401).json({ error: 'Unauthorized: instance token validation failed', code: 'INVALID_INSTANCE_TOKEN' });
                return;
            }
        }

        const bearerEnabled = process.env.ENABLE_BEARER_AUTH !== 'false';
        if (!bearerEnabled) {
            res.status(401).json({ error: 'Unauthorized' });
            return;
        }

        try {
            const user = await validateGitHubToken(token);
            if (user) {
                if (!isUserWhitelisted(user.username)) {
                    res.status(403).json({ error: 'Forbidden', code: 'USER_NOT_WHITELISTED', message: 'Your GitHub account is not authorized for this ProPR instance. Ask an admin to add you to the user whitelist.' });
                    return;
                }
                // Populate req.user so downstream handlers work the same way
                (req as Request & { user: GitHubUser }).user = user;
                req.authenticationMethod = 'github_bearer';
                return next();
            }
            res.status(401).json({ error: 'Unauthorized: invalid token' });
        } catch {
            res.status(401).json({ error: 'Unauthorized: token validation failed' });
        }
        return;
    }

    const reason = await destroyedSessionReason(req);
    if (reason) {
        clearSessionCookie(res);
        rememberReauthReason(res, reason);
    }
    res.status(401).json(unauthenticatedResponseBody(req, reason));
}
