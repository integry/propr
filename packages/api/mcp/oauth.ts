import { randomUUID, createHash } from 'node:crypto';
import type { OAuthServerProvider, AuthorizationParams } from '@modelcontextprotocol/sdk/server/auth/provider.js';
import type { OAuthClientInformationFull, OAuthTokens } from '@modelcontextprotocol/sdk/shared/auth.js';
import { InvalidGrantError, InvalidTokenError, InvalidRequestError, InvalidScopeError } from '@modelcontextprotocol/sdk/server/auth/errors.js';
import type { Response, RequestHandler } from 'express';
import type { Knex } from 'knex';
import type { GitHubUser } from '../authTypes.js';
import { DOT_OAUTH_REGISTRATION_KIND } from '@propr/shared';
import { DOT_WORKER_SCOPE, MCP_SCOPES, McpError, type McpConfig, type McpScope, type DotWorkerScope } from './config.js';
import { McpStore, digest, secret } from './store.js';
import { createClientsStore } from './clients.js';

type OAuthScope = McpScope | DotWorkerScope;

export interface WorkerOAuthProfile<S extends OAuthScope> {
  scope: S;
  enabled: () => boolean;
  current: (database: Knex) => Promise<boolean>;
  canAuthorize: (ownerId: string, database: Knex) => Promise<boolean>;
}

export interface McpGrant<S extends OAuthScope = McpScope> {
  id: string; ownerId: string; clientId: string; clientName: string;
  instanceId: string; resource: string; scopes: S[]; repositories: string[];
  createdAt: number; expiresAt: number; revoked: boolean; membershipSource: string;
}
interface Code { grantId: string; clientId: string; challenge: string; redirect: string; resource: string }
interface Token { grantId: string; clientId: string; expiresAt: number; used?: boolean; workerGeneration?: string }
const ACCESS_TOKEN_TTL_SECONDS = 15 * 60;
export interface PendingAuthorization {
  client: OAuthClientInformationFull;
  params: Omit<AuthorizationParams, 'resource'> & { resource: string };
}

export class McpOAuthProvider<S extends OAuthScope = McpScope> implements OAuthServerProvider {
  // Validate PKCE inside the same transaction that consumes the code. The SDK
  // passes the verifier through when this flag is set; validation is never skipped.
  readonly skipLocalPkceValidation = true;
  readonly clientsStore;
  // The ceiling is read through a callback so an admin change applies to live
  // grants and refreshes without restarting the process.
  constructor(readonly store: McpStore, readonly config: McpConfig,
    private readonly scopeCeiling: () => McpScope[] | undefined = () => config.scopeCeiling,
    private readonly worker?: WorkerOAuthProfile<S>) { this.clientsStore = createClientsStore(store); }

  private requiredScope(): string { return this.worker?.scope ?? 'read'; }
  private scopesValid(requested: unknown): requested is S[] {
    const known: readonly string[] = this.worker ? [this.worker.scope] : MCP_SCOPES;
    return Array.isArray(requested) && requested.length <= known.length && requested.includes(this.requiredScope())
      && requested.every(scope => typeof scope === 'string' && known.includes(scope));
  }

  /** Scopes this instance permits. 'read' is always grantable; no ceiling means every scope. */
  allowedScopes(): Set<string> {
    if (this.worker) return new Set(this.worker.enabled() ? [this.worker.scope] : []);
    const ceiling = this.scopeCeiling();
    return new Set<string>(ceiling ? [...ceiling, 'read'] : MCP_SCOPES);
  }

  async authorize(client: OAuthClientInformationFull, params: AuthorizationParams, res: Response): Promise<void> {
    if (!client.redirect_uris.includes(params.redirectUri)) throw new InvalidRequestError('Exact registered redirect_uri required');
    if (params.resource?.href !== this.config.resource) throw new InvalidRequestError('resource must match this MCP endpoint');
    if (!/^[A-Za-z0-9_-]{43}$/.test(params.codeChallenge)) throw new InvalidRequestError('A valid S256 PKCE challenge is required');
    const scopes = params.scopes?.length ? params.scopes : [this.requiredScope()];
    if (!this.scopesValid(scopes)) throw new InvalidScopeError('Unknown scope for this resource');
    if (this.worker && (!this.worker.enabled() || !await this.worker.current(this.store.db))) throw new InvalidScopeError('Instance policy disables Dot worker authorization');
    // Requests above the ceiling are narrowed rather than rejected, so a client
    // asking for more than this instance permits still gets a usable grant.
    const allowed = this.allowedScopes();
    const permitted = scopes.filter(scope => allowed.has(scope));
    const id = secret();
    await this.store.put('pending', digest(id), { client, params: { ...params, scopes: permitted, resource: this.config.resource } }, { expiresAt: Date.now() + 600_000 });
    res.redirect(`${this.config.origin}/mcp/consent?request=${encodeURIComponent(id)}`);
  }

  async approve(pendingId: string, user: GitHubUser, repositories: string[], { membershipSource, selectedScopes }: { membershipSource: string; selectedScopes?: unknown }): Promise<string> {
    return this.store.db.transaction(async tx => {
      const pending = await this.store.take<PendingAuthorization>('pending', digest(pendingId), tx);
      if (!pending || pending.params.resource !== this.config.resource || !user.accessToken || !/^\d+$/.test(user.id)) {
        throw new InvalidGrantError('Authorization expired or GitHub credential unavailable');
      }
      const scopes = selectedScopes === undefined ? pending.params.scopes : selectedScopes;
      const allowed = this.allowedScopes();
      if (!this.scopesValid(scopes) || scopes.some(scope => !pending.params.scopes?.includes(scope) || !allowed.has(scope))) {
        throw new InvalidScopeError('Select only the permissions requested for this resource and permitted by this instance');
      }
      const grant: McpGrant<S> = {
        id: randomUUID(), ownerId: user.id, clientId: pending.client.client_id,
        clientName: pending.client.client_name || pending.client.client_id,
        instanceId: this.config.instanceId, resource: this.config.resource,
        scopes: [...new Set(scopes)], repositories: this.worker ? [] : repositories,
        createdAt: Date.now(), expiresAt: Date.now() + 30 * 86400_000, revoked: false, membershipSource,
      };
      const code = secret();
      if (this.worker) {
        if (!await this.worker.current(tx) || !await this.worker.canAuthorize(grant.ownerId, tx)) {
          throw new InvalidGrantError('Only a saved instance administrator may authorize a Dot worker under the current MCP policy');
        }
      } else {
        await this.store.put('credential', user.id, user, { database: tx });
      }
      await this.store.put('grant', grant.id, grant, { database: tx });
      await this.store.put('code', digest(code), {
        grantId: grant.id, clientId: grant.clientId, challenge: pending.params.codeChallenge,
        redirect: pending.params.redirectUri, resource: grant.resource,
      }, { expiresAt: Date.now() + 60_000, database: tx });
      const redirect = new URL(pending.params.redirectUri);
      redirect.searchParams.set('code', code);
      redirect.searchParams.set('iss', `${this.config.origin}/`);
      if (pending.params.state) redirect.searchParams.set('state', pending.params.state);
      return redirect.href;
    });
  }

  /**
   * A grant for a first-party delegate that never goes through browser consent
   * (agent runs). It is persisted exactly like a consented grant, so the same
   * authentication, Connected apps listing and revocation apply. Only a single
   * access token living as long as the grant is issued: there is no refresh token.
   * Scopes above the instance ceiling are narrowed, as for consent.
   */
  async issueDelegatedGrant({ credential, clientId, clientName, scopes, repositories, membershipSource, ttlMs, database = this.store.db }: {
    credential: GitHubUser; clientId: string; clientName: string; scopes: McpScope[]; repositories: string[];
    membershipSource: string; ttlMs: number; database?: Knex;
  }): Promise<{ grant: McpGrant; accessToken: string }> {
    if (this.worker) throw new InvalidGrantError('Dot workers require explicit browser approval');
    if (!credential.accessToken || !/^\d+$/.test(credential.id)) throw new InvalidGrantError('GitHub credential unavailable');
    const allowed = this.allowedScopes();
    const permitted = [...new Set<McpScope>(['read', ...scopes])].filter(scope => allowed.has(scope));
    return database.transaction(async tx => {
      const now = Date.now();
      const grant: McpGrant = {
        id: randomUUID(), ownerId: credential.id, clientId, clientName,
        instanceId: this.config.instanceId, resource: this.config.resource,
        scopes: permitted, repositories, createdAt: now, expiresAt: now + ttlMs, revoked: false, membershipSource,
      };
      await this.store.put('grant', grant.id, grant, { database: tx });
      // Never replace a credential a browser consent or refresh already stored.
      if (!await this.store.get('credential', credential.id, tx)) await this.store.put('credential', credential.id, credential, { database: tx });
      return { grant, accessToken: await this.putAccessToken(grant, tx, permitted, { expiresAt: grant.expiresAt }) };
    });
  }

  async challengeForAuthorizationCode(client: OAuthClientInformationFull, code: string): Promise<string> {
    const record = await this.store.get<Code>('code', digest(code));
    if (!record || record.clientId !== client.client_id) throw new InvalidGrantError('Invalid authorization code');
    return record.challenge;
  }

  // The OAuth SDK requires this positional provider signature.
  // eslint-disable-next-line max-params
  async exchangeAuthorizationCode(client: OAuthClientInformationFull, code: string, verifier?: string, redirect?: string, resource?: URL): Promise<OAuthTokens> {
    return this.store.db.transaction(async tx => {
      const record = await this.store.get<Code>('code', digest(code), tx);
      if (!record || record.clientId !== client.client_id || record.redirect !== redirect || resource?.href !== record.resource
        || !verifier || !/^[A-Za-z0-9._~-]{43,128}$/.test(verifier)
        || createHash('sha256').update(verifier).digest('base64url') !== record.challenge) throw new InvalidGrantError('Invalid code, PKCE, redirect or resource');
      if (!await this.store.take('code', digest(code), tx)) throw new InvalidGrantError('Code already consumed');
      const grant = await this.grant(record.grantId, tx);
      return this.issue(grant, tx);
    });
  }

  async grant(id: string, tx: Knex = this.store.db): Promise<McpGrant<S>> {
    const grant = await this.store.get<McpGrant<S>>('grant', id, tx);
    if (!grant || grant.revoked || grant.expiresAt <= Date.now() || grant.instanceId !== this.config.instanceId || grant.resource !== this.config.resource) throw new InvalidTokenError('Grant expired or revoked');
    if (this.worker && (!this.worker.enabled() || !this.scopesValid(grant.scopes) ||
      !await this.worker.current(tx) || !await this.worker.canAuthorize(grant.ownerId, tx))) {
      throw new InvalidTokenError('Dot worker authorization is no longer available');
    }
    return grant;
  }

  private async putAccessToken(grant: McpGrant<OAuthScope>, tx: Knex, scopes: OAuthScope[], {
    expiresAt, workerGeneration,
  }: { expiresAt: number; workerGeneration?: string }): Promise<string> {
    const access = `propr_mcp_${secret()}`;
    await this.store.put('access', digest(access), { grantId: grant.id, clientId: grant.clientId, scopes, expiresAt, workerGeneration }, { expiresAt, database: tx });
    return access;
  }

  private async issue(grant: McpGrant<S>, tx: Knex.Transaction, scopes = grant.scopes): Promise<OAuthTokens> {
    let registration: { kind: string; generation: string } | undefined;
    if (this.worker) {
      if (!this.scopesValid(scopes)) throw new InvalidScopeError('Dot worker token requires worker scope');
      const { reserveDotOAuthRegistration } = await import('@propr/core');
      registration = await reserveDotOAuthRegistration(tx, this.config, grant.id);
      if (!registration) throw new InvalidGrantError('Dot worker registration is unavailable; review instance policy or revoke an existing connection');
    }
    const refresh = secret();
    const access = await this.putAccessToken(grant, tx, scopes, {
      expiresAt: Date.now() + ACCESS_TOKEN_TTL_SECONDS * 1000, workerGeneration: registration?.generation,
    });
    // Retain spent refresh tokens until the grant expires, to detect reuse.
    const refreshId = digest(refresh);
    await this.store.put('refresh', refreshId, { grantId: grant.id, clientId: grant.clientId, scopes, expiresAt: grant.expiresAt, used: false }, { expiresAt: grant.expiresAt, database: tx });
    if (registration) {
      // Consent alone is not a renewable connection. Create/rotate this
      // linkage only in the same commit that issues the worker credentials.
      await this.store.put(registration.kind, grant.id, { ownerId: grant.ownerId, refreshId, generation: registration.generation },
        { database: tx, expiresAt: grant.expiresAt });
    }
    return { access_token: access, token_type: 'Bearer', expires_in: ACCESS_TOKEN_TTL_SECONDS, refresh_token: refresh, scope: scopes.join(' ') };
  }

  async exchangeRefreshToken(client: OAuthClientInformationFull, refresh: string, scopes?: string[], resource?: URL): Promise<OAuthTokens> {
    const result = await this.store.db.transaction(async tx => {
      const token = await this.store.get<Token & { scopes: S[] }>('refresh', digest(refresh), tx);
      if (!token || token.clientId !== client.client_id || resource?.href !== this.config.resource) throw new InvalidGrantError('Invalid refresh token or resource');
      const grant = await this.grant(token.grantId, tx);
      if (token.used) {
        await this.storeRevocation(grant, tx);
        return null; // Commit revocation before reporting the error.
      }
      if (scopes !== undefined && (!this.scopesValid(scopes) || scopes.some(scope => !token.scopes.includes(scope)))) throw new InvalidScopeError('Scope escalation is forbidden');
      const allowed = this.allowedScopes();
      // While holding the write lock, the still-live previous marker can
      // carry an active worker's admission generation to the successor.
      const successor = await this.issue(grant, tx, (scopes?.length ? scopes as S[] : token.scopes).filter(scope => allowed.has(scope)));
      await this.store.put('refresh', digest(refresh), { ...token, used: true }, { expiresAt: token.expiresAt, database: tx });
      return successor;
    });
    if (!result) throw new InvalidGrantError('Refresh reuse detected; grant revoked');
    return result;
  }

  async verifyAccessToken(token: string, database: Knex = this.store.db) {
    if (!this.worker) return this.readAccessToken(token, database);
    // Use the same durable snapshot for grant, current policy, and renewable
    // registration. Scoped tool operations already supply their write fence.
    return database.isTransaction
      ? this.readAccessToken(token, database as Knex.Transaction)
      : database.transaction(tx => this.readAccessToken(token, tx));
  }

  private async readAccessToken(token: string, database: Knex) {
    const record = await this.store.get<Token & { scopes: S[] }>('access', digest(token), database);
    if (!record || record.expiresAt <= Date.now()) throw new InvalidTokenError('Invalid access token');
    const grant = await this.grant(record.grantId, database);
    const allowed = this.allowedScopes();
    const scopes = record.scopes.filter(scope => grant.scopes.includes(scope) && allowed.has(scope));
    if (this.worker) {
      const { matchesDotOAuthRegistration } = await import('@propr/core');
      if (!this.scopesValid(scopes) || !record.workerGeneration ||
          !await matchesDotOAuthRegistration(database as Knex.Transaction, this.config, grant.id, record.workerGeneration)) {
        throw new InvalidTokenError('Dot worker registration is no longer available');
      }
    }
    return { token, clientId: grant.clientId, scopes, expiresAt: Math.floor(record.expiresAt / 1000), resource: new URL(grant.resource),
      extra: { grantId: grant.id, ...(this.worker && { workerGeneration: record.workerGeneration }) } };
  }

  async revokeToken(client: OAuthClientInformationFull, request: { token: string }): Promise<void> {
    const record = await this.store.get<Token>('refresh', digest(request.token)) || await this.store.get<Token>('access', digest(request.token));
    if (record?.clientId === client.client_id) await this.revokeGrant(record.grantId);
  }

  /**
   * The grant row as read inside `tx`. Revocation and the admission of a
   * mutation receipt (`admitGrant`) both read it in a transaction that holds
   * SQLite's write lock from its start (`BEGIN IMMEDIATE`), so each sees the
   * other complete. Undefined when no row exists, null when the row cannot be
   * decoded.
   */
  private async readGrantRow(id: string, tx: Knex): Promise<McpGrant<OAuthScope> | null | undefined> {
    const row = await tx('mcp_records').where({ kind: 'grant', id }).first('value');
    if (!row) return undefined;
    try { return this.store.unseal<McpGrant<OAuthScope>>(row.value); } catch { return null; }
  }

  /**
   * Admits one mutating operation under the grant, inside the transaction that
   * writes its receipt: the grant is re-read under the write lock that
   * transaction holds, so a revocation either waits for the receipt to commit
   * (and the count taken after it sees the receipt) or committed first, in which case
   * the operation is refused here, before it runs. A grant without a stored
   * row (a Connect delegation) is bounded by its token alone.
   */
  async admitGrant(id: string, tx: Knex): Promise<void> {
    const grant = await this.readGrantRow(id, tx);
    if (grant === undefined) return;
    if (!grant || grant.revoked || grant.expiresAt <= Date.now()) {
      throw new McpError('GRANT_REVOKED', 'This grant was revoked before the action was admitted; nothing was changed.', 403);
    }
  }

  private async storeRevocation(grant: McpGrant<OAuthScope>, tx: Knex): Promise<void> {
    await this.store.put('grant', grant.id, { ...grant, revoked: true }, { database: tx });
    if (grant.scopes.includes(DOT_WORKER_SCOPE)) {
      await tx('mcp_records').where('id', grant.id).andWhere(markers => markers
        .where('kind', DOT_OAUTH_REGISTRATION_KIND).orWhereRaw('?? GLOB ?', ['kind', `${DOT_OAUTH_REGISTRATION_KIND}:*`])).delete();
    }
  }

  async revokeGrant(id: string, ownerId?: string, database: Knex = this.store.db): Promise<void> {
    await database.transaction(async tx => {
      // Under the write lock: an admission in flight commits its receipt first or sees the revocation.
      const grant = await this.readGrantRow(id, tx);
      if (grant && (!ownerId || grant.ownerId === ownerId)) await this.storeRevocation(grant, tx);
    });
  }
}


/** The SDK ignores extra client-assertion and code-scope fields. Reject them
 * before code consumption so public PKCE negotiation cannot hide an escalation. */
export const validatePublicTokenRequest: RequestHandler = (req, res, next) => {
  const body = req.body ?? {};
  if (Object.values(body).some(value => typeof value !== 'string')) {
    res.status(400).json({ error: 'invalid_request' }); return;
  }
  if (Object.hasOwn(body, 'client_assertion') || Object.hasOwn(body, 'client_assertion_type') || body.client_secret) {
    res.status(400).json({ error: 'invalid_client', error_description: 'Public clients use client_id and S256 PKCE without client assertions or secrets.' }); return;
  }
  if (body.grant_type === 'authorization_code' && Object.hasOwn(body, 'scope')) {
    res.status(400).json({ error: 'invalid_scope', error_description: 'Authorization-code scopes are fixed by consent.' }); return;
  }
  next();
};
