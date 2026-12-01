import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import type { Knex } from 'knex';
import { EXTENSION_LIMITS, type ExtensionLibraryServer, type ExtensionOAuthCheckResult, type ExtensionOAuthConnectionStatus } from '@propr/shared';
import logger from '../utils/logger.js';
import { ExtensionError, unsealLibrarySecrets, type ExtensionLibraryStore } from './extensionProfileStore.js';
import { credentialServers } from './extensionCredentials.js';
import { sealExtensionSecrets, unsealExtensionSecrets } from './privateSecrets.js';
import { OAuthNetworkError, createOAuthHttpsTransport, type OAuthTransport } from './extensionOAuthHttp.js';
import {
  OAuthProtocolError, authorizationUrl, chooseRegistration, createPkce, discoverOAuth, exchangeAuthorizationCode, preregisteredClient,
  refreshTokens, registerDynamicClient, revokeToken, type AuthorizationServerMetadata, type OAuthClient, type OAuthTokens,
} from './extensionOAuth.js';
import { OAUTH_AUDIT, OAUTH_CONNECTIONS, OAUTH_PENDING, connectionBelongsTo, hasOAuthTables, signInBelongsTo, type OAuthConnectionRow } from './extensionOAuthState.js';

/** The instance URLs a sign-in needs; both null without a public base URL. */
export interface ExtensionOAuthUrls { redirectUri: string | null; clientMetadataUrl: string | null }
/** Told once when a connection moves to Needs sign-in. */
export type ExtensionOAuthNotifier = (event: { instanceId: string; serverName: string; connectedBy: string; connectedAt: number }) => Promise<void>;
export interface ExtensionOAuthOptions { transport?: OAuthTransport; now?: () => number; notify?: ExtensionOAuthNotifier; refreshAttempts?: number; retryDelayMs?: number }

/** Why an OAuth request could not connect (address families tried, a timeout), when it is known; no response content. */
const oauthFailureReason = (error: unknown) => error instanceof OAuthNetworkError ? error.reason : undefined;
const STATE_TTL_MS = 10 * 60 * 1000;
/** Refresh this long before the access token expires. */
const REFRESH_MARGIN_MS = 60 * 1000;
/**
 * The refresh lease. It is renewed before every token request, and the HTTPS
 * transport bounds a whole request (DNS included) to the extension timeout, so
 * no request outlives the lease another process could take over.
 */
const LEASE_MS = 3 * EXTENSION_LIMITS.timeoutMs;
const LEASE_WAIT_MS = 15 * 1000;
/** A state held by its start or consumed by its callback stays until that finishes; expiry cleanup leaves it this long past its expiry. */
const CLAIM_GRACE_MS = 60 * 1000;
const DISCONNECTING = 'The server is being disconnected; connect again when it has finished';
/** The connection a refresh started for was disconnected, replaced or its lease lost: its result is discarded. */
export class OAuthConnectionReplacedError extends Error {}
interface SealedTokens extends OAuthTokens { clientSecret?: string }
interface PendingDetails { issuer: string; metadata: AuthorizationServerMetadata; client: Omit<OAuthClient, 'clientSecret'>; scopes: string[]; redirectUri: string; resource: string; clientId?: string }
const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');
const sessionHash = (sessionId: string) => sha256(`propr.extension-oauth.session\0${sessionId}`);
const sameHash = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
/** Sealed tokens open only for this instance, server, endpoint and client. */
const connectionIdentity = (row: Pick<OAuthConnectionRow, 'instance_id' | 'server_name' | 'endpoint' | 'client_id'>) => `extension-oauth/${row.instance_id}/${row.server_name}/${row.endpoint}/${row.client_id}`;
const pendingIdentity = (instanceId: string, name: string, stateHash: string) => `extension-oauth-pending/${instanceId}/${name}/${stateHash}`;
const isOAuthServer = (server: ExtensionLibraryServer | undefined): server is Extract<ExtensionLibraryServer, { kind: 'https' }> => server?.kind === 'https' && server.authentication === 'oauth';
/** Refreshes in flight in this process, per item; a second caller waits for the first result. */
const inFlight = new Map<string, Promise<string>>();

const oauthStores = new WeakMap<ExtensionLibraryStore, ExtensionOAuthStore>();
/** The OAuth store of a library store, created on first use. */
export function extensionOAuth(store: ExtensionLibraryStore): ExtensionOAuthStore {
  let oauth = oauthStores.get(store);
  if (!oauth) oauthStores.set(store, oauth = new ExtensionOAuthStore(store));
  return oauth;
}
/** Use `oauth` for this library store, for example with an injected transport. */
export const setExtensionOAuth = (store: ExtensionLibraryStore, oauth: ExtensionOAuthStore) => { oauthStores.set(store, oauth); };

/**
 * The current library server named `name` and its administrator-entered
 * credential (for OAuth: the pre-registered client secret). Never authorizes.
 */
async function currentServerCredential(library: ExtensionLibraryStore, name: string, database?: Knex): Promise<{ instanceId: string; server: ExtensionLibraryServer | undefined; secret: string | undefined }> {
  const head = await library.head(database);
  const { instanceId, revision } = head.snapshot;
  const server = head.snapshot.servers.find(s => s.name === name);
  const secrets = server && credentialServers([server]).length ? unsealLibrarySecrets(head.secretsEncrypted, instanceId, revision, library.environment) : {};
  return { instanceId, server, secret: server && Object.hasOwn(secrets, name) ? secrets[name] : undefined };
}

/**
 * Sign-in and token custody for OAuth library servers. Tokens are sealed with
 * the extension private-secret mechanism, bound to the instance, the item and
 * the endpoint and client they were issued for, and never leave Core: no
 * method returns them except to the gateway's upstream call.
 */
export class ExtensionOAuthStore {
  readonly transport: OAuthTransport;
  private readonly now: () => number;
  constructor(readonly library: ExtensionLibraryStore, private readonly options: ExtensionOAuthOptions = {}) {
    this.transport = options.transport ?? createOAuthHttpsTransport();
    this.now = options.now ?? Date.now;
  }
  private get database(): Knex { return this.library.database; }
  private get environment() { return this.library.environment; }
  private async tables() { if (!await hasOAuthTables(this.database)) throw new ExtensionError(503, 'OAuth sign-in storage unavailable'); }

  /** Run discovery for a server form; nothing is stored. */
  async check(actor: string, input: { url: string; clientId?: string; scopes?: string[] }, urls: ExtensionOAuthUrls): Promise<ExtensionOAuthCheckResult> {
    await this.library.authorize(actor);
    let discovery;
    try { discovery = await discoverOAuth(this.transport, input.url, input.scopes); }
    catch (error) { throw new ExtensionError(502, error instanceof OAuthProtocolError || error instanceof OAuthNetworkError ? error.message : 'OAuth discovery failed', oauthFailureReason(error)); }
    await this.library.authorize(actor);
    if (!discovery) return { authorizationRequired: false, registration: null, message: 'The server answered without requiring authorization. Use authentication None.', redirectUri: urls.redirectUri };
    const registration = chooseRegistration(discovery.metadata, { clientId: input.clientId, clientMetadataUrl: urls.clientMetadataUrl });
    const messages = {
      metadata_document: 'Sign-in will identify ProPR by its Client ID Metadata Document.',
      dynamic: 'Sign-in will register ProPR with the authorization server (Dynamic Client Registration).',
      preregistered: 'Sign-in will use the client id you entered. Register the redirect URI below with the provider.',
    } as const;
    const message = registration ? messages[registration]
      : `The authorization server supports no automatic client registration${discovery.metadata.client_id_metadata_document_supported && !urls.clientMetadataUrl ? ' that this instance can use without a public base URL' : ''}. Register a client in the provider's developer console and enter its client id, or use a static Bearer token if the provider offers one.`;
    return { authorizationRequired: true, discoveredFrom: discovery.discoveredFrom, resource: discovery.resource, issuer: discovery.issuer, scopes: discovery.scopes, registration, message, redirectUri: urls.redirectUri };
  }

  /** Public connection status of every OAuth server in `servers`. */
  async statuses(instanceId: string, servers: readonly ExtensionLibraryServer[]): Promise<Record<string, ExtensionOAuthConnectionStatus>> {
    const oauth = servers.filter(isOAuthServer);
    const result: Record<string, ExtensionOAuthConnectionStatus> = Object.create(null);
    for (const server of oauth) result[server.name] = { state: 'not_connected' };
    if (!oauth.length || !await hasOAuthTables(this.database)) return result;
    const rows = await this.database(OAUTH_CONNECTIONS).where({ instance_id: instanceId }).whereIn('server_name', oauth.map(s => s.name)) as OAuthConnectionRow[];
    for (const row of rows) {
      if (!connectionBelongsTo(row, oauth.find(s => s.name === row.server_name))) continue;
      let scopes: string[] = [];
      // A connection being disconnected is no longer usable.
      let state: ExtensionOAuthConnectionStatus['state'] = row.state === 'connected' ? 'connected' : 'needs_sign_in';
      try { scopes = this.unsealTokens(row).scopes; } catch { state = 'needs_sign_in'; }
      result[row.server_name] = { state, connectedBy: row.connected_by, connectedAt: Number(row.connected_at), scopes, registration: row.registration };
    }
    return result;
  }

  /** Start a sign-in: the authorization URL to open, with a single-use state bound to this session, item and endpoint. */
  async startSignIn(actor: string, sessionId: string, name: string, urls: ExtensionOAuthUrls): Promise<{ authorizationUrl: string }> {
    if (!urls.redirectUri) throw new ExtensionError(409, 'Connect requires a public HTTPS base URL for this instance (API_PUBLIC_URL)');
    if (typeof sessionId !== 'string' || !sessionId) throw new ExtensionError(403, 'Sign-in requires a browser session');
    await this.library.authorize(actor); await this.tables();
    const state = randomBytes(32).toString('base64url'); const stateHash = sha256(state);
    // The attempt is recorded before its first request and held by this start until its state is issued. Disconnect and
    // binding changes delete pending rows, this record included, so they cancel a start still discovering or registering.
    const attempt = { state_hash: stateHash, claim: `start:${randomUUID()}` };
    const { instanceId, server, secret } = await this.database.transaction(async trx => {
      // Writing first takes the write lock, so every Disconnect and library save committed later sees the record.
      await trx(OAUTH_PENDING).where('expires_at', '<=', this.now()).where(q => q.whereNull('claim').orWhere('expires_at', '<=', this.now() - CLAIM_GRACE_MS)).delete();
      await this.library.authorize(actor, trx);
      const current = await currentServerCredential(this.library, name, trx);
      if (!isOAuthServer(current.server)) throw new ExtensionError(404, 'OAuth library server unavailable');
      // The record carries the binding a library save compares; the sign-in details are written when the start completes.
      await trx(OAUTH_PENDING).insert({
        ...attempt, instance_id: current.instanceId, server_name: current.server.name, endpoint: current.server.url, actor, session_hash: sessionHash(sessionId),
        sealed: '', details: JSON.stringify(current.server.clientId ? { clientId: current.server.clientId } : {}), expires_at: this.now() + STATE_TTL_MS,
      });
      return { instanceId: current.instanceId, server: current.server, secret: current.secret };
    });
    try {
      let discovery;
      try { discovery = await discoverOAuth(this.transport, server.url, server.scopes); }
      catch (error) { throw new ExtensionError(502, error instanceof OAuthProtocolError || error instanceof OAuthNetworkError ? error.message : 'OAuth discovery failed', oauthFailureReason(error)); }
      if (!discovery) throw new ExtensionError(409, 'The server answered without requiring authorization');
      // A plugin-managed server signs in only through the registration methods its plugin connection permits.
      const allowed = server.managedBy?.registrations;
      const registration = chooseRegistration(discovery.metadata, { clientId: server.clientId, clientMetadataUrl: urls.clientMetadataUrl, ...(allowed ? { allowed } : {}) });
      let client: OAuthClient;
      if (registration === 'preregistered') client = preregisteredClient(discovery.metadata, server.clientId!, secret);
      else if (registration === 'metadata_document') client = { registration, clientId: urls.clientMetadataUrl!, authMethod: 'none' };
      else if (registration === 'dynamic') client = await this.dynamicClient(instanceId, server, discovery.metadata, urls.redirectUri);
      else if (allowed) throw new ExtensionError(409, `The authorization server supports none of the client registration methods the plugin permits (${allowed.join(', ')})`);
      else throw new ExtensionError(409, 'The authorization server supports no client registration ProPR can use. Enter a pre-registered client id, or use a Bearer token.');
      const pkce = createPkce();
      const { clientSecret, ...publicClient } = client;
      const details: PendingDetails = { issuer: discovery.issuer, metadata: discovery.metadata, client: publicClient, scopes: discovery.scopes, redirectUri: urls.redirectUri, resource: discovery.resource, ...(server.clientId ? { clientId: server.clientId } : {}) };
      await this.database.transaction(async trx => {
        // Only while the record still exists: a Disconnect or binding change that committed meanwhile cancelled this start.
        if (await trx(OAUTH_PENDING).where(attempt).update({
          // A dynamically registered secret is sealed with the verifier; a pre-registered one is read from the library at the callback.
          sealed: sealExtensionSecrets({ verifier: pkce.verifier, ...(registration === 'dynamic' && clientSecret ? { clientSecret } : {}) }, pendingIdentity(instanceId, server.name, stateHash), this.environment),
          // Released: the callback presenting this state may claim it from now on.
          details: JSON.stringify(details), expires_at: this.now() + STATE_TTL_MS, claim: null,
        }) !== 1) throw new ExtensionError(409, 'The sign-in was cancelled; connect again');
        await this.library.authorize(actor, trx);
      });
      return { authorizationUrl: authorizationUrl(discovery.metadata, { clientId: client.clientId, redirectUri: urls.redirectUri, challenge: pkce.challenge, state, resource: discovery.resource, scopes: discovery.scopes }) };
    } catch (error) {
      // A start that did not issue its state leaves no record behind.
      await this.database(OAUTH_PENDING).where(attempt).delete();
      throw error;
    }
  }
  /**
   * Reuse this item's dynamic registration with the same issuer and redirect
   * URI while its connection is Connected; register otherwise. A connection
   * in Needs sign-in had its grant or its client refused, and the refusal does
   * not say which, so its client is never reused: a revoked registration would
   * fail every Reconnect.
   */
  private async dynamicClient(instanceId: string, server: ExtensionLibraryServer, metadata: AuthorizationServerMetadata, redirectUri: string): Promise<OAuthClient> {
    const row = await this.database(OAUTH_CONNECTIONS).where({ instance_id: instanceId, server_name: server.name }).first() as OAuthConnectionRow | undefined;
    if (row && row.state === 'connected' && row.registration === 'dynamic' && row.issuer === metadata.issuer && row.redirect_uri === redirectUri && connectionBelongsTo(row, server)) {
      try {
        const sealed = this.unsealTokens(row); const stored = JSON.parse(row.metadata) as { authMethod?: OAuthClient['authMethod'] };
        return { registration: 'dynamic', clientId: row.client_id, ...(sealed.clientSecret ? { clientSecret: sealed.clientSecret } : {}), authMethod: stored.authMethod ?? 'none' };
      } catch { /* register again */ }
    }
    try { return await registerDynamicClient(this.transport, metadata, redirectUri); }
    catch (error) { throw new ExtensionError(502, error instanceof OAuthProtocolError || error instanceof OAuthNetworkError ? error.message : 'Client registration failed', oauthFailureReason(error)); }
  }

  /**
   * Complete a sign-in from the provider's redirect. The state must be known,
   * unused, unexpired and started by this administrator in this session for
   * the same item and endpoint; `iss` must name the issuer when supplied (and
   * when the server promises it). Nothing is stored unless the code exchange succeeds.
   * With `servers`, only a sign-in pending for one of those items is claimed; any
   * other state is refused without consuming it.
   */
  async completeSignIn(actor: string, sessionId: string, query: { state?: unknown; code?: unknown; error?: unknown; iss?: unknown }, servers?: readonly string[]): Promise<{ name: string }> {
    await this.tables();
    if (typeof query.state !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(query.state)) throw new ExtensionError(400, 'Unknown, used or expired sign-in request');
    const stateHash = sha256(query.state);
    // Single use: the first callback claims the state, and it is deleted whatever the outcome. The claimed
    // row is this attempt: Disconnect and binding changes delete it, which cancels the attempt.
    const claim = randomUUID();
    const pending = this.database(OAUTH_PENDING).where({ state_hash: stateHash }).whereNull('claim');
    if (await (servers ? pending.whereIn('server_name', [...servers]) : pending).update({ claim }) !== 1) throw new ExtensionError(400, 'Unknown, used or expired sign-in request');
    try { return await this.completeClaimed(actor, sessionId, query, { state_hash: stateHash, claim }); }
    finally { await this.database(OAUTH_PENDING).where({ state_hash: stateHash, claim }).delete(); }
  }
  // eslint-disable-next-line complexity -- every callback check refuses before the exchange
  private async completeClaimed(actor: string, sessionId: string, query: { code?: unknown; error?: unknown; iss?: unknown }, attempt: { state_hash: string; claim: string }): Promise<{ name: string }> {
    const stateHash = attempt.state_hash;
    const row = await this.database(OAUTH_PENDING).where(attempt).first() as { instance_id: string; server_name: string; endpoint: string; actor: string; session_hash: string; sealed: string; details: string; expires_at: number } | undefined;
    if (!row || Number(row.expires_at) <= this.now()) throw new ExtensionError(400, 'Unknown, used or expired sign-in request');
    if (typeof sessionId !== 'string' || !sessionId || row.actor !== actor || !sameHash(row.session_hash, sessionHash(sessionId))) throw new ExtensionError(403, 'This sign-in was started in another session');
    await this.library.authorize(actor);
    if (query.error !== undefined) throw new ExtensionError(400, 'The provider did not authorize the sign-in');
    if (typeof query.code !== 'string' || !query.code || query.code.length > 4096) throw new ExtensionError(400, 'The provider returned no authorization code');
    const details = JSON.parse(row.details) as PendingDetails;
    // RFC 9207: a mismatched issuer is a mix-up attack; a promised but missing one is refused too.
    if (query.iss !== undefined ? query.iss !== details.issuer : details.metadata.authorization_response_iss_parameter_supported) throw new ExtensionError(400, 'The authorization response came from another issuer');
    const { server, secret } = await currentServerCredential(this.library, row.server_name);
    if (!signInBelongsTo(server, row.endpoint, details.clientId)) throw new ExtensionError(409, 'The server changed during sign-in; connect again');
    const sealed = unsealExtensionSecrets(row.sealed, pendingIdentity(row.instance_id, row.server_name, stateHash), this.environment);
    const client: OAuthClient = { ...details.client, ...(details.client.registration === 'preregistered' ? (secret ? { clientSecret: secret } : {}) : sealed.clientSecret ? { clientSecret: sealed.clientSecret } : {}) };
    // While a Disconnect is revoking this item, no code is exchanged; the transaction below closes the remaining window.
    if ((await this.database(OAUTH_CONNECTIONS).where({ instance_id: row.instance_id, server_name: row.server_name }).first('state'))?.state === 'disconnecting') throw new ExtensionError(409, DISCONNECTING);
    let tokens: OAuthTokens;
    try { tokens = await exchangeAuthorizationCode(this.transport, details.metadata, client, { code: query.code, verifier: sealed.verifier, redirectUri: details.redirectUri, resource: details.resource }, this.now()); }
    catch (error) { throw new ExtensionError(502, error instanceof OAuthProtocolError || error instanceof OAuthNetworkError ? 'The authorization server refused the sign-in' : 'Sign-in failed', oauthFailureReason(error)); }
    if (!tokens.scopes.length) tokens = { ...tokens, scopes: details.scopes };
    const now = this.now();
    const identity = { instance_id: row.instance_id, server_name: row.server_name, endpoint: row.endpoint, client_id: client.clientId };
    const values = {
      ...identity, generation: randomUUID(), refresh_lease_owner: null, state: 'connected', registration: client.registration, issuer: details.issuer,
      metadata: JSON.stringify({ ...details.metadata, authMethod: client.authMethod }), redirect_uri: details.redirectUri, resource: details.resource,
      sealed: sealExtensionSecrets(this.tokenFields({ ...tokens, ...(client.registration === 'dynamic' && client.clientSecret ? { clientSecret: client.clientSecret } : {}) }), connectionIdentity(identity), this.environment),
      refresh_lease_until: null, connected_by: actor, connected_at: now, updated_at: now,
    };
    await this.database.transaction(async trx => {
      // Writing first takes the write lock, so the checks below see every committed Disconnect and library save.
      if (await trx(OAUTH_PENDING).where(attempt).delete() !== 1) throw new ExtensionError(409, 'The sign-in was cancelled; connect again');
      await this.library.authorize(actor, trx);
      const current = (await this.library.head(trx)).snapshot;
      if (current.instanceId !== row.instance_id || !signInBelongsTo(current.servers.find(s => s.name === row.server_name), row.endpoint, details.clientId)) throw new ExtensionError(409, 'The server changed during sign-in; connect again');
      const existing = await trx(OAUTH_CONNECTIONS).where({ instance_id: row.instance_id, server_name: row.server_name }).first('version', 'state');
      // The tokens of a connection being disconnected are revoked by that Disconnect: they are never overwritten untracked.
      if (existing?.state === 'disconnecting') throw new ExtensionError(409, DISCONNECTING);
      if (existing) await trx(OAUTH_CONNECTIONS).where({ instance_id: row.instance_id, server_name: row.server_name }).update({ ...values, version: Number(existing.version) + 1 });
      else await trx(OAUTH_CONNECTIONS).insert({ ...values, version: 1 });
      await trx(OAUTH_AUDIT).insert({ instance_id: row.instance_id, server_name: row.server_name, action: 'connect', actor, at: now });
    });
    logger.info({ server: row.server_name, registration: client.registration }, 'Extension OAuth server connected');
    return { name: row.server_name };
  }

  /**
   * Revoke at the provider when it advertises revocation, then delete the
   * stored tokens. Disconnect first takes the connection's refresh lease and
   * marks it disconnecting: a refresh in flight finishes first, no new one
   * starts, and a sign-in callback cannot replace it. The tokens revoked are
   * the ones current under that fence, and only that connection is deleted.
   */
  async disconnect(actor: string, name: string): Promise<{ revoked: boolean }> {
    await this.library.authorize(actor); await this.tables();
    const instanceId = await this.library.instanceId();
    const owner = randomUUID();
    const row = await this.fenceDisconnect(actor, instanceId, name, owner);
    let revoked = false;
    if (row) {
      try {
        const tokens = this.unsealTokens(row);
        const client = await this.clientFor(row, tokens);
        const metadata = JSON.parse(row.metadata) as AuthorizationServerMetadata;
        if (tokens.refreshToken) revoked = await revokeToken(this.transport, metadata, client, { token: tokens.refreshToken, hint: 'refresh_token' });
        revoked = (await revokeToken(this.transport, metadata, client, { token: tokens.accessToken, hint: 'access_token' })) || revoked;
      } catch { /* undecryptable or unrevocable tokens are still deleted */ }
    }
    await this.database.transaction(async trx => {
      await this.library.authorize(actor, trx);
      // Pending rows again: a sign-in started during revocation is cancelled too.
      await trx(OAUTH_PENDING).where({ instance_id: instanceId, server_name: name }).delete();
      // Only the fenced connection: a library save may have discarded it, and another Disconnect may have taken over.
      const deleted = row ? await trx(OAUTH_CONNECTIONS).where({ instance_id: instanceId, server_name: name, generation: row.generation, state: 'disconnecting', refresh_lease_owner: owner }).delete() : 0;
      if (deleted) await trx(OAUTH_AUDIT).insert({ instance_id: instanceId, server_name: name, action: 'disconnect', actor, at: this.now() });
    });
    return { revoked };
  }
  /**
   * Cancel pending sign-ins and take the lease of the connection, waiting for
   * a refresh that holds it; the connection as fenced, or undefined without one.
   */
  private async fenceDisconnect(actor: string, instanceId: string, name: string, owner: string): Promise<OAuthConnectionRow | undefined> {
    const key = { instance_id: instanceId, server_name: name };
    // Bounded by a whole refresh lease plus the wait of a lease holder; the clock may be injected, so iterations are counted.
    for (let wait = 0; wait <= Math.ceil((LEASE_MS + LEASE_WAIT_MS) / 100); wait++) {
      const row = await this.database.transaction(async trx => {
        await this.library.authorize(actor, trx);
        // Pending rows first: this also cancels a callback that is still exchanging its code.
        await trx(OAUTH_PENDING).where(key).delete();
        const current = await trx(OAUTH_CONNECTIONS).where(key).first() as OAuthConnectionRow | undefined;
        if (!current) return null;
        const fenced = await trx(OAUTH_CONNECTIONS).where({ ...key, generation: current.generation, version: current.version })
          .where(q => q.whereNull('refresh_lease_until').orWhere('refresh_lease_until', '<', this.now()))
          .update({ state: 'disconnecting', refresh_lease_until: this.now() + LEASE_MS, refresh_lease_owner: owner, version: Number(current.version) + 1, updated_at: this.now() });
        return fenced ? { ...current, state: 'disconnecting' as const, version: Number(current.version) + 1, refresh_lease_owner: owner } : undefined;
      });
      if (row === null) return undefined;
      if (row) return row;
      // A refresh in this process holds the lease: its result is what gets revoked.
      const running = [...inFlight].find(([k]) => k.startsWith(`${instanceId}/${name}/`))?.[1];
      if (running) await running.catch(() => undefined);
      else await new Promise(resolve => setTimeout(resolve, 100));
    }
    throw new ExtensionError(409, 'The connection is being refreshed; try Disconnect again');
  }

  /** The connect, disconnect and Needs sign-in history of the instance, newest first. */
  async audit(actor: string, limit = 100): Promise<{ server: string; action: string; actor: string; at: number }[]> {
    await this.library.authorize(actor);
    if (!await hasOAuthTables(this.database)) return [];
    const rows = await this.database(OAUTH_AUDIT).where({ instance_id: await this.library.instanceId() }).orderBy('id', 'desc').limit(Math.min(Math.max(limit, 1), 500));
    return rows.map(row => ({ server: row.server_name, action: row.action, actor: row.actor, at: Number(row.at) }));
  }

  /**
   * A current access token for an upstream call of the gateway, refreshed
   * shortly before it expires. Never leaves Core.
   */
  async accessToken(instanceId: string, server: ExtensionLibraryServer): Promise<string> {
    const row = await this.connectedRow(instanceId, server);
    const tokens = this.unsealTokens(row);
    if (tokens.expiresAt === null || tokens.expiresAt - REFRESH_MARGIN_MS > this.now()) return tokens.accessToken;
    // Without a refresh token there is nothing to refresh early: the token is used until it expires or is refused upstream.
    if (!tokens.refreshToken && tokens.expiresAt > this.now()) return tokens.accessToken;
    try { return await this.refresh(instanceId, server, tokens.accessToken); }
    catch (error) {
      // A transient failure keeps a token that has not yet expired, while its connection is still the current one.
      if (error instanceof OAuthNetworkError && tokens.expiresAt > this.now() && (await this.connectedRow(instanceId, server)).generation === row.generation) return tokens.accessToken;
      throw error;
    }
  }
  /** After an upstream 401 with `rejected`: one refresh, unless another caller already replaced that token. */
  async refreshAfterRejection(instanceId: string, server: ExtensionLibraryServer, rejected: string): Promise<string> {
    return this.refresh(instanceId, server, rejected);
  }

  private async connectedRow(instanceId: string, server: ExtensionLibraryServer): Promise<OAuthConnectionRow> {
    if (!await hasOAuthTables(this.database)) throw new ExtensionError(502, 'OAuth connection unavailable');
    const row = await this.database(OAUTH_CONNECTIONS).where({ instance_id: instanceId, server_name: server.name }).first() as OAuthConnectionRow | undefined;
    if (!row || row.state !== 'connected' || !connectionBelongsTo(row, server)) throw new ExtensionError(502, 'OAuth connection unavailable');
    return row;
  }
  /** Single-flight per connection, in this process and across processes through the refresh lease. */
  private async refresh(instanceId: string, server: ExtensionLibraryServer, replacing: string): Promise<string> {
    const row = await this.connectedRow(instanceId, server);
    // Keyed on the connection, not the item: callers of a new connection never join the refresh of the one it replaced.
    const key = `${instanceId}/${server.name}/${row.generation}`;
    const running = inFlight.get(key);
    if (running) return running;
    const work = this.refreshOnce(row, server, replacing).finally(() => inFlight.delete(key));
    inFlight.set(key, work);
    return work;
  }
  private async refreshOnce(row: OAuthConnectionRow, server: ExtensionLibraryServer, replacing: string): Promise<string> {
    let tokens = this.unsealTokens(row);
    // Another caller already rotated the token this caller saw.
    if (tokens.accessToken !== replacing) return tokens.accessToken;
    const version = Number(row.version);
    const connection = { instance_id: row.instance_id, server_name: row.server_name, generation: row.generation };
    const owner = randomUUID();
    const leased = await this.database(OAUTH_CONNECTIONS).where({ ...connection, version, state: 'connected' })
      .where(q => q.whereNull('refresh_lease_until').orWhere('refresh_lease_until', '<', this.now())).update({ refresh_lease_until: this.now() + LEASE_MS, refresh_lease_owner: owner });
    if (!leased) {
      // Another process holds the lease: wait for its result.
      const deadline = this.now() + LEASE_WAIT_MS;
      while (this.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 100));
        const current = await this.connectedRow(row.instance_id, server);
        if (current.generation !== row.generation || Number(current.version) !== version) return this.unsealTokens(current).accessToken;
      }
      throw new OAuthNetworkError('OAuth refresh did not complete');
    }
    // Completion, failure and release apply only to this connection, at the version read, under this lease.
    const fence = { ...connection, version, refresh_lease_owner: owner };
    const release = () => this.database(OAUTH_CONNECTIONS).where(fence).update({ refresh_lease_until: null, refresh_lease_owner: null });
    if (!tokens.refreshToken) { await this.needsSignIn(row, owner); throw new OAuthProtocolError('The connection has no refresh token', true); }
    const metadata = JSON.parse(row.metadata) as AuthorizationServerMetadata;
    let refreshed: OAuthTokens | undefined;
    const attempts = this.options.refreshAttempts ?? 3;
    for (let attempt = 1; !refreshed; attempt++) {
      // Before every request: the connection is still this one and the lease is ours for longer than the request can take.
      if (!await this.database(OAUTH_CONNECTIONS).where(fence).update({ refresh_lease_until: this.now() + LEASE_MS })) throw new OAuthConnectionReplacedError('OAuth connection changed during refresh');
      let client: OAuthClient;
      try { client = await this.clientFor(row, tokens); } catch (error) { await release(); throw error; }
      try { refreshed = await refreshTokens(this.transport, metadata, client, { refreshToken: tokens.refreshToken, resource: row.resource }, this.now()); }
      catch (error) {
        if (error instanceof OAuthProtocolError && error.authorization) { await this.needsSignIn(row, owner); throw error; }
        if (attempt >= attempts) { await release(); logger.warn({ server: server.name }, 'Extension OAuth refresh failed; the connection is unchanged'); throw error instanceof OAuthNetworkError ? error : new OAuthNetworkError('OAuth refresh failed'); }
        await new Promise(resolve => setTimeout(resolve, (this.options.retryDelayMs ?? 250) * attempt));
      }
    }
    // A server that does not rotate keeps the old refresh token (RFC 6749 section 6).
    tokens = { ...tokens, ...refreshed, refreshToken: refreshed.refreshToken ?? tokens.refreshToken, scopes: refreshed.scopes.length ? refreshed.scopes : tokens.scopes };
    // The new access token and the rotated refresh token are written together, fenced on the connection, version and lease.
    const written = await this.database(OAUTH_CONNECTIONS).where(fence).update({
      sealed: sealExtensionSecrets(this.tokenFields(tokens), connectionIdentity(row), this.environment), version: version + 1, refresh_lease_until: null, refresh_lease_owner: null, updated_at: this.now(),
    });
    if (!written) throw new OAuthConnectionReplacedError('OAuth connection changed during refresh');
    return tokens.accessToken;
  }
  /** Move to Needs sign-in once, under the caller's lease; only the caller that makes the transition notifies. */
  private async needsSignIn(row: OAuthConnectionRow, owner: string): Promise<void> {
    const key = { instance_id: row.instance_id, server_name: row.server_name };
    const changed = await this.database(OAUTH_CONNECTIONS).where({ ...key, generation: row.generation, state: 'connected', version: row.version, refresh_lease_owner: owner })
      .update({ state: 'needs_sign_in', refresh_lease_until: null, refresh_lease_owner: null, version: Number(row.version) + 1, updated_at: this.now() });
    if (!changed) return;
    await this.database(OAUTH_AUDIT).insert({ ...key, action: 'needs_sign_in', actor: 'system', at: this.now() });
    logger.warn({ server: row.server_name }, 'Extension OAuth server needs a new sign-in');
    try { await (this.options.notify ?? notifyAdministrators(this.database))({ instanceId: row.instance_id, serverName: row.server_name, connectedBy: row.connected_by, connectedAt: Number(row.connected_at) }); }
    catch { logger.warn({ server: row.server_name }, 'Could not notify administrators that an extension OAuth server needs sign-in'); }
  }
  /**
   * The client of `row` for refresh and revocation. Only while the current
   * library server still has the row's endpoint, authentication and client
   * id: a secret entered for a changed server never goes to the old one.
   */
  private async clientFor(row: OAuthConnectionRow, tokens: SealedTokens): Promise<OAuthClient> {
    const authMethod = (JSON.parse(row.metadata) as { authMethod?: OAuthClient['authMethod'] }).authMethod ?? 'none';
    const { instanceId, server, secret } = await currentServerCredential(this.library, row.server_name);
    if (instanceId !== row.instance_id || !connectionBelongsTo(row, server)) throw new OAuthConnectionReplacedError('The server changed; its connection is discarded');
    if (row.registration === 'preregistered') {
      return { registration: 'preregistered', clientId: row.client_id, ...(secret ? { clientSecret: secret, authMethod: authMethod === 'none' ? 'client_secret_basic' : authMethod } : { authMethod: 'none' }) };
    }
    return { registration: row.registration, clientId: row.client_id, ...(tokens.clientSecret ? { clientSecret: tokens.clientSecret } : {}), authMethod };
  }
  private tokenFields(tokens: SealedTokens): Record<string, string> {
    return {
      accessToken: tokens.accessToken, ...(tokens.refreshToken ? { refreshToken: tokens.refreshToken } : {}),
      expiresAt: tokens.expiresAt === null ? '' : String(tokens.expiresAt), scopes: tokens.scopes.join(' '),
      ...(tokens.clientSecret ? { clientSecret: tokens.clientSecret } : {}),
    };
  }
  private unsealTokens(row: OAuthConnectionRow): SealedTokens {
    const fields = unsealExtensionSecrets(row.sealed, connectionIdentity(row), this.environment);
    return {
      accessToken: fields.accessToken, ...(fields.refreshToken ? { refreshToken: fields.refreshToken } : {}),
      expiresAt: fields.expiresAt ? Number(fields.expiresAt) : null, scopes: fields.scopes ? fields.scopes.split(' ') : [],
      ...(fields.clientSecret ? { clientSecret: fields.clientSecret } : {}),
    };
  }
}

/** One Inbox notification per transition, to every durable administrator. */
function notifyAdministrators(database: Knex): ExtensionOAuthNotifier {
  return async ({ instanceId, serverName, connectedAt }) => {
    const rows = await database('instance_members').distinct('github_user_id').where({ role: 'admin' }) as { github_user_id?: unknown }[];
    const recipients = rows.flatMap(row => (typeof row.github_user_id === 'string' ? [{ userId: row.github_user_id, pushEnabled: true }] : []));
    if (!recipients.length) return;
    const { createNotificationEvent } = await import('../services/notificationService.js');
    await createNotificationEvent({
      deduplicationKey: `extension-oauth-needs-sign-in:${instanceId}:${serverName}:${connectedAt}`,
      kind: 'system_failure', severity: 'warning',
      target: { type: 'system_failure', component: 'extensions.oauth', correlationId: serverName },
      title: `MCP server ${serverName} needs a new sign-in`,
      body: `The authorization server refused to refresh the connection of ${serverName}. Runs skip this server until an administrator reconnects it in Settings → Skills & MCP servers.`,
      actions: ['dismiss'], metadata: { server: serverName },
    }, recipients);
  };
}
