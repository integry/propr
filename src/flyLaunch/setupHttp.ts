/** Small HTTP helpers of the Fly launch setup wizard (#3827). */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { GithubSetupError } from './githubSetup.js';
import { setupAsset, type InstanceInfo } from './setupLayout.js';

import { startingPage } from './setupPages.js';

const MAX_BODY_BYTES = 16 * 1024;

// Same-origin forms keep their Origin header, and external links send no referrer.
export const REFERRER_POLICY = 'same-origin';

export function sendSetupPage(response: ServerResponse, status: number, html: string, options: { nonce?: string; connectToSelf?: boolean; hostedConnect?: boolean } = {}): void {
    const { nonce, connectToSelf } = options;
    response.writeHead(status, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'Referrer-Policy': response.getHeader('Referrer-Policy') ?? REFERRER_POLICY,
        'X-Content-Type-Options': 'nosniff',
        'X-Frame-Options': 'DENY',
        'Content-Security-Policy': `default-src 'none'; style-src 'unsafe-inline'; img-src 'self'; script-src 'self'${nonce ? ` 'nonce-${nonce}'` : ''};${connectToSelf ? " connect-src 'self';" : ''} form-action 'self' https://github.com${options.hostedConnect ? ' https://connect.propr.dev' : ''}; frame-ancestors 'none'; base-uri 'none'`,
    });
    response.end(html);
}

export function readCookie(request: IncomingMessage, name: string): string | undefined {
    for (const part of (request.headers.cookie ?? '').split(';')) {
        const [key, ...rest] = part.trim().split('=');
        if (key === name) return rest.join('=');
    }
    return undefined;
}

export async function readForm(request: IncomingMessage, additionalBodyBytes = 0): Promise<URLSearchParams> {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of request) {
        size += (chunk as Buffer).length;
        if (size > MAX_BODY_BYTES + additionalBodyBytes) throw new GithubSetupError('The form is too large.');
        chunks.push(chunk as Buffer);
    }
    return new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
}

/** Serves the wizard's logo, favicon and script (GET/HEAD); false for any other request. */
export function sendSetupAsset(request: IncomingMessage, response: ServerResponse, url: URL): boolean {
    const asset = request.method === 'GET' || request.method === 'HEAD' ? setupAsset(url.pathname) : undefined;
    if (!asset) return false;
    response.writeHead(200, { 'Content-Type': asset.type, 'Cache-Control': 'public, max-age=3600', 'X-Content-Type-Options': 'nosniff' });
    response.end(request.method === 'HEAD' ? undefined : asset.body);
    return true;
}

/** /health and everything outside /setup while the wizard runs. */
export function sendOutsideSetup(request: IncomingMessage, response: ServerResponse, url: URL, options: {
    done: boolean; instance: InstanceInfo; redirect: (response: ServerResponse, location: string) => void;
}): boolean {
    const { done, instance, redirect } = options;
    if (sendSetupAsset(request, response, url)) return true;
    if (url.pathname === '/health') {
        response.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        response.end(JSON.stringify({ status: 'ok', setup: done ? 'complete' : 'pending' }));
        return true;
    }
    if (done) {
        sendSetupPage(response, 503, startingPage(instance));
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
