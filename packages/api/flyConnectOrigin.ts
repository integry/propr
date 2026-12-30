import { createHmac } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Express } from 'express';
import { createDiscoveryRequestRateLimiter } from './requestRateLimits.js';

export const FLY_ORIGIN_PROOF_PATH = '/.well-known/propr-instance';

/** Match Routing's exact wire origin, not a normalized URL or an arbitrary *.fly.dev suffix. */
export function isFlyConnectOrigin(origin: string | undefined): origin is string {
    if (!origin || origin.length > 79) return false;
    const match = /^https:\/\/([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)\.fly\.dev$/.exec(origin);
    return match !== null && match[0] === origin && match[1].slice(2, 4) !== '--';
}

export interface FlyProofConfig {
    gate?: string;
    origin?: string;
    relayToken?: string;
}

/** Purely local proof of the configured origin. No session, network calls, logs or token cache. */
export function answerFlyOriginProof(req: IncomingMessage, res: ServerResponse, config: FlyProofConfig): void {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    const { gate, origin, relayToken } = config;
    if (gate !== 'enabled' || !isFlyConnectOrigin(origin)
        || relayToken?.length !== 47 || !/^prt_[A-Za-z0-9_-]{43}$/.test(relayToken)) {
        res.writeHead(404).end();
        return;
    }
    if (req.method !== 'GET') {
        res.writeHead(405, { Allow: 'GET' }).end();
        return;
    }
    // Require one literal canonical 32-byte nonce. Buffer's decoder alone accepts
    // multiple encodings, padding and discarded bits. No reflected origin input.
    const prefix = FLY_ORIGIN_PROOF_PATH + '?nonce=';
    const target = req.url ?? '';
    const nonce = target.slice(prefix.length);
    if (!target.startsWith(prefix) || nonce.length !== 43 || Buffer.from(nonce, 'base64url').toString('base64url') !== nonce) {
        res.writeHead(400).end();
        return;
    }
    const key = createHmac('sha256', relayToken).update('propr-instance-origin-key').digest();
    const proof = createHmac('sha256', key).update(`propr-instance-origin|${origin}|${nonce}`).digest('base64url');
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ proof }));
}

/** Mount ahead of the SPA fallback. Resolve the current credential per request. */
export function registerFlyOriginProof(app: Express, env: NodeJS.ProcessEnv = process.env): void {
    const limit = createDiscoveryRequestRateLimiter(env);
    app.all(FLY_ORIGIN_PROOF_PATH, (req, res, next) => {
        if (env.PROPR_FLY_CONNECT_ORIGIN_PROOF === 'enabled') return limit(req, res, next);
        next();
    }, (req, res) => {
        answerFlyOriginProof(req, res, {
            gate: env.PROPR_FLY_CONNECT_ORIGIN_PROOF,
            origin: env.API_PUBLIC_URL,
            relayToken: env.PROPR_GH_RELAY_TOKEN,
        });
    });
}
