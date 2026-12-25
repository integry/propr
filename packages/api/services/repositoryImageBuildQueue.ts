import { createHash, randomUUID, verify } from 'node:crypto';
import type { Knex } from 'knex';
import { getConfigWithClient } from '@propr/core';
import { resolveDurableInstanceAuthorization } from '../authorization.js';
import { enabledImageMonitor, ImageSourceError, type ImageMonitor, type inspectImageSource } from './repositoryImageSource.js';
import { assertApprovedArtifactSource, canonicalControllerKey, verifyArtifactObjectProof, verifyArtifactReceipt } from './repositoryImageArtifactReceipt.js';
import type { TrustConfig } from './repositoryImageArtifactSchemas.js';
import { proveQueuedImageSource } from './repositoryImageBuildSourceProof.js';
import { CONTROLLER_PATH, type ControllerEnvelope } from './repositoryImageBuildSchemas.js';

type Candidate = Awaited<ReturnType<typeof inspectImageSource>>;
const table = 'repository_image_build_requests';
const nonces = 'repository_image_controller_nonces';
const requestTtl = 60 * 60_000;
const claimTtl = 2 * 60_000;
const buildTtl = 30 * 60_000;
const skew = 2 * 60_000;
const maxActive = 64;
const maxNonces = 2048;

interface Binding {
  approved: Candidate;
  monitorName: string;
  configuredBranch: string | null;
  sourceGeneration: number;
  artifactGeneration: number;
  trust: Omit<TrustConfig, 'publicKey'>;
  fingerprint: string;
}
interface Row {
  sequence?: number; build_id: string; monitored_id: string; actor_id: string; active_monitor: string | null;
  state: 'queued' | 'claimed' | 'acked' | 'completed' | 'failed' | 'cancelled' | 'expired';
  created_ms: number; deadline_ms: number; lease_id: string | null;
  binding: string; recipe_base64: string | null; receipt: string | null;
}
function conflict(): never { throw new ImageSourceError(409, 'Build request is stale, invalid or no longer active.'); }
function unavailable(): never { throw new ImageSourceError(503, 'Trusted repository image controller unavailable.'); }
function trustBinding(config: TrustConfig | undefined) {
  if (!config) return unavailable();
  const { publicKey, ...policy } = config;
  const key = canonicalControllerKey(publicKey);
  if (!key) return unavailable();
  return { trust: policy, fingerprint: createHash('sha256').update(key.export({ type: 'spki', format: 'der' })).digest('hex') };
}
function sorted(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sorted);
  if (value !== null && typeof value === 'object') return Object.fromEntries(
    Object.entries(value).sort(([a],[b]) => a < b ? -1 : a > b ? 1 : 0).map(([k,v]) => [k, sorted(v)]));
  return value;
}
function canonical(value: unknown): string { return JSON.stringify(sorted(value)); }
export function canonicalControllerCommand(input: Omit<ControllerEnvelope, 'signature'>): Buffer {
  return Buffer.from(canonical(['propr/repository-image-controller-command/v1', 'POST', CONTROLLER_PATH,
    input.instanceScope, input.nonce, input.sentAtMs, input.command]), 'utf8');
}
function authenticate(input: ControllerEnvelope, config: TrustConfig | undefined, now: number) {
  const identity = trustBinding(config);
  const bytes = Buffer.from(input.signature, 'base64');
  if (identity.trust.instanceScope !== input.instanceScope || Math.abs(now - input.sentAtMs) > skew ||
      bytes.length !== 64 || bytes.toString('base64') !== input.signature ||
      !verify(null, canonicalControllerCommand(input), canonicalControllerKey(config!.publicKey)!, bytes)) {
    throw new ImageSourceError(403, 'Invalid controller command authentication.');
  }
  return identity;
}
function status(row: Row) {
  return { buildId: row.build_id, state: row.state, createdAtMs: row.created_ms, deadlineAtMs: row.deadline_ms,
    authorizesBuildOrLaunch: false as const };
}
async function terminal(cx: Knex, row: Row, state: 'completed' | 'failed' | 'cancelled' | 'expired', receipt?: string) {
  const changed = await cx<Row>(table).where({ build_id: row.build_id, state: row.state, lease_id: row.lease_id })
    .update({ state, active_monitor: null, recipe_base64: null, lease_id: null, ...(receipt === undefined ? {} : { receipt }) });
  if (changed !== 1) return conflict();
}
async function expire(cx: Knex, now: number) {
  await cx<Row>(table).whereNotNull('active_monitor').where('deadline_ms', '<=', now)
    .update({ state: 'expired', active_monitor: null, recipe_base64: null, lease_id: null });
}
async function latest(cx: Knex, ledger: string, id: string) {
  return cx(ledger).where({ monitored_id: id }).orderBy('generation', 'desc').first();
}
async function approvedSource(cx: Knex, id: string, sourceGeneration: number, artifactGeneration: number) {
  const source = await latest(cx, 'repository_image_source_decisions', id);
  const artifact = await latest(cx, 'repository_image_artifact_decisions', id);
  if (source?.action !== 'approve' || source.generation !== sourceGeneration || !source.provenance ||
      (artifact?.generation ?? 0) !== artifactGeneration) return conflict();
  return JSON.parse(source.provenance) as Candidate;
}
function sameRecipe(bytes: Buffer, source: Candidate) {
  return bytes.length > 0 && bytes.length <= 64 * 1024 && createHash('sha256').update(bytes).digest('hex') === source.sourceDigest;
}
async function validBinding(cx: Knex, row: Row, config: TrustConfig | undefined) {
  const b: Binding = JSON.parse(row.binding);
  const identity = trustBinding(config);
  if (identity.fingerprint !== b.fingerprint || canonical(identity.trust) !== canonical(b.trust)) return conflict();
  const actor = await resolveDurableInstanceAuthorization(row.actor_id, cx);
  if (actor.role !== 'admin' || !actor.permissions.includes('instance.manage_runtime')) return conflict();
  const monitor = enabledImageMonitor(await getConfigWithClient<ImageMonitor[]>('repos_to_monitor', [], cx, true), row.monitored_id);
  if (monitor.name !== b.monitorName || (monitor.baseBranch ?? null) !== b.configuredBranch) return conflict();
  const approved = await approvedSource(cx, row.monitored_id, b.sourceGeneration, b.artifactGeneration);
  if (canonical(approved) !== canonical(b.approved)) return conflict();
  return b;
}
export async function queueImageBuild(cx: Knex, options: { monitor: ImageMonitor; actor: string; source: Candidate; recipe: Buffer;
  sourceGeneration: number; artifactGeneration: number; config: TrustConfig | undefined; now: number }) {
  const { monitor, actor, source, recipe, sourceGeneration, artifactGeneration, config, now } = options;
  const approved = await approvedSource(cx, monitor.id, sourceGeneration, artifactGeneration);
  if (approved.sourceKey !== source.sourceKey || approved.sourceDigest !== source.sourceDigest || !sameRecipe(recipe, approved)) return conflict();
  const binding: Binding = { approved, monitorName: monitor.name, configuredBranch: monitor.baseBranch ?? null,
    sourceGeneration, artifactGeneration, ...trustBinding(config) };
  await expire(cx, now);
  const existing = await cx<Row>(table).where({ active_monitor: monitor.id }).first();
  if (existing) {
    if (canonical(JSON.parse(existing.binding)) === canonical(binding) && existing.actor_id === actor) return status(existing);
    return conflict();
  }
  const active = await cx<Row>(table).whereNotNull('active_monitor').count({ count: '*' }).first();
  if (Number(active?.count) >= maxActive) throw new ImageSourceError(429, 'Build queue capacity reached.');
  const row: Row = { build_id: randomUUID(), monitored_id: monitor.id, active_monitor: monitor.id, actor_id: actor,
    state: 'queued', created_ms: now, deadline_ms: now + requestTtl, lease_id: null,
    binding: JSON.stringify(binding), recipe_base64: recipe.toString('base64'), receipt: null };
  await cx<Row>(table).insert(row);
  return status(row);
}
export async function listImageBuild(cx: Knex, monitoredId: string, now: number) {
  await expire(cx, now);
  const row = await cx<Row>(table).where({ monitored_id: monitoredId }).orderBy('sequence','desc').first();
  return row ? status(row) : null;
}
export async function cancelImageBuild(cx: Knex, monitoredId: string, buildId: string, now: number) {
  await expire(cx, now);
  const row = await cx<Row>(table).where({ monitored_id: monitoredId, build_id: buildId }).whereNotNull('active_monitor').first();
  if (!row) return conflict();
  await terminal(cx, row, 'cancelled');
  return status({ ...row, state: 'cancelled' });
}
async function consumeNonce(cx: Knex, input: ControllerEnvelope, now: number) {
  await cx(nonces).where('expires_ms', '<', now).delete();
  const count = await cx(nonces).count({ count: '*' }).first();
  if (Number(count?.count) >= maxNonces) throw new ImageSourceError(429, 'Controller replay budget exhausted.');
  const rows = await cx(nonces).insert({ instance_scope: input.instanceScope, nonce: input.nonce,
    expires_ms: input.sentAtMs + skew }).onConflict(['instance_scope', 'nonce']).ignore().returning('nonce');
  if (rows.length !== 1) throw new ImageSourceError(409, 'Controller command nonce already consumed.');
}
type Selected = { row: Row; binding: Binding };
async function selectClaim(cx: Knex, config: TrustConfig | undefined): Promise<Selected | null> {
  const rows = await cx<Row>(table).where({ state: 'queued' }).orderBy('sequence').limit(maxActive);
  for (const row of rows) {
    try { return { row, binding: await validBinding(cx, row, config) }; }
    catch (e) {
      if (!(e instanceof ImageSourceError) || e.status !== 409) throw e;
      await terminal(cx, row, 'cancelled');
    }
  }
  return null;
}
async function claimBuild(cx: Knex, row: Row, b: Binding, now: number) {
  const recipe = Buffer.from(row.recipe_base64 ?? '', 'base64');
  if (!sameRecipe(recipe, b.approved) || recipe.toString('base64') !== row.recipe_base64) return conflict();
  const leaseId = randomUUID();
  const deadline = Math.min(row.deadline_ms, now + claimTtl);
  const changed = await cx<Row>(table).where({ build_id: row.build_id, state: 'queued', lease_id: null })
    .update({ state: 'claimed', lease_id: leaseId, deadline_ms: deadline });
  if (changed !== 1) return conflict();
  return { build: { buildId: row.build_id, leaseId, ackDeadlineMs: deadline, binding: b, recipeBase64: recipe.toString('base64') } };
}
function expectedState(row: Row, command: ControllerEnvelope['command']) {
  return (command.action === 'claim' && row.state === 'queued') ||
    (command.action === 'ack' && row.state === 'claimed') ||
    (command.action === 'fail' && ['claimed','acked'].includes(row.state)) ||
    (command.action === 'complete' && row.state === 'acked');
}
async function advanceSelection(cx: Knex, row: Row, b: Binding, options: { trust: TrustConfig | undefined; command: ControllerEnvelope['command']; now: number }) {
  const { trust, command, now } = options;
  if (command.action === 'claim') return claimBuild(cx, row, b, now);
  if (command.action === 'ack') {
    const deadline = Math.min(row.created_ms + requestTtl, now + buildTtl);
    const changed = await cx<Row>(table).where({ build_id: row.build_id, state: 'claimed', lease_id: row.lease_id })
      .update({ state: 'acked', deadline_ms: deadline, recipe_base64: null });
    if (changed !== 1) return conflict();
    return { buildId: row.build_id, state: 'acked', deadlineAtMs: deadline };
  }
  if (command.action === 'fail') {
    await terminal(cx, row, 'failed'); return status({ ...row, state: 'failed' });
  }
  if (verifyArtifactReceipt(command.receipt, trust) !== b.fingerprint) return conflict();
  verifyArtifactObjectProof(command.receipt.payload, command.proof);
  assertApprovedArtifactSource(command.receipt.payload, b.approved, b.approved, { source: b.sourceGeneration, artifact: b.artifactGeneration });
  await terminal(cx, row, 'completed', JSON.stringify(command.receipt));
  return status({ ...row, state: 'completed' });
}
export async function applyControllerCommand(database: Knex, input: ControllerEnvelope, options: {
  loadTrust: () => TrustConfig | undefined; clock?: () => number; proveSource?: typeof proveQueuedImageSource;
}) {
  const { loadTrust, clock = Date.now, proveSource = proveQueuedImageSource } = options;
  const first = authenticate(input, loadTrust(), clock());
  const command = input.command;
  // Commit a valid signature's nonce independently of logical state selection. Even
  // a correctly signed but out-of-order command must never become usable on replay
  // after its prerequisite ACK, claim, or other state transition finally arrives.
  await database.transaction(async cx => {
    const now = clock();
    if (canonical(first) !== canonical(authenticate(input, loadTrust(), now))) return conflict();
    await consumeNonce(cx, input, now);
  });
  const selected: Selected | null = await database.transaction(async cx => {
    const now = clock();
    const trust = loadTrust();
    if (canonical(first) !== canonical(authenticate(input, trust, now))) return conflict();
    await expire(cx, now);
    if (command.action === 'claim') return selectClaim(cx, trust);
    const row = await cx<Row>(table).where({ build_id: command.buildId, lease_id: command.leaseId }).whereNotNull('active_monitor').first();
    if (!row || row.deadline_ms <= now || !expectedState(row, command)) return conflict();
    return { row, binding: await validBinding(cx, row, trust) };
  });
  if (!selected) return { build: null };
  const b = selected.binding;
  if (command.action !== 'fail') {
    try {
      await proveSource(selected.row.actor_id, { id: selected.row.monitored_id, name: b.monitorName,
        baseBranch: b.configuredBranch ?? undefined, enabled: true }, b.approved);
    } catch {
      await database.transaction(async cx => {
        const row = await cx<Row>(table).where({ build_id: selected.row.build_id,
          state: selected.row.state, lease_id: selected.row.lease_id }).first();
        if (row && row.binding === selected.row.binding) await terminal(cx, row, 'cancelled');
      });
      return conflict();
    }
  }
  // Another connection may have claimed, revoked, demoted, expired or changed trust during proof.
  // Recheck the exact selected generation, lease and state in the transaction that emits bytes/ACKs/records output.
  return database.transaction(async cx => {
    const now = clock();
    const trust = loadTrust();
    if (canonical(first) !== canonical(authenticate(input, trust, now))) return conflict();
    const row = await cx<Row>(table).where({ build_id: selected.row.build_id, state: selected.row.state,
      lease_id: selected.row.lease_id }).whereNotNull('active_monitor').first();
    if (!row || row.binding !== selected.row.binding || row.deadline_ms <= now || !expectedState(row, command)) return conflict();
    const current = await validBinding(cx, row, trust);
    return advanceSelection(cx, row, current, { trust, command, now });
  });
}

/** Return a completed signed receipt only under still-valid approval/monitor/controller scope.
 * The controller supplies the bounded manifest/config proof separately to the administrator. */
export async function readImageBuildReceipt(cx: Knex, options: { monitoredId: string; buildId: string; source: Candidate; trust: TrustConfig | undefined }) {
  const { monitoredId, buildId, source, trust } = options;
  // Current means the newest durable request, not the newest successful one.
  // A newer attempt permanently supersedes earlier outputs even if it later
  // fails, expires or is cancelled. Never fall back to another artifact.
  const row = await cx<Row>(table).where({ monitored_id: monitoredId }).orderBy('sequence', 'desc').first();
  if (!row?.receipt || row.build_id !== buildId || row.state !== 'completed') return conflict();
  const b = await validBinding(cx, row, trust);
  if (source.sourceKey !== b.approved.sourceKey || source.sourceDigest !== b.approved.sourceDigest) return conflict();
  const receipt = JSON.parse(row.receipt);
  if (verifyArtifactReceipt(receipt, trust) !== b.fingerprint) return conflict();
  assertApprovedArtifactSource(receipt.payload, b.approved, source, { source: b.sourceGeneration, artifact: b.artifactGeneration });
  return receipt;
}

/** Handoff enrollment is permanent for the exact monitored entry: even cancelled/expired
 * rows are tombstones. An out-of-band receipt cannot bypass the queue after enrollment. */
export async function assertBuildReceiptAcceptance(cx: Knex, options: {
  monitoredId: string; buildId?: string; source: Candidate; trust: TrustConfig | undefined; receipt: unknown;
}) {
  const { monitoredId, buildId, source, trust, receipt } = options;
  const history = await cx<Row>(table).where({ monitored_id: monitoredId }).first('build_id');
  if (!history && buildId === undefined) return; // Explicit earlier pre-prepared trust workflow.
  if (!buildId) return conflict();
  const completed = await readImageBuildReceipt(cx, { monitoredId, buildId, source, trust });
  if (canonical(completed) !== canonical(receipt)) return conflict();
}
