import { randomBytes, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { GitHubUser } from './authTypes.js';

export const FLY_SETUP_SESSION_PATH = '/api/auth/fly-setup';
export const FLY_SETUP_SESSION_COOKIE = 'propr_fly_setup_session';
const TTL_SECONDS = 600;
const cookie = (value: string, secure: boolean, maxAge: number): string =>
    `${FLY_SETUP_SESSION_COOKIE}=${value}; Path=${FLY_SETUP_SESSION_PATH}; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${secure ? '; Secure' : ''}`;

/** In-process, single-use transfer from the wizard to the API on the same origin. */
export function createFlySetupSession(now = Date.now) {
    let pending: { secret: string; user: GitHubUser; expiresAt: number; secure: boolean } | undefined;
    return {
        issue(admin: { login: string; id: number }, secure: boolean): string {
            const secret = randomBytes(32).toString('base64url');
            const { id, login } = admin;
            // Store only the verified browser identity. This also works with a
            // pasted token without granting the dashboard that token's scopes.
            const user = { id: String(id), login, username: login, displayName: login, avatarUrl: null, email: null };
            pending = { secret, user, secure, expiresAt: now() + TTL_SECONDS * 1000 };
            return cookie(secret, secure, TTL_SECONDS);
        },
        take(request: IncomingMessage): { user: GitHubUser; clearCookie: string } | undefined {
            if (pending && now() >= pending.expiresAt) pending = undefined;
            if (!pending || request.method !== 'GET') return;
            const supplied = request.headers.cookie?.match(/(?:^|;\s*)propr_fly_setup_session=([\w-]{43})(?:;|$)/)?.[1];
            if (!supplied || !timingSafeEqual(Buffer.from(supplied), Buffer.from(pending.secret))) return;
            const { user, secure } = pending;
            pending = undefined;
            return { user, clearCookie: cookie('', secure, 0) };
        },
        clear(): void { pending = undefined; },
    };
}

export type FlySetupSession = ReturnType<typeof createFlySetupSession>;
