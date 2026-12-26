/* eslint-disable max-lines -- library revisions, skill imports and swaps, resolution and run grants share one transactional store boundary */
import logger from '../utils/logger.js';
import { OperatorCatalog, operatorCatalogDigest } from './operatorCatalog.js';
import { hash, randomBytes, randomUUID } from 'node:crypto';
import type { Knex } from 'knex';
import { EXTENSION_LIMITS, EXTENSION_LIBRARY_VERSION, agentRuntimeSupportsExtensions, extensionItemSkipReason, unsupportedExtensionRuntimeMessage, extensionLibraryInputSchema, isValidGitBranchName, publicExtensionProfile, resolveExtensionSet } from '@propr/shared';
import type { AutomationExtensions, ExtensionLibraryInput, ExtensionLibraryItems, ExtensionLibraryRevision, ExtensionLibraryServer, ExtensionLibrarySkill, ExtensionResolutionContext, ExtensionSkillBundle, LegacyExtensionProfileRevision, ResolvedExtensionSet, TaskExtensionsPreview } from '@propr/shared';
import { extensionEndpoint, resolveExtensionEndpoint } from './endpointPolicy.js';
import { sealExtensionSecrets, unsealExtensionSecrets } from './privateSecrets.js';
import { validateSkillFiles, type SkillFile } from './skillBundles.js';
import { extensionResolutionReason, type ExtensionResolutionEvent } from './extensionRunResolution.js';
import { discardStaleOAuthConnections, withOAuthStates } from './extensionOAuthState.js';
import {
  bearerServers, credentialBindings, credentialField, credentialOwner, credentialServers, isCredentialKey, nextCredentials, packageSecretKeys, packageSecretServers, packageSecretStatus, packageSecretValues, revisionSecretStatuses,
} from './extensionCredentials.js';
import { parseAcknowledgements, pinPackageServers, secretAcknowledgements, type ManagedAcknowledgements } from './extensionPackageLibrary.js';
import { assertManagedItemsUnchanged, isManagedCredential, withManagedMarkers } from './extensionManagedItems.js';
import { currentSkillIds, migrateAutomationSkill, nextSkillReplacements } from './skillReplacement.js';
import { DURABLE_ADMIN_REQUIRED, ExtensionError as BaseExtensionError } from './extensionErrors.js';
import { readOfficialPluginCatalog, type PluginCatalogSnapshotSource } from '../plugins/pluginCatalog.js';

export interface ExtensionGrantNetwork { mode: 'open' | 'restricted'; allow: string[]; instanceAllow: string[] }
/** `reason`, when set, is short and secret-free (why an upstream could not be reached) and is returned with the error. */
export class ExtensionError extends BaseExtensionError { constructor(status: number, message: string, readonly reason?: string) { super(status, message); } }
/** Grant tokens are 256 random bits, not passwords: a fast digest is the right lookup key (a slow KDF would add per-call latency, not strength). */
export const extensionTokenHash = (token: string) => hash('sha256', token, 'hex');
/** Authenticated binding of sealed library credentials: they open only for that instance and the revision that sealed them. */
export const libraryIdentity = (instanceId: string, revision: number) => `library/${instanceId}/${revision}`;
/**
 * A revision that changes no credential (enabling or disabling an item) carries
 * its base revision's sealed bytes forward unchanged, as
 * `<sealing revision>:<sealed>`, so it never needs to decrypt them. Carried
 * credentials open only under the identity of the earlier revision that sealed them.
 */
const carriedSecretsPattern = /^([1-9][0-9]*):([^:]+)$/;
export function unsealLibrarySecrets(encrypted: string, instanceId: string, revision: number, environment: NodeJS.ProcessEnv): Record<string, string> {
  if (encrypted === '') return {};
  const carried = carriedSecretsPattern.exec(encrypted);
  const sealedAt = carried ? Number(carried[1]) : revision;
  if (carried && !(sealedAt < revision)) throw new Error('Private extension credentials unavailable');
  return unsealExtensionSecrets(carried ? carried[2] : encrypted, libraryIdentity(instanceId, sealedAt), environment);
}
/** A revision's sealed credentials as a later revision carries them, naming the revision that sealed them. */
const carriedSecrets = (head: Head) => (head.secretsEncrypted === '' || carriedSecretsPattern.test(head.secretsEncrypted) ? head.secretsEncrypted : `${head.snapshot.revision}:${head.secretsEncrypted}`);
/** Passed instead of credentials by a change that alters none: the base revision's sealed credentials carry over. */
export const UNCHANGED_CREDENTIALS = Symbol('unchanged library credentials');
const legacyIdentity = (s: { instanceId: string; profileId: string; revision: number }) => `${s.instanceId}/${s.profileId}/${s.revision}`;
const tokenPattern = /^[\x21-\x7e]{1,4096}$/;

export type ExtensionLibraryItemRef = { kind: 'server'; name: string } | { kind: 'skill'; bundleId: string };
/** What the run's launch was prepared with; the fence compares it with the current library. */
export interface PreparedExtensionLaunch { snapshot: ExtensionLibraryRevision; set: ResolvedExtensionSet }
export interface ExtensionLaunchContext {
  /** `writeServers`: with `allowWrite`, the only write servers the grant covers. */
  agentAlias: string; runtime: string; repositories: string[]; allowWrite: boolean; writeServers?: string[];
  /** The runtime's resolved CLI version, for the capability map's version predicate. */
  cliVersion?: string | null;
  additional?: AutomationExtensions | null; autoApply?: boolean;
  /** Per-run server budget left after the run's own MCP servers. */
  maxServers?: number;
}
export interface GrantSnapshot {
  snapshot: { instanceId: string; revision: number; servers: ExtensionLibraryServer[]; skillBundles: ExtensionSkillBundle[] };
  secrets: Record<string, string>; network: ExtensionGrantNetwork; taskId: string; allowWrite: boolean;
}
export interface Head { snapshot: ExtensionLibraryRevision; secretsEncrypted: string }

const emptyLibrary = (instanceId: string): ExtensionLibraryRevision => ({
  version: EXTENSION_LIBRARY_VERSION, instanceId, revision: 0, createdAt: 0, updatedAt: 0, auditActor: '',
  servers: [], skills: [], secrets: {}, skillBundles: [],
});
const resolutionContext = (context: ExtensionLaunchContext): ExtensionResolutionContext => ({
  repository: context.repositories, agentAlias: context.agentAlias, runtime: context.runtime, cliVersion: context.cliVersion, allowWrite: context.allowWrite, ...(context.allowWrite && context.writeServers ? { writeServers: context.writeServers } : {}),
  additional: context.additional ?? null, autoApply: context.autoApply !== false,
  limits: { servers: context.maxServers ?? EXTENSION_LIMITS.servers, bundles: EXTENSION_LIMITS.bundles },
});
const itemKey = (item: ExtensionLibraryServer | ExtensionLibrarySkill) => ('kind' in item ? `server:${item.name}` : `skill:${item.bundleId}`);
const sameJson = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const withoutBundle = (resolved: ResolvedExtensionSet['skills'][number]): ExtensionLibrarySkill => {
  const skill: Partial<typeof resolved> = { ...resolved }; delete skill.bundle; return skill as ExtensionLibrarySkill;
};

type ImportableSkillSource = Exclude<ExtensionSkillBundle['source'], { kind: 'plugin' }>;
type GithubSkillSource = Extract<ImportableSkillSource, { kind: 'github' }>;
type PreparedSkillImport = { validated: ReturnType<typeof validateSkillFiles>; source: ImportableSkillSource };
type SkillSwapOptions = { limits?: Pick<ExtensionLibrarySkill, 'repositories' | 'agents' | 'autoApply'>; expectedRevision?: number };
type SkillSwapContext = { trx: Knex.Transaction; actor: string; head: Head; previousBundleId: string };
const skillLimitStrings = (limits?: SkillSwapOptions['limits']): string[] => limits ? [...limits.repositories, ...limits.agents] : [];

function prepareSkillImport(files: SkillFile[], source: ImportableSkillSource): PreparedSkillImport {
  const validated = validateSkillFiles(files);
  if (source.kind === 'archive') return { validated, source: { kind: 'archive', filename: source.filename } };
  if (!/^[0-9a-f]{40}$/.test(source.commit)) throw new ExtensionError(400, 'Skill source must pin an exact Git commit');
  if (source.trackingBranch !== undefined && !isValidGitBranchName(source.trackingBranch)) throw new ExtensionError(400, 'Invalid Git tracking branch name');
  // Project provenance explicitly; TypeScript structural types cannot exclude extra runtime fields.
  const { repository, commit, directory, trackingBranch } = source;
  return { validated, source: { kind: 'github', repository, commit, directory, ...(trackingBranch !== undefined ? { trackingBranch } : {}) } };
}

export class ExtensionLibraryStore {
  constructor(
    readonly database: Knex,
    readonly environment: NodeJS.ProcessEnv = process.env,
    private readonly pluginCatalogSnapshot: PluginCatalogSnapshotSource = readOfficialPluginCatalog,
  ) {}
  get catalog(): OperatorCatalog { return new OperatorCatalog(this.environment); }
  async authorize(actor: string, database = this.database): Promise<void> {
    // Durable, uncached instance authority. No Connect/repository/bootstrap/session fallback.
    if (!/^[1-9][0-9]*$/.test(actor) || !(await database('instance_members').where({ github_user_id: actor, role: 'admin' }).first('github_user_id'))) throw new ExtensionError(403, DURABLE_ADMIN_REQUIRED);
  }
  async instanceId(database = this.database): Promise<string> {
    const row = await database('extension_instance_identity').where({ id: 1 }).first('instance_id');
    if (!row) throw new ExtensionError(503, 'Extension instance identity unavailable');
    return row.instance_id as string;
  }

  /** The current library revision; revision 0 when nothing was saved yet. Never authorizes; Core-internal. */
  async head(database: Knex = this.database): Promise<Head> {
    const instanceId = await this.instanceId(database);
    const pointer = await database('extension_library').where({ instance_id: instanceId }).first('revision');
    if (!pointer) return { snapshot: emptyLibrary(instanceId), secretsEncrypted: '' };
    return this.revisionRow(instanceId, Number(pointer.revision), database);
  }
  private async revisionRow(instanceId: string, revision: number, database: Knex = this.database): Promise<Head> {
    const row = await database('extension_library_revisions').where({ instance_id: instanceId, revision }).first('snapshot', 'secrets_encrypted');
    if (!row) throw new ExtensionError(409, 'Extension library revision unavailable');
    const snapshot = JSON.parse(row.snapshot) as ExtensionLibraryRevision;
    if (snapshot.version !== EXTENSION_LIBRARY_VERSION || snapshot.instanceId !== instanceId || snapshot.revision !== revision) throw new ExtensionError(409, 'Extension library revision identity mismatch');
    // Native exports erase credential custody; erased bearer secrets are not configured.
    if (row.secrets_encrypted === '') for (const server of [...credentialServers(snapshot.servers), ...packageSecretServers(snapshot.servers)]) snapshot.secrets[server.name] = server.kind === 'package' ? packageSecretStatus(server, {}) : { fields: credentialField(server), configured: false };
    return { snapshot: publicExtensionProfile(snapshot), secretsEncrypted: row.secrets_encrypted as string };
  }
  unseal(head: Head): Record<string, string> {
    return unsealLibrarySecrets(head.secretsEncrypted, head.snapshot.instanceId, head.snapshot.revision, this.environment);
  }

  async readLibrary(actor: string): Promise<ExtensionLibraryRevision> {
    await this.authorize(actor);
    const { snapshot } = await this.head();
    await this.authorize(actor);
    return snapshot;
  }
  async history(actor: string, limit = 50): Promise<ExtensionLibraryRevision[]> {
    await this.authorize(actor);
    const rows = await this.database('extension_library_revisions').where({ instance_id: await this.instanceId() }).orderBy('revision', 'desc').limit(Math.min(Math.max(limit, 1), 200)).select('snapshot');
    return rows.map(row => publicExtensionProfile(JSON.parse(row.snapshot) as ExtensionLibraryRevision));
  }
  async listSkillBundles(actor: string): Promise<ExtensionSkillBundle[]> {
    await this.authorize(actor);
    const rows = await this.database('extension_skill_bundles').where({ instance_id: await this.instanceId() }).select('descriptor');
    await this.authorize(actor);
    return rows.map(row => JSON.parse(row.descriptor) as ExtensionSkillBundle);
  }
  async getSkillBundle(actor: string, bundleId: string): Promise<ExtensionSkillBundle | null> {
    await this.authorize(actor);
    const row = await this.database('extension_skill_bundles').where({ id: bundleId, instance_id: await this.instanceId() }).first('descriptor');
    await this.authorize(actor);
    return row ? JSON.parse(row.descriptor) as ExtensionSkillBundle : null;
  }
  private assertActiveSkill(library: ExtensionLibraryRevision, bundleId: string): void {
    const skill = library.skills.find(s => s.bundleId === bundleId);
    if (skill?.managedBy) throw new ExtensionError(409, 'Plugin-managed skill sources cannot be changed');
    if (!skill) throw new ExtensionError(409, 'Skill bundle is not in the current extension library; refresh and retry');
  }
  /** Refuse with a 409 when the current library does not reference `bundleId`, for example because a sync replaced it. */
  async assertSkillActive(actor: string, bundleId: string): Promise<void> {
    this.assertActiveSkill(await this.readLibrary(actor), bundleId);
  }
  /**
   * Atomically swap a library skill entry to a newly imported immutable bundle
   * (preserving enabled state, repository/agent scope, and autoApply), moving
   * the automations that add it explicitly to the new bundle. The revision
   * records the swap, so runs already created with the previous id resolve to
   * the new bundle too. The library's write lock is taken first, so an
   * automation adding the previous bundle is either moved here or refused. Throws
   * a 409 when the library does not (or no longer) reference the previous bundle.
   */
  async replaceSkillBundle(actor: string, previousBundleId: string, nextBundleId: string, options: SkillSwapOptions = {}): Promise<ExtensionLibraryRevision> {
    return this.withActiveSkillSwap(actor, previousBundleId, options.expectedRevision, async ctx => {
      const next = await ctx.trx('extension_skill_bundles').where({ id: nextBundleId, instance_id: ctx.head.snapshot.instanceId }).first('id');
      if (!next) throw new ExtensionError(404, 'Replacement skill bundle unavailable');
      this.assertNoPublicSkillSecrets(ctx.head, skillLimitStrings(options.limits));
      return this.activateSkillSwap(ctx, nextBundleId, options.limits);
    });
  }

  /** A source update never publishes its imported bundle unless the active swap also commits. */
  async replaceGithubSkillSource(actor: string, previousBundleId: string, change: SkillSwapOptions & { files: SkillFile[]; source: GithubSkillSource }) {
    await this.authorize(actor);
    const prepared = prepareSkillImport(change.files, change.source);
    return this.withActiveSkillSwap(actor, previousBundleId, change.expectedRevision, async ctx => {
      const previous = ctx.head.snapshot.skillBundles.find(bundle => bundle.id === previousBundleId)?.source;
      const source = prepared.source;
      if (previous?.kind !== 'github' || source.kind !== 'github' || previous.repository !== source.repository || previous.directory !== source.directory) {
        throw new ExtensionError(409, 'Skill source changed. Refresh and retry.');
      }
      const { name, requirements } = prepared.validated;
      this.assertNoPublicSkillSecrets(ctx.head, [source.repository, source.commit, source.directory, source.trackingBranch ?? '', name, ...requirements, ...skillLimitStrings(change.limits)]);
      const bundle = await this.insertPreparedSkill(ctx.trx, actor, ctx.head.snapshot.instanceId, prepared);
      return { bundle, library: await this.activateSkillSwap(ctx, bundle.id, change.limits) };
    });
  }

  private async withActiveSkillSwap<T>(actor: string, previousBundleId: string, expectedRevision: number | undefined, apply: (ctx: SkillSwapContext) => Promise<T>): Promise<T> {
    await this.authorize(actor);
    return this.database.transaction(async trx => {
      await this.authorize(actor, trx);
      await trx('extension_library').update({ revision: trx.ref('revision') });
      const head = await this.head(trx);
      this.assertActiveSkill(head.snapshot, previousBundleId);
      if (expectedRevision !== undefined && expectedRevision !== head.snapshot.revision) throw new ExtensionError(409, 'The library changed. Refresh and retry.');
      return apply({ trx, actor, head, previousBundleId });
    });
  }

  private assertNoPublicSkillSecrets(head: Head, fields: readonly string[]): void {
    if (!fields.length) return;
    const secrets = Object.values(this.unseal(head)).filter(Boolean);
    if (fields.some(field => secrets.some(token => field.includes(token)))) {
      throw new ExtensionError(400, 'Secrets cannot appear in public library fields');
    }
  }

  private async activateSkillSwap({ trx, actor, head, previousBundleId }: SkillSwapContext, nextBundleId: string, limits?: SkillSwapOptions['limits']): Promise<ExtensionLibraryRevision> {
    await migrateAutomationSkill(trx, previousBundleId, nextBundleId);
    const nextSkills = head.snapshot.skills.map(s => (s.bundleId === previousBundleId ? { ...s, ...limits, bundleId: nextBundleId } : s));
    return this.writeRevision(trx, actor, head, { version: EXTENSION_LIBRARY_VERSION, servers: head.snapshot.servers, skills: nextSkills }, UNCHANGED_CREDENTIALS, new Map(), 'carry', undefined, { from: previousBundleId, to: nextBundleId });
  }

  /** Automations whose `extensions` name any of the given items. */
  async automationsAdding(items: { servers: string[]; skills: string[] }, database: Knex = this.database): Promise<{ id: string; name: string; servers: string[]; skills: string[] }[]> {
    if (!items.servers.length && !items.skills.length) return [];
    if (!await database.schema.hasTable('agent_definitions') || !await database.schema.hasColumn('agent_definitions', 'extensions')) return [];
    const rows = await database('agent_definitions').whereNotNull('extensions').select('id', 'name', 'extensions');
    return rows.flatMap(row => {
      let extensions: AutomationExtensions; try { extensions = JSON.parse(row.extensions); } catch { return []; }
      const servers = (extensions.servers ?? []).filter(name => items.servers.includes(name));
      const skills = (extensions.skills ?? []).filter(id => items.skills.includes(id));
      return servers.length || skills.length ? [{ id: row.id as string, name: (row.name as string) ?? row.id, servers, skills }] : [];
    });
  }
  /** Confirm that every named item exists in the current library, read through `database`. */
  async assertItemsExist(extensions: AutomationExtensions, database: Knex = this.database): Promise<void> {
    const { snapshot } = await this.head(database);
    const missingServers = extensions.servers.filter(name => !snapshot.servers.some(s => s.name === name));
    const missingSkills = extensions.skills.filter(id => !snapshot.skills.some(s => s.bundleId === id));
    if (missingServers.length || missingSkills.length) throw new ExtensionError(400, `Extension library items not found: ${[...missingServers, ...missingSkills].join(', ')}`);
  }
  /**
   * Inside the transaction that persists an automation adding `extensions`:
   * take the library's write lock first, then recheck the actor and that every
   * added item exists. A library save checks automation references under the
   * same lock, so either it sees this automation's reference and refuses the
   * removal, or the removal commits first and this check refuses the addition.
   */
  async assertAdditionInTransaction(trx: Knex.Transaction, actor: string, extensions: AutomationExtensions): Promise<void> {
    await trx('extension_library').update({ revision: trx.ref('revision') });
    await this.authorize(actor, trx);
    await this.assertItemsExist(extensions, trx);
  }
  /**
   * Migrated item names of a removed profile, for queued submissions that
   * still carry it, with the profile revision they were migrated from (null
   * when unrecorded). The items are only those of that revision.
   */
  async legacyProfileExtensions(profileId: string, database: Knex = this.database): Promise<(AutomationExtensions & { revision: number | null }) | null> {
    if (!await database.schema.hasTable('extension_legacy_profile_items')) return null;
    const row = await database('extension_legacy_profile_items').where({ profile_id: profileId }).first();
    return row ? { revision: row.revision ?? null, servers: JSON.parse(row.servers), skills: JSON.parse(row.skills) } : null;
  }

  /** Validate public fields, endpoints and catalog identities of enabled servers before any write. */
  private async validateServers(servers: ExtensionLibraryServer[]): Promise<Map<string, { count: number; configured: boolean }>> {
    for (const server of servers) if (server.kind === 'https') extensionEndpoint(server.url);
    const operatorSecretValues: string[] = [];
    const catalogSecrets = new Map<string, { count: number; configured: boolean }>();
    for (const server of servers.filter(s => s.enabled)) {
      if (server.kind === 'catalog') {
        const entry = await this.catalog.resolve(server.catalogId, server.digest, server.tools, server.capability, false);
        const values = Object.values(this.catalog.secrets(entry));
        operatorSecretValues.push(...values);
        catalogSecrets.set(server.name, { count: values.length, configured: values.every(Boolean) });
      } else if (server.kind === 'https') await resolveExtensionEndpoint(server.url);
      else if (!server.integrity) throw new ExtensionError(400, 'Package servers need a resolved integrity value');
    }
    if (operatorSecretValues.some(value => value && JSON.stringify(servers).includes(value))) throw new ExtensionError(400, 'Secrets cannot appear in public library fields');
    return catalogSecrets;
  }

  /**
   * Persist the next revision on top of `head`; the head pointer write is the
   * concurrency fence. With `UNCHANGED_CREDENTIALS` the base revision's sealed
   * credentials and their statuses carry over without decryption; they stay
   * bound to the same Bearer servers and endpoints.
   */
  // eslint-disable-next-line max-params -- the transaction, actor, base head, items, credentials, catalog status, acknowledgements, managed acknowledgements and skill replacement are explicit revision inputs
  async writeRevision(trx: Knex.Transaction, actor: string, head: Head, items: ExtensionLibraryItems, secrets: Record<string, string> | typeof UNCHANGED_CREDENTIALS, catalogSecrets: Map<string, { count: number; configured: boolean }>, acknowledged: readonly string[] | 'carry' = 'carry', managed?: ManagedAcknowledgements, replaced?: { from: string; to: string }): Promise<ExtensionLibraryRevision> {
    const { instanceId } = head.snapshot; const previous = head.snapshot; const revision = previous.revision + 1; const now = Date.now();
    const bundleIds = items.skills.map(s => s.bundleId);
    const bundleRows = bundleIds.length ? await trx('extension_skill_bundles').where({ instance_id: instanceId }).whereIn('id', bundleIds) : [];
    if (bundleRows.length !== bundleIds.length) throw new ExtensionError(404, 'Skill bundle unavailable');
    const unchanged = secrets === UNCHANGED_CREDENTIALS;
    if (unchanged && !sameJson(credentialBindings(items.servers), credentialBindings(previous.servers))) throw new Error('Carried extension credentials must keep their servers');
    if (!unchanged && Object.values(secrets).some(token => token && JSON.stringify(items).includes(token))) throw new ExtensionError(400, 'Secrets cannot appear in public library fields');
    const statuses = revisionSecretStatuses(items.servers, previous, unchanged ? null : secrets, catalogSecrets);
    const descriptors = new Map(bundleRows.map(row => [row.id as string, JSON.parse(row.descriptor) as ExtensionSkillBundle]));
    const snapshot: ExtensionLibraryRevision = {
      version: EXTENSION_LIBRARY_VERSION, instanceId, revision, createdAt: previous.revision ? previous.createdAt : now, updatedAt: now, auditActor: actor,
      servers: items.servers, skills: items.skills, secrets: statuses, skillBundles: bundleIds.map(id => descriptors.get(id)!),
    };
    const acknowledgements = secretAcknowledgements(previous, items.servers, acknowledged, actor, now, managed);
    if (Object.keys(acknowledgements).length) snapshot.acknowledgements = acknowledgements;
    const replacedSkills = nextSkillReplacements(previous, items, replaced);
    if (Object.keys(replacedSkills).length) snapshot.replacedSkills = replacedSkills;
    const sealed = unchanged ? carriedSecrets(head) : sealExtensionSecrets(Object.fromEntries(Object.entries(secrets).filter(([name, token]) => token && Object.hasOwn(statuses, credentialOwner(name)))), libraryIdentity(instanceId, revision), this.environment);
    if (previous.revision === 0 && !await trx('extension_library').where({ instance_id: instanceId }).first()) await trx('extension_library').insert({ instance_id: instanceId, revision });
    else if (!await trx('extension_library').where({ instance_id: instanceId, revision: previous.revision }).update({ revision })) throw new ExtensionError(409, 'Library revision changed; refresh before saving');
    await trx('extension_library_revisions').insert({ instance_id: instanceId, revision, snapshot: JSON.stringify(snapshot), secrets_encrypted: sealed });
    return snapshot;
  }

  /** Items removed by this change that automations still add explicitly are refused, naming the automations. */
  async refuseReferencedRemoval(trx: Knex, previous: ExtensionLibraryRevision, next: ExtensionLibraryItems): Promise<void> {
    const servers = previous.servers.map(s => s.name).filter(name => !next.servers.some(s => s.name === name));
    const skills = previous.skills.map(s => s.bundleId).filter(id => !next.skills.some(s => s.bundleId === id));
    const using = await this.automationsAdding({ servers, skills }, trx);
    if (using.length) throw new ExtensionError(409, `Automations add these extensions explicitly; remove them from ${using.map(a => `"${a.name}" (${[...a.servers, ...a.skills].join(', ')})`).join(', ')} before removing or renaming them`);
  }

  // eslint-disable-next-line max-params -- the actor, items, credentials, expected revision and acknowledgements are explicit save inputs
  async saveLibrary(actor: string, input: ExtensionLibraryInput, replacements: Record<string, string | null> = {}, expectedRevision?: number, acknowledgedInput?: unknown): Promise<ExtensionLibraryRevision> {
    let parsed: ExtensionLibraryItems; try { parsed = extensionLibraryInputSchema.parse(input); } catch { throw new ExtensionError(400, 'Invalid extension library'); }
    if (!Number.isSafeInteger(expectedRevision) || expectedRevision! < 0) throw new ExtensionError(400, 'Invalid expected library revision');
    if (!replacements || typeof replacements !== 'object' || Array.isArray(replacements) || Object.entries(replacements).some(([name, token]) => !isCredentialKey(parsed.servers, name) || (token !== null && (typeof token !== 'string' || !tokenPattern.test(token))))) throw new ExtensionError(400, 'Invalid secret replacement');
    const acknowledged = parseAcknowledgements(acknowledgedInput, parsed.servers);
    await this.authorize(actor);
    const saved = (await this.head()).snapshot;
    parsed = withManagedMarkers(saved, parsed);
    assertManagedItemsUnchanged(saved, parsed, replacements);
    // Package versions and PyPI dependencies are pinned from the registry before writing the revision.
    parsed = { ...parsed, servers: await pinPackageServers(parsed.servers, saved.servers, this.environment) };
    const catalogSecrets = await this.validateServers(parsed.servers);
    return this.database.transaction(async trx => {
      await this.authorize(actor, trx);
      const head = await this.head(trx);
      if (head.snapshot.revision !== expectedRevision) throw new ExtensionError(409, 'Library revision changed; refresh before saving');
      assertManagedItemsUnchanged(head.snapshot, parsed, replacements); await this.refuseReferencedRemoval(trx, head.snapshot, parsed);
      const secrets = this.unseal(head);
      // Checked before credentials are cleared, dropped with their server or
      // withheld from a changed endpoint: none may become a public field.
      const supplied = [...Object.values(secrets), ...Object.values(replacements).filter((token): token is string => token !== null)];
      if (supplied.some(token => token && JSON.stringify(parsed).includes(token))) throw new ExtensionError(400, 'Secrets cannot appear in public library fields');
      const next = nextCredentials(parsed.servers, head.snapshot.servers, secrets, replacements);
      const written = await this.writeRevision(trx, actor, head, parsed, next, catalogSecrets, acknowledged);
      // OAuth connections are credential state outside the revision: a changed URL, authentication or client discards them.
      await discardStaleOAuthConnections(trx, written.instanceId, written.servers, actor); return written;
    });
  }
  /** Replace or clear one server's write-only credential; a new revision with unchanged items. */
  async replaceSecret(actor: string, name: string, token: string | null, expectedRevision?: number): Promise<ExtensionLibraryRevision> {
    if (typeof name !== 'string' || (token !== null && (typeof token !== 'string' || !tokenPattern.test(token)))) throw new ExtensionError(400, 'Invalid secret replacement');
    await this.authorize(actor);
    return this.database.transaction(async trx => {
      await this.authorize(actor, trx);
      const head = await this.head(trx);
      if (expectedRevision !== undefined && head.snapshot.revision !== expectedRevision) throw new ExtensionError(409, 'Library revision changed; refresh before saving');
      if (!isCredentialKey(head.snapshot.servers, name)) throw new ExtensionError(404, 'Bearer-authenticated, pre-registered OAuth or package secret variable unavailable');
      if (isManagedCredential(head.snapshot.servers, name)) throw new ExtensionError(409, 'The credential of a plugin-managed server comes from its plugin\'s connections');
      const secrets = { ...this.unseal(head) };
      if (token) secrets[name] = token; else delete secrets[name];
      return this.writeRevision(trx, actor, head, { version: EXTENSION_LIBRARY_VERSION, servers: head.snapshot.servers, skills: head.snapshot.skills }, secrets, new Map());
    });
  }
  /**
   * Change only `enabled` of one item. Configuration, limits and the stored
   * credential are untouched: the sealed credentials carry over without
   * decryption, so an item can be disabled even when they cannot be decrypted,
   * as after a raw restore under another encryption root. Disabling is never
   * refused, even when an automation adds the item: that automation then runs without it.
   */
  async setItemEnabled(actor: string, ref: ExtensionLibraryItemRef, enabled: boolean): Promise<ExtensionLibraryRevision> {
    if (typeof enabled !== 'boolean' || !ref || !['server', 'skill'].includes(ref.kind)) throw new ExtensionError(400, 'Invalid extension item');
    await this.authorize(actor);
    const find = (snapshot: ExtensionLibraryRevision) => (ref.kind === 'server' ? snapshot.servers.find(s => s.name === ref.name) : snapshot.skills.find(s => s.bundleId === ref.bundleId));
    const before = find((await this.head()).snapshot);
    if (!before) throw new ExtensionError(404, 'Extension library item unavailable');
    // Re-enabling a server revalidates its endpoint or catalog entry, as a save does.
    const catalogSecrets = enabled && 'kind' in before ? await this.validateServers([{ ...before, enabled: true }]) : new Map<string, { count: number; configured: boolean }>();
    return this.database.transaction(async trx => {
      await this.authorize(actor, trx);
      const head = await this.head(trx);
      const current = find(head.snapshot);
      if (!current || !sameJson({ ...current, enabled: before.enabled }, before)) throw new ExtensionError(409, 'Library revision changed; refresh before saving');
      if (current.enabled === enabled) return head.snapshot;
      const toggle = <T extends ExtensionLibraryServer | ExtensionLibrarySkill>(item: T): T => (itemKey(item) === itemKey(current) ? { ...item, enabled } : item);
      return this.writeRevision(trx, actor, head, { version: EXTENSION_LIBRARY_VERSION, servers: head.snapshot.servers.map(toggle), skills: head.snapshot.skills.map(toggle) }, UNCHANGED_CREDENTIALS, catalogSecrets);
    });
  }
  /** Enabled HTTPS servers and their credentials for connectivity validation; credentials stay in Core callers. */
  async validationTargets(actor: string): Promise<{ servers: ExtensionLibraryServer[]; secrets: Record<string, string> }> {
    await this.authorize(actor);
    const head = await this.head();
    return { servers: head.snapshot.servers.filter(s => s.enabled), secrets: this.unseal(head) };
  }

  /** Import an uploaded or GitHub skill. Plugin skills are written by the plugin sync, never imported here. */
  async importSkill(actor: string, files: SkillFile[], source: ImportableSkillSource): Promise<ExtensionSkillBundle> {
    await this.authorize(actor);
    const prepared = prepareSkillImport(files, source);
    const instanceId = await this.instanceId();
    await this.authorize(actor);
    return this.database.transaction(async trx => {
      await this.authorize(actor, trx);
      if (instanceId !== await this.instanceId(trx)) throw new ExtensionError(409, 'Skill instance changed');
      return this.insertPreparedSkill(trx, actor, instanceId, prepared);
    });
  }

  private async insertPreparedSkill(trx: Knex.Transaction, actor: string, instanceId: string, { validated, source }: PreparedSkillImport): Promise<ExtensionSkillBundle> {
    const descriptor: ExtensionSkillBundle = { id: randomUUID(), instanceId, digest: validated.digest, name: validated.name, files: validated.files.length, bytes: validated.bytes, source, requirements: validated.requirements, createdAt: Date.now(), auditActor: actor };
    await trx('extension_skill_bundles').insert({ id: descriptor.id, instance_id: instanceId, descriptor: JSON.stringify(descriptor), files_json: JSON.stringify(validated.files) });
    return descriptor;
  }

  /**
   * Resolve the run's extension set against the current library revision. The
   * authority is the revision itself, saved only by an administrator; no
   * selecting administrator is needed. With `validateResources`, endpoint DNS
   * and catalog digests of the resolved servers are checked.
   */
  async resolveLaunch(context: ExtensionLaunchContext, validateResources = true): Promise<PreparedExtensionLaunch> {
    if (!agentRuntimeSupportsExtensions(context.runtime, context.cliVersion)) throw new ExtensionError(400, unsupportedExtensionRuntimeMessage());
    const { snapshot, set } = await this.resolveCurrent(resolutionContext(context));
    if (validateResources) {
      for (const server of set.servers) {
        if (server.kind === 'catalog') await this.catalog.resolve(server.catalogId, server.digest, server.tools, server.capability);
        else if (server.kind === 'https') await resolveExtensionEndpoint(server.url);
      }
    }
    return { snapshot, set };
  }
  /**
   * Names of the library items that would apply automatically to an issue task
   * for this repository and agent, for the New Task form. Read-only and
   * available to task creators: names and capabilities only, never URLs,
   * credentials or limits. Write servers are listed; they apply only with the
   * submission's write opt-in.
   */
  async taskPreview(context: { repository: string; agentAlias: string; runtime: string; cliVersion?: string | null; executionRuntime?: string; networkMode?: 'open' | 'restricted' }): Promise<TaskExtensionsPreview> {
    const { snapshot, set } = await this.resolveCurrent({ repository: context.repository, agentAlias: context.agentAlias, runtime: context.runtime, cliVersion: context.cliVersion });
    // A runtime without support names the agent on the form, when items would otherwise apply.
    if (!agentRuntimeSupportsExtensions(context.runtime, context.cliVersion)) return { qualified: false, revision: snapshot.revision, servers: [], skills: [], ...(set.skipped.some(item => item.reason === 'runtime') ? { unsupported: { agentAlias: context.agentAlias, runtime: context.runtime } } : {}) };
    const { previewRuntimeExtensions } = await import('../agents/runtime/agentExecutionCapabilities.js');
    return previewRuntimeExtensions(set, snapshot.revision, context, this.catalog);
  }
  /**
   * The library set of a run whose runtime cannot receive extensions: every
   * item that would otherwise apply is reported as skipped for `runtime`, so
   * the task's resolution event shows it. Never grants anything.
   */
  async resolveUnsupportedRuntime(context: ExtensionLaunchContext): Promise<{ snapshot: ExtensionLibraryRevision; set: ResolvedExtensionSet }> {
    const { snapshot, set } = await this.resolveCurrent(resolutionContext(context)); return { snapshot, set: { ...set, servers: [], skills: [] } };
  }
  private async resolveCurrent(context: ExtensionResolutionContext) {
    const { snapshot } = await this.head();
    const additional = context.additional && { ...context.additional, skills: currentSkillIds(context.additional.skills ?? [], snapshot) };
    const available = await this.availablePluginIds([...snapshot.servers, ...snapshot.skills]);
    const applyRegistry = <T extends ExtensionLibraryServer | ExtensionLibrarySkill>(item: T): T => (
      item.managedBy?.active && available && !available.has(item.managedBy.plugin)
        ? { ...item, enabled: false, managedBy: { ...item.managedBy, active: false } }
        : item
    );
    // A view for resolution only. Keep the saved revision (and its installed
    // versions, grants, credentials and explicit references) exactly as it is.
    const view = available ? { ...snapshot, servers: snapshot.servers.map(applyRegistry), skills: snapshot.skills.map(applyRegistry) } : snapshot;
    return { snapshot, set: resolveExtensionSet(await withOAuthStates(this.database, await this.withCurrentCatalogSecrets(view)), { ...context, additional }) };
  }
  private async availablePluginIds(items: readonly (ExtensionLibraryServer | ExtensionLibrarySkill)[]): Promise<Set<string> | undefined> {
    if (!items.some(item => item.managedBy?.active)) return undefined;
    const manifests = await this.pluginCatalogSnapshot();
    return manifests && new Set(manifests.map(manifest => manifest.id));
  }
  /** Explicitly added skill ids, following bundles a sync replaced to the current library's. */
  async currentSkills(skills: string[]): Promise<string[]> {
    return skills.length ? currentSkillIds(skills, (await this.head()).snapshot) : skills;
  }
  /**
   * The library view resolution uses: catalog credential availability is read
   * from the operator environment now, since the saved status may be stale. A
   * catalog server whose entry is unavailable or changed gets no status, so it
   * is not skipped and its use still refuses on identity, as before.
   */
  private async withCurrentCatalogSecrets(snapshot: ExtensionLibraryRevision): Promise<ExtensionLibraryRevision> {
    const catalogServers = snapshot.servers.filter(s => s.kind === 'catalog').filter(s => s.enabled);
    if (!catalogServers.length) return snapshot;
    const catalog = this.catalog;
    // An unavailable catalog refuses when an item is used.
    const entries = await catalog.entries().catch(() => []);
    const secrets = { ...snapshot.secrets };
    for (const server of catalogServers) {
      const entry = entries.find(e => e.id === server.catalogId && operatorCatalogDigest(e) === server.digest);
      if (!entry) { delete secrets[server.name]; continue; }
      const values = Object.values(catalog.secrets(entry));
      secrets[server.name] = { count: values.length, configured: values.every(Boolean) };
    }
    return { ...snapshot, secrets };
  }
  /**
   * The prepared items must be unchanged, still enabled, still within their
   * limits and hold the same credentials in the current revision. Edits to
   * other items, or additions, do not affect this launch.
   */
  async assertPreparedLaunch(prepared: PreparedExtensionLaunch, context: ExtensionLaunchContext, database: Knex = this.database): Promise<number> {
    const head = await this.head(database);
    const preparedItems = [...prepared.set.servers, ...prepared.set.skills.map(withoutBundle)];
    // Registry changes need not change the stored revision. Recheck even when
    // the revision did not move, before the launch grant can become active.
    const available = await this.availablePluginIds(preparedItems);
    if (available && preparedItems.some(item => item.managedBy && !available.has(item.managedBy.plugin))) {
      throw new ExtensionError(409, 'A plugin is no longer available for launch');
    }
    if (head.snapshot.revision === prepared.snapshot.revision) return head.snapshot.revision;
    const changed = () => new ExtensionError(409, 'Extension library changed before launch');
    const ctx = resolutionContext(context); const view = await this.withCurrentCatalogSecrets(head.snapshot);
    for (const item of preparedItems) {
      const current = 'kind' in item ? head.snapshot.servers.find(s => s.name === item.name) : head.snapshot.skills.find(s => s.bundleId === item.bundleId);
      if (!current || !sameJson(current, item) || extensionItemSkipReason(view, current, ctx)) throw changed();
    }
    for (const skill of prepared.set.skills) if (!sameJson(head.snapshot.skillBundles.find(b => b.id === skill.bundleId), skill.bundle)) throw changed();
    const bearer = [...bearerServers(prepared.set.servers).map(s => s.name), ...packageSecretServers(prepared.set.servers).flatMap(packageSecretKeys)];
    const preparedRow = bearer.length ? await this.revisionRow(prepared.snapshot.instanceId, prepared.snapshot.revision, database) : undefined;
    // The same sealed bytes of the same sealing revision hold the same
    // credentials, as after a toggle; only re-sealed ones are decrypted to compare.
    if (preparedRow && carriedSecrets(preparedRow) !== carriedSecrets(head)) {
      const before = this.unseal(preparedRow); const after = this.unseal(head);
      if (bearer.some(key => before[key] !== after[key])) throw changed();
    }
    return head.snapshot.revision;
  }
  async activateGrant(token: string, prepared: PreparedExtensionLaunch, context: ExtensionLaunchContext): Promise<void> {
    await this.database.transaction(async trx => {
      const seen = await this.assertPreparedLaunch(prepared, context, trx);
      // A conditional write is the launch linearization point. A disable,
      // removal or rotation that wins first blocks this launch. Later edits
      // apply to later launches and cannot mutate the now-running snapshot.
      const fenced = await trx('extension_library').where({ instance_id: prepared.snapshot.instanceId, revision: seen }).update({ revision: seen });
      if (!fenced) throw new ExtensionError(409, 'Extension library changed before launch');
      // Repeated launches for this same run token retain their snapshot and
      // still recheck the library; helper containers never reach here.
      const claimed = await trx('extension_run_grants').where({ token_hash: extensionTokenHash(token), revision: prepared.snapshot.revision }).whereNull('profile_id').where('expires_at', '>', Date.now()).update({ active: true });
      if (!claimed) throw new ExtensionError(409, 'Extension launch grant unavailable');
    });
  }
   
  /** Secret variable values of the prepared package servers by server and variable; they reach the container through environment names only. */
  async packageSecrets(prepared: PreparedExtensionLaunch): Promise<Record<string, Record<string, string>>> {
    const servers = packageSecretServers(prepared.set.servers);
    return servers.length ? packageSecretValues(servers, this.unseal(await this.revisionRow(prepared.snapshot.instanceId, prepared.snapshot.revision))) : {};
  }
  // eslint-disable-next-line max-params -- grant inputs mirror the launch record
  async createGrant(prepared: PreparedExtensionLaunch, taskId: string, network: ExtensionGrantNetwork = { mode: 'open', allow: [], instanceAllow: [] }, allowWrite = false, source: 'auto' | 'additional' | 'mixed' = 'auto'): Promise<string> {
    const token = randomBytes(32).toString('base64url');
    await this.database('extension_run_grants').where('expires_at', '<=', Date.now()).delete();
    // The revision's audit actor is provenance only.
    await this.database('extension_run_grants').insert({
      token_hash: extensionTokenHash(token), profile_id: null, revision: prepared.snapshot.revision, actor: prepared.snapshot.auditActor || 'library', task_id: taskId,
      network_policy: JSON.stringify(network), allow_write: allowWrite === true, expires_at: Date.now() + 12 * 60 * 60 * 1000,
      selection: JSON.stringify({ servers: prepared.set.servers.map(s => s.name), skills: prepared.set.skills.map(s => s.bundleId), source }),
    });
    return token;
  }

  async recordGatewayNetwork(token: string, host: string, allowed: boolean): Promise<void> {
    await this.database.transaction(async trx => {
      const key = { token_hash: extensionTokenHash(token) };
      const row = await trx('extension_run_grants').where(key).first();
      if (!row) throw new ExtensionError(401, 'Extension grant unavailable');
      const events = JSON.parse(row.network_events ?? '[]') as unknown[];
      if (events.length < EXTENSION_LIMITS.calls * 2) events.push({ host, allowed });
      await trx('extension_run_grants').where(key).update({ network_events: JSON.stringify(events), network_denials: Number(row.network_denials) + (allowed ? 0 : 1) });
    });
  }
  async retainGatewayTelemetry(token: string): Promise<void> {
    const row = await this.database('extension_run_grants').where({ token_hash: extensionTokenHash(token) }).first();
    if (!row || !await this.database.schema.hasTable('task_history')) return;
    if (!await this.database('tasks').where({ task_id: row.task_id }).first()) return;
    // Persist decisions and accounting, never the operator's allowlists or addresses.
    const network = { mode: (JSON.parse(row.network_policy) as ExtensionGrantNetwork).mode };
    const resolutions = (JSON.parse(row.network_events) as { host: string; allowed: boolean }[]).map(({ host, allowed }) => ({
      allowed,
      ...(/^catalog:[a-z][a-z0-9_-]{0,63}@[0-9a-f]{64}$/.test(host) ? { host } : {}),
    }));
    await this.appendTaskHistoryEvent(row.task_id, 'Extension MCP network accounting', {
      event: 'network.extensions', network, calls: row.calls, responseBytes: row.bytes, requestBytes: row.request_bytes, denied: row.network_denials, resolutions,
    });
  }
  /** Record which library items a run launched with and which it skipped. Never fails the run. */
  async recordResolution(taskId: string, event: ExtensionResolutionEvent): Promise<void> {
    if (!await this.database.schema.hasTable('task_history') || !await this.database('tasks').where({ task_id: taskId }).first()) return;
    await this.appendTaskHistoryEvent(taskId, extensionResolutionReason(event), event);
  }
  /** Informational events repeat the durable state; they are not lifecycle transitions. */
  private async appendTaskHistoryEvent(taskId: string, reason: string, metadata: object): Promise<void> {
    // Lifecycle readers use insertion order, not timestamps: a recovered
    // settlement may have an older timestamp. Read the state and append in
    // one SQLite statement so an intervening cancellation cannot be overwritten.
    // Preserve the history-less task fallback and skip a concurrently removed task.
    await this.database.raw(`INSERT INTO task_history (task_id, state, timestamp, reason, metadata)
      SELECT t.task_id, COALESCE((SELECT h.state FROM task_history h WHERE h.task_id = t.task_id
        ORDER BY h.history_id DESC LIMIT 1), 'processing'), ?, ?, ?
      FROM tasks t WHERE t.task_id = ?`, [new Date().toISOString(), reason, JSON.stringify(metadata), taskId]);
  }
  async finishGatewayCall(token: string, bytes: number): Promise<void> {
    try {
      await this.database('extension_run_grants').where({ token_hash: extensionTokenHash(token) }).where('connections', '>', 0).decrement({ connections: 1, bytes: Math.max(0, EXTENSION_LIMITS.responseBytes - bytes) });
    } catch {
      // Failed bookkeeping retains the full byte/connection reservation, so it
      // cannot grant extra capacity or replace the upstream result or failure.
      logger.warn('Could not release extension gateway reservation; reserved budget retained');
    }
  }
   
  async grantSnapshot(token: string): Promise<GrantSnapshot> {
    if (!/^[A-Za-z0-9_-]{43}$/.test(token)) throw new ExtensionError(401, 'Extension grant unavailable');
    // Each request reserves a full response budget; concurrency cannot overspend.
    const hash = extensionTokenHash(token);
    const changed = await this.database('extension_run_grants').where({ token_hash: hash, active: true }).where('connections', '<', 4).where('expires_at', '>', Date.now()).where('calls', '<', EXTENSION_LIMITS.calls).where('bytes', '<=', EXTENSION_LIMITS.egressBytes - EXTENSION_LIMITS.responseBytes).increment({ calls: 1, bytes: EXTENSION_LIMITS.responseBytes, connections: 1 });
    if (!changed) throw new ExtensionError(401, 'Extension grant expired or exhausted');
    try {
      const grant = await this.database('extension_run_grants').where({ token_hash: hash }).first();
      if (!grant) throw new ExtensionError(401, 'Extension grant unavailable');
      if (!grant.network_policy) throw new ExtensionError(401, 'Extension network policy unavailable');
      const instanceId = await this.instanceId(); const revision = Number(grant.revision);
      const base = { network: JSON.parse(grant.network_policy) as ExtensionGrantNetwork, taskId: grant.task_id as string, allowWrite: Boolean(grant.allow_write) };
      // Running snapshots survive library edits, disabling and removal. Credentials never leave Core.
      if (grant.profile_id) {
        // A task launched before the upgrade keeps its profile snapshot.
        const row = await this.database('extension_profile_revisions').where({ profile_id: grant.profile_id, revision }).first();
        if (!row) throw new ExtensionError(401, 'Extension grant unavailable');
        const snapshot = JSON.parse(row.snapshot) as LegacyExtensionProfileRevision;
        const expected = { instanceId, profileId: grant.profile_id as string, revision };
        if (snapshot.version !== 1 || snapshot.instanceId !== expected.instanceId || snapshot.profileId !== expected.profileId || snapshot.revision !== expected.revision) throw new ExtensionError(401, 'Extension revision identity mismatch');
        const servers = snapshot.mcpServers.filter(s => s.enabled).map(s => ({ ...s, repositories: [], agents: [], autoApply: false }) as ExtensionLibraryServer);
        return { ...base, snapshot: { instanceId, revision, servers, skillBundles: snapshot.skillBundles }, secrets: row.secrets_encrypted === '' ? {} : unsealExtensionSecrets(row.secrets_encrypted, legacyIdentity(expected), this.environment) };
      }
      const row = await this.database('extension_library_revisions').where({ instance_id: instanceId, revision }).first();
      if (!row || !grant.selection) throw new ExtensionError(401, 'Extension grant unavailable');
      const snapshot = JSON.parse(row.snapshot) as ExtensionLibraryRevision;
      if (snapshot.version !== EXTENSION_LIBRARY_VERSION || snapshot.instanceId !== instanceId || snapshot.revision !== revision) throw new ExtensionError(401, 'Extension revision identity mismatch');
      const selection = JSON.parse(grant.selection) as { servers: string[]; skills: string[] };
      // Only the servers resolved for this run are reachable through its grant.
      const servers = snapshot.servers.filter(s => selection.servers.includes(s.name));
      return { ...base, snapshot: { instanceId, revision, servers, skillBundles: snapshot.skillBundles.filter(b => selection.skills.includes(b.id)) }, secrets: unsealLibrarySecrets(row.secrets_encrypted, instanceId, revision, this.environment) };
    } catch (error) {
      // The reservation belongs to this call even if snapshot loading fails.
      // Keep the failed-call byte charge but release its connection slot.
      await this.finishGatewayCall(token, EXTENSION_LIMITS.responseBytes);
      throw error;
    }
  }
}
/** @deprecated Extension profiles were replaced by the library; use ExtensionLibraryStore. */
export { ExtensionLibraryStore as ExtensionProfileStore };
