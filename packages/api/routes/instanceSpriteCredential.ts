import type { Knex } from 'knex';
import type { Request, Response } from 'express';
import type { SpriteCredentialStore } from '@propr/core';
import { createInstanceSprites, spritesToken, instanceSpritesPrefix, type InstanceSpritesDeps } from '../services/instanceSprites.js';

class InputError extends Error { constructor(readonly status: number, message: string) { super(message); } }

type Probe = { organizationName?: string; running?: number; runningLimit?: number };
export interface SpriteTokenDeps extends Pick<InstanceSpritesDeps, 'env' | 'redis' | 'createProvider'> {
  credentials?: () => Promise<SpriteCredentialStore>;
  probeToken?: (token: string, prefix?: string) => Promise<Probe>;
}
async function probe(token: string, prefix?: string): Promise<Probe> {
  // The SDK embeds untrusted response bodies in its errors. Use the same read-only
  // endpoint directly to classify status without logging or echoing any provider text.
  const url = new URL('https://api.sprites.dev/v1/sprites');
  url.searchParams.set('max_results', '1');
  if (prefix) url.searchParams.set('prefix', prefix);
  const response = await fetch(url, { headers: { Authorization: 'Bearer ' + token, Accept: 'application/json' },
    redirect: 'error', signal: AbortSignal.timeout(15_000) });
  if (!response.ok) { await response.body?.cancel(); throw Object.assign(new Error('Sprites check failed'), { statusCode: response.status }); }
  const reply = await response.json() as { name?: string; running?: number; running_limit?: number };
  return { organizationName: reply.name, running: reply.running, runningLimit: reply.running_limit };
}
async function checkedToken(deps: SpriteTokenDeps, prefix: string | undefined, value: string) {
  let reply: Probe;
  try { reply = await (deps.probeToken ?? probe)(value, prefix); }
  catch (error) {
    const status = (error as { statusCode?: number }).statusCode;
    throw new InputError(status === 401 || status === 403 ? 400 : 503, status === 401 || status === 403
      ? 'Sprites refused this token. Check its permissions and prefix; the saved token has not changed.'
      : 'Could not verify the Sprites account. The saved token has not changed; retry when Sprites is reachable.');
  }
  if (!reply.organizationName || !/^[a-zA-Z0-9._-]{1,100}$/.test(reply.organizationName) || reply.organizationName.includes(value)) throw new InputError(409, 'Sprites did not identify the organization. No token was changed.');
  return { org: reply.organizationName, free: Number.isSafeInteger(reply.running) && Number.isSafeInteger(reply.runningLimit) ? Math.max(0, reply.runningLimit! - reply.running!) : undefined };
}
async function checkInventory(deps: SpriteTokenDeps, before: string | undefined, after: string | undefined, prefix?: string) {
  if (!before || before === after) return;
  if (!prefix) throw new InputError(409, 'Wait for the worker to initialize its Sprite name prefix before replacing the token.');
  const sprites = createInstanceSprites(deps);
  try {
    const previous = await sprites.list(before), next = after ? await sprites.list(after) : undefined;
    if (previous?.prefix !== prefix || (after && next?.prefix !== prefix)) throw new Error('Unstable prefix');
    const visible = new Set(next?.sprites.map(sprite => sprite.name));
    if (previous.sprites.some(sprite => !visible.has(sprite.name))) throw new InputError(409, after
      ? 'The replacement cannot see every existing Sprite in this pool. Use the same name scope as the original token.'
      : 'Drain jobs and remove the instance’s Sprites before clearing its only token.');
  } catch (error) {
    if (error instanceof InputError) throw error;
    throw new InputError(503, 'Could not verify access to existing Sprites. The active token has not changed.');
  }
}
function parseToken(body: unknown): string | null {
  const input = body as { token?: unknown } | null;
  const token = typeof input?.token === 'string' ? input.token.trim() : input?.token;
  if (!input || Object.keys(input).length !== 1 || (token !== null && (typeof token !== 'string' || !token || token.length > 16_384 || /\s/.test(token)))) throw new InputError(400, 'Paste a Sprites token or choose Clear.');
  return token;
}
export function spriteCredentialRoute(deps: SpriteTokenDeps) {
  return async (req: Request, res: Response): Promise<void> => {
    const user = req.user;
    if (!user?.id) { res.status(401).json({ error: 'Authentication required' }); return; }
    try {
      const token = parseToken(req.body);
      if (!deps.credentials) throw new Error('Credential storage unavailable');
      const store = await deps.credentials();
      const { resolveInstanceAuthorization } = await import('../authorization.js');
      const checkAuthority = async (database: Knex) => {
        const auth = await resolveInstanceAuthorization(user, database);
        if (auth.source === 'demo' || auth.role !== 'admin' || !auth.permissions.includes('instance.manage_runtime')) throw new InputError(403, 'An instance administrator must change the Sprites token.');
      };
      await store.checkAuthority(checkAuthority);
      const before = await store.current();
      const prefix = await instanceSpritesPrefix(deps);
      const effective = token ?? spritesToken(deps.env ?? process.env);
      const next = effective ? await checkedToken(deps, prefix, effective) : undefined;
      const previousOrg = before.organization ?? (before.token && (await checkedToken(deps, prefix, before.token)).org);
      if (next && previousOrg && next.org !== previousOrg) throw new InputError(409, 'Use a token for the same Sprites organization. Moving the pool to another account requires a separate drain.');
      await checkInventory(deps, before.token, effective, prefix);
      await store.save(before, { token, organization: next?.org ?? previousOrg ?? '', actor: String(user.id) }, checkAuthority);
      res.json({ source: token ? 'settings' : effective ? 'environment' : 'none', ...(next && { organization: next.org, free: next.free }) });
    } catch (error) {
      sendCredentialError(res, error);
    }
  };
}

function sendCredentialError(res: Response, error: unknown) {
  if (error instanceof InputError) { res.status(error.status).json({ error: error.message }); return; }
  // Never send raw storage or provider errors (they may contain input).
  const status = (error as { status?: number })?.status;
  if (status === 403) { res.status(403).json({ error: 'An instance administrator must change the Sprites token.' }); return; }
  if (status === 409) { res.status(409).json({ error: 'The Sprites credential state changed. Refresh and retry.' }); return; }
  res.status(503).json({ error: 'Could not update the Sprites token. Check the instance credential store and retry.' });
}
