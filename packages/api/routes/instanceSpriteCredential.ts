import type { Knex } from 'knex';
import type { Request, Response } from 'express';
import type { SpriteCredentialStore } from '@propr/core';
import { spritePoolKey } from '@propr/shared';
import { createInstanceSprites, spritesToken, instanceSpritesPrefix, type InstanceSpritesDeps } from '../services/instanceSprites.js';

class InputError extends Error { constructor(readonly status: number, message: string) { super(message); } }

type Probe = { organizationName?: string; running?: number; runningLimit?: number };
export interface SpriteTokenDeps extends Pick<InstanceSpritesDeps, 'env' | 'redis' | 'createProvider'> {
  credentials?: () => Promise<SpriteCredentialStore>;
  readTrackedSprites?: (key: string, prefix: string) => Promise<string[] | null>;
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
function credentialRefused(error: unknown) {
  const err = error as { statusCode?: number; status?: number } | null;
  // The pinned SDK's list error may contain a raw response body. Read only the
  // numeric status from its fixed prefix; do not log or forward the message.
  const status = err?.statusCode ?? err?.status ??
    (error instanceof Error ? Number(/^Failed to list sprites \(status (\d{3})\):/.exec(error.message)?.[1]) : undefined);
  return status === 401 || status === 403;
}
async function checkedToken(deps: SpriteTokenDeps, prefix: string | undefined, value: string, previous = false) {
  let reply: Probe;
  try { reply = await (deps.probeToken ?? probe)(value, prefix); }
  catch (error) {
    if (credentialRefused(error)) throw previous
      ? new InputError(409, 'Sprites refused the previous environment token and its organization is unknown. Restore a working token for that pool before changing it.')
      : new InputError(400, 'Sprites refused the new or fallback token. Check its permissions and prefix; the saved token has not changed.');
    throw new InputError(503, 'Could not verify the Sprites account. The saved token has not changed; retry when Sprites is reachable.');
  }
  if (!reply.organizationName || !/^[a-zA-Z0-9._-]{1,100}$/.test(reply.organizationName) || reply.organizationName.includes(value)) throw new InputError(409, 'Sprites did not identify the organization. No token was changed.');
  return { org: reply.organizationName, free: Number.isSafeInteger(reply.running) && Number.isSafeInteger(reply.runningLimit) ? Math.max(0, reply.runningLimit! - reply.running!) : undefined };
}
type Credential = Awaited<ReturnType<SpriteCredentialStore['current']>>;
type Inventory = Awaited<ReturnType<ReturnType<typeof createInstanceSprites>['list']>>;
type List = ReturnType<typeof createInstanceSprites>['list'];

async function previousInventory(list: List, token?: string): Promise<{ inventory?: Inventory; refused?: true }> {
  if (!token) return {};
  try { return { inventory: await list(token) }; }
  catch (error) {
    if (credentialRefused(error)) return { refused: true };
    throw new InputError(503, 'Could not verify access with the previous Sprites token. Retry when Sprites is reachable.');
  }
}
async function candidateInventory(list: List, token?: string): Promise<Inventory> {
  if (!token) return undefined;
  try { return await list(token); }
  catch (error) {
    if (credentialRefused(error)) throw new InputError(400, 'Sprites refused to list the pool with the new or fallback token. Check its name scope.');
    throw new InputError(503, 'Could not verify pool access with the new or fallback Sprites token. Try again.');
  }
}
async function checkTracked(deps: SpriteTokenDeps, before: Credential, prefix: string, options: { recovering: boolean; after?: string; visible: Set<string> }) {
  const { recovering, after, visible } = options;
  // When the old token cannot list, Redis can still name accounted Sprites.
  // Read only: don't free a lease or treat a replacement's 404 as old-run cleanup.
  let tracked: string[] | null;
  try {
    if (!deps.readTrackedSprites) throw new Error('Pool inventory unavailable');
    tracked = await deps.readTrackedSprites(spritePoolKey((deps.env ?? process.env).PROPR_INSTANCE_ID), prefix);
  } catch { throw new InputError(503, 'Could not verify the tracked Sprite inventory. Wait for the worker to recover its pool, or restore its verified token.'); }
  // An ordinary clear can prove the provider's pool empty even when it was
  // never opened locally. Only that clear can vouch for a completely
  // uninitialized ledger, and only for the same prefix and organization.
  if (recovering && tracked === null && before.clearedPrefix !== prefix) {
    throw new InputError(503, 'The previous Sprite pool inventory is unavailable. Restore its verified token before changing it.');
  }
  if (tracked?.some(name => !name.startsWith(prefix) || !visible.has(name))) throw new InputError(409, after
    ? 'The new token cannot see every tracked Sprite. Use the same name scope as the previous token.'
    : 'Drain jobs and remove the instance’s Sprites before clearing its only token.');
}
function verifyPrefixVisibility(prefix: string, old: Inventory, next: Inventory, after: string | undefined) {
  if ((old && old.prefix !== prefix) || (after && next?.prefix !== prefix)) throw new InputError(503, 'The Sprite name prefix changed during verification. Try again.');
  const visible = new Set(next?.sprites.map(sprite => sprite.name));
  if (old?.sprites.some(sprite => !visible.has(sprite.name))) {
    throw new InputError(409, after
      ? 'The replacement cannot see every existing Sprite in this pool. Use the same name scope as the original token.'
      : 'Drain jobs and remove the instance’s Sprites before clearing its only token.');
  }
  return visible;
}
async function checkInventory(deps: SpriteTokenDeps, before: Credential, after: string | undefined, prefix?: string) {
  if (!before.fallbackChanged && (!before.token || before.token === after)) return;
  if (!prefix) throw new InputError(409, 'Wait for the worker to initialize its Sprite name prefix before replacing the token.');
  const { list } = createInstanceSprites(deps);
  const previous = await previousInventory(list, before.token);
  const recovering = Boolean(before.fallbackChanged ?? previous.refused);
  if (recovering && (!after || !before.organization)) throw new InputError(409, 'Could not verify inventory with the previous Sprites token. Provide a working token for the same organization before clearing.');
  const next = await candidateInventory(list, after);
  const old = previous.inventory;
  const visible = verifyPrefixVisibility(prefix, old, next, after);
  if (recovering || !after) await checkTracked(deps, before, prefix, { recovering, after, visible });
  return !after && old ? prefix : undefined;
}
async function priorOrganization(deps: SpriteTokenDeps, before: Credential, prefix: string | undefined, candidate: { token?: string; org?: string }) {
  const { token: effective, org: next } = candidate;
  if (before.organization) return before.organization;
  if (!before.token || before.token === effective) return next;
  return (await checkedToken(deps, prefix, before.token, true)).org;
}
function credentialSource(token: string | null, effective?: string) {
  return token ? 'settings' : effective ? 'environment' : 'none';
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
      const previousOrg = await priorOrganization(deps, before, prefix, { token: effective, org: next?.org });
      if (next && previousOrg && next.org !== previousOrg) throw new InputError(409, 'Use a token for the same Sprites organization. Moving the pool to another account requires a separate drain.');
      if (token === null && before.source !== 'settings' && !before.fallbackChanged) throw new InputError(409, 'No saved Sprites token to clear or changed fallback to verify.');
      const clearedPrefix = await checkInventory(deps, before, effective, prefix);
      await store.save(before, { token, verifiedFallback: effective, organization: next?.org ?? previousOrg ?? '', actor: String(user.id), clearedPrefix }, checkAuthority);
      res.json({ source: credentialSource(token, effective), ...(next && { organization: next.org, free: next.free }) });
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
