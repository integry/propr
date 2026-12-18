import type { Response } from 'express';
import type { DotOAuthProvider } from './dotOAuth.js';
import type { PendingAuthorization } from './oauth.js';

interface ConsentDestination {
  pending: PendingAuthorization;
  callbackOrigin: string;
  worker?: DotOAuthProvider;
}

/** The resource and exact return URI are server-sealed from /authorize, never from a posted field. */
export function consentDestination(pending: PendingAuthorization, ordinaryResource: string, worker?: DotOAuthProvider): ConsentDestination | undefined {
  const forWorker = pending.params.resource !== ordinaryResource;
  if (forWorker && (!worker || pending.params.resource !== worker.config.resource)) return;
  if (!pending.client.redirect_uris.includes(pending.params.redirectUri)) return;
  const origin = registeredCallbackOrigin(pending.params.redirectUri);
  return origin ? { pending, callbackOrigin: origin, ...(forWorker && { worker }) } : undefined;
}

function registeredCallbackOrigin(value: string): string | undefined {
  try {
    const url = new URL(value);
    if (url.username || url.password || url.hash) return;
    if (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname))) return;
    // A CSP host-source must not be able to introduce delimiters or wildcards.
    if (/^https?:\/\/(?:[a-z0-9.-]+|\[[0-9a-f:]+\])(?::[0-9]+)?$/i.test(url.origin)) return url.origin;
  } catch { /* An invalid registered callback must not reach a header or redirect. */ }
}

/** Chromium applies the consent document's form policy through the redirect. */
export function setConsentPageCsp(res: Response, callbackOrigin: string, nonce?: string, repositories = false): void {
  const scripts = nonce ? `script-src 'nonce-${nonce}'; ` : '';
  const styles = nonce ? `'nonce-${nonce}'` : "'unsafe-inline'";
  const images = repositories ? 'img-src https://raw.githubusercontent.com; ' : '';
  res.set('Content-Security-Policy',
    `default-src 'none'; ${scripts}style-src ${styles}; ${images}form-action 'self' ${callbackOrigin}; frame-ancestors 'none'; base-uri 'none'`);
}

/** Keep the same narrow policy on the handoff response, not just the document. */
export function redirectConsentResponse(res: Response, location: string, callbackOrigin: string): void {
  res.set('Content-Security-Policy',
    `default-src 'none'; form-action 'self' ${callbackOrigin}; frame-ancestors 'none'; base-uri 'none'`);
  res.redirect(location);
}
