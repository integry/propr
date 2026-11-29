/**
 * Remembers, briefly and per browser, why a session was cleared for a new
 * GitHub sign-in (#3867).
 *
 * Clearing the session leaves only the one request that found the expiry with
 * a reason. Other tabs, the socket and parallel API calls then see a plain
 * 401 and route to a bare `/login`. This cookie lets whichever unauthenticated
 * request comes next report the same reason. Its value comes only from a fixed
 * allowlist and carries no user data. It is cleared on the next successful
 * sign-in, on logout, or once the login page has shown the message.
 */
import type { Request, Response } from 'express';
import { getSessionCookieDomain, shouldUseSecureSessionCookie } from './authSession.js';
import { DEVICE_SIGN_IN_EXPIRED, DEVICE_SIGN_IN_EXPIRED_MESSAGE } from './deviceGrantRenewal.js';

export const REAUTH_REASON_COOKIE = 'propr_reauth_reason';
export const REAUTH_REASON_COOKIE_MAX_AGE_MS = 10 * 60 * 1000;

const REAUTH_REASON_MESSAGES: Readonly<Record<string, string>> = {
    [DEVICE_SIGN_IN_EXPIRED]: DEVICE_SIGN_IN_EXPIRED_MESSAGE,
};

export type RememberedReauthReason = typeof DEVICE_SIGN_IN_EXPIRED;

function allowedReason(value: unknown): RememberedReauthReason | undefined {
    return typeof value === 'string' && Object.prototype.hasOwnProperty.call(REAUTH_REASON_MESSAGES, value)
        ? value as RememberedReauthReason
        : undefined;
}

function cookieOptions() {
    const domain = getSessionCookieDomain();
    return {
        ...(domain ? { domain } : {}),
        path: '/',
        secure: shouldUseSecureSessionCookie(domain),
        httpOnly: true,
        sameSite: 'lax' as const,
    };
}

/** The remembered reason from a raw `Cookie` header; anything off the allowlist is ignored. */
export function reauthReasonFromCookieHeader(header: string | string[] | undefined): RememberedReauthReason | undefined {
    const raw = Array.isArray(header) ? header.join('; ') : header;
    if (!raw) return undefined;
    for (const part of raw.split(';')) {
        const separator = part.indexOf('=');
        if (separator < 0 || part.slice(0, separator).trim() !== REAUTH_REASON_COOKIE) continue;
        const reason = allowedReason(part.slice(separator + 1).trim());
        if (reason) return reason;
    }
    return undefined;
}

export function rememberedReauthReason(req: Pick<Request, 'headers'>): RememberedReauthReason | undefined {
    return reauthReasonFromCookieHeader(req.headers?.cookie);
}

/** Remember `reason` for this browser when it is on the allowlist. */
export function rememberReauthReason(res: Response, reason: unknown): void {
    const allowed = allowedReason(reason);
    if (!allowed) return;
    res.cookie(REAUTH_REASON_COOKIE, allowed, { ...cookieOptions(), maxAge: REAUTH_REASON_COOKIE_MAX_AGE_MS });
}

/** Forget the remembered reason. Only sends a header when the browser has one. */
export function clearReauthReason(req: Pick<Request, 'headers'>, res: Response): void {
    if (!rememberedReauthReason(req)) return;
    res.clearCookie(REAUTH_REASON_COOKIE, cookieOptions());
}

/**
 * `POST /api/auth/reauth-reason/clear`: the login page is showing the reason,
 * so forget it. Answers with the reason it cleared (or `null`) so a login page
 * reached without `?error=` can still show the message.
 */
export function clearReauthReasonHandler(req: Request, res: Response): void {
    const reason = rememberedReauthReason(req) ?? null;
    clearReauthReason(req, res);
    res.json({ reason });
}

/** The 401 body for a request without a session, with the remembered reason when there is one. */
export function unauthenticatedResponseBody(req: Pick<Request, 'headers'>): Record<string, string> {
    const reason = rememberedReauthReason(req);
    if (!reason) return { error: 'Unauthorized' };
    return {
        error: 'GitHub authentication expired',
        code: 'GITHUB_REAUTH_REQUIRED',
        reason,
        message: REAUTH_REASON_MESSAGES[reason],
    };
}
