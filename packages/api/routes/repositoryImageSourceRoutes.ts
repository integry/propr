import { buildAdminInput } from '../services/repositoryImageBuildSchemas.js';
import { assertBuildReceiptAcceptance, cancelImageBuild, listImageBuild, queueImageBuild, readImageBuildReceipt } from '../services/repositoryImageBuildQueue.js';
import { artifactDecisionInput } from '../openapi/routeDocsImageArtifact.js';
import { assertApprovedArtifactSource, readArtifactTrust, verifyArtifactReceipt, verifyArtifactObjectProof } from '../services/repositoryImageArtifactReceipt.js';
import { isTrustedApprovalOrigin } from '../authApprovalOrigin.js';
import type { Request, Response } from 'express';
import type { Knex } from 'knex';
import { db, getConfigWithClient } from '@propr/core';
import { sourceDecisionInput } from '../openapi/routeDocsImageSource.js';
import { resolveDurableInstanceAuthorization } from '../authorization.js';
import { proveImageSourceAccess } from '../services/repositoryImageSourceAccess.js';
import { enabledImageMonitor, ImageSourceError, inspectImageSource, sameImageRepository, type ImageMonitor } from '../services/repositoryImageSource.js';

const ledger = 'repository_image_source_decisions';
const artifactLedger = 'repository_image_artifact_decisions';
type Candidate = Awaited<ReturnType<typeof inspectImageSource>>;
type Row = { monitored_id: string; generation: number; action: 'approve' | 'revoke'; actor_id: string; recorded_at: string; provenance: string | null };
async function latest(cx: Knex, id: string) {
  return cx<Row>(ledger).where({ monitored_id: id }).orderBy('generation', 'desc').first();
}
type ArtifactRow = Omit<Row, 'action' | 'provenance'> & { action: 'accept' | 'revoke'; source_generation: number | null };
async function latestArtifact(cx: Knex, id: string) {
  return cx<ArtifactRow>(artifactLedger).where({ monitored_id: id }).orderBy('generation', 'desc').first();
}
function artifactStatus(row?: ArtifactRow) {
  return { generation: row?.generation ?? 0, lastDecision: row?.action ?? null,
    actorId: row?.actor_id ?? null, decidedAt: row?.recorded_at ?? null,
    sourceGeneration: row?.source_generation ?? null, authorizesBuildOrLaunch: false as const };
}
async function monitored(cx: Knex, id: string) {
  return enabledImageMonitor(await getConfigWithClient<ImageMonitor[]>('repos_to_monitor', [], cx, true), id);
}
async function requireActor(req: Request, cx: Knex) {
  if (!req.user?.id || req.authenticationMethod !== 'session' || !req.isAuthenticated?.() ||
      req.authorization?.source === 'demo' || !req.authorization?.permissions.includes('instance.manage_runtime')) {
    throw new ImageSourceError(403, 'A runtime administrator browser session is required.');
  }
  const authorization = await resolveDurableInstanceAuthorization(req.user.id, cx);
  if (authorization.role !== 'admin' || !authorization.permissions.includes('instance.manage_runtime')) {
    throw new ImageSourceError(403, 'A stored instance administrator role is required.');
  }
  return req.user.id;
}
function status(row?: Row) {
  return { generation: row?.generation ?? 0, lastDecision: row?.action ?? null, actorId: row?.actor_id ?? null,
    decidedAt: row?.recorded_at ?? null, authorizesBuildOrLaunch: false as const };
}
function entryId(req: Request) {
  const id = req.params.id;
  if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(id)) throw new ImageSourceError(400, 'Invalid monitored repository ID.');
  return id;
}
function fail(res: Response, error: unknown) {
  if (error instanceof ImageSourceError) return res.status(error.status).json({ error: error.message });
  // Do not reflect upstream response data, request details, or repository bytes.
  return res.status(503).json({ error: 'Repository image source verification is unavailable.' });
}
export function createRepositoryImageSourceRoutes({
  frontendUrl = process.env.FRONTEND_URL, database = db, inspect = inspectImageSource, proveAccess = proveImageSourceAccess, loadArtifactTrust = readArtifactTrust, buildNow = Date.now,
} = {}) {
  function origin(req: Request) {
    if ((req.method === 'POST' || req.get('origin') !== undefined) && !isTrustedApprovalOrigin(req.get('origin'), frontendUrl)) {
      throw new ImageSourceError(403, 'Use the configured ProPR frontend origin.');
    }
  }
  async function discover(req: Request, id: string, capture?: (bytes: Buffer) => void) {
    const monitor = await monitored(database, id);
    const userIdentity = await proveAccess(req, monitor.name);
    let source: Candidate;
    try {
      source = await inspect(monitor, userIdentity, undefined, capture);
    } catch (error) {
      // Even absence/error details must not disclose a repo after user authorization changed.
      if (!sameImageRepository(userIdentity, await proveAccess(req, monitor.name))) throw new ImageSourceError(403, 'Exact repository read access could not be verified.');
      throw error;
    }
    const currentAccess = await proveAccess(req, monitor.name);
    if (!sameImageRepository(source, userIdentity) || !sameImageRepository(source, currentAccess)) {
      throw new ImageSourceError(403, 'Exact repository read access could not be verified.');
    }
    return { monitor, source };
  }
  // Re-read local authority and exact config inside the same transaction that records the decision;
  // no DB transaction is held over GitHub I/O. Revoking needs neither network nor a still-enabled monitor.
  async function confirm(cx: Knex, req: Request, id: string, preview?: Awaited<ReturnType<typeof discover>>) {
    const actor = await requireActor(req, cx);
    if (preview) {
      const current = await monitored(cx, id);
      if (current.name !== preview.monitor.name || current.baseBranch !== preview.monitor.baseBranch) {
        throw new ImageSourceError(409, 'Monitored repository configuration changed. Inspect it again.');
      }
    }
    return actor;
  }
  return {
    async readBuildRequest(req: Request, res: Response) {
      res.setHeader('Cache-Control', 'no-store');
      try {
        origin(req);
        const id = entryId(req);
        const build = await database.transaction(async tx => { await requireActor(req, tx); return listImageBuild(tx, id, buildNow()); });
        res.json({ build });
      } catch (e) { fail(res, e); }
    },
    async readBuildReceipt(req: Request, res: Response) {
      res.setHeader('Cache-Control', 'no-store');
      try {
        origin(req);
        await requireActor(req, database);
        const id = entryId(req);
        const buildId = req.params.buildId;
        if (typeof buildId !== 'string' || !/^[0-9a-f-]{36}$/.test(buildId)) throw new ImageSourceError(400, 'Invalid build ID.');
        const preview = await discover(req, id);
        const receipt = await database.transaction(async tx => {
          await confirm(tx, req, id, preview);
          return readImageBuildReceipt(tx, { monitoredId: id, buildId, source: preview.source, trust: loadArtifactTrust() });
        });
        res.json({ receipt, authorizesBuildOrLaunch: false });
      } catch (e) { fail(res, e); }
    },
    async decideBuildRequest(req: Request, res: Response) {
      res.setHeader('Cache-Control', 'no-store');
      try {
        origin(req);
        await requireActor(req, database);
        const id = entryId(req);
        const input = buildAdminInput.safeParse(req.body);
        if (!req.is('application/json') || !input.success) throw new ImageSourceError(400, 'Invalid build request.');
        const command = input.data;
        let recipe: Buffer | undefined;
        if (command.action === 'queue' && !loadArtifactTrust()) throw new ImageSourceError(503, 'Trusted repository image controller unavailable.');
        const preview = command.action === 'queue' ? await discover(req, id, bytes => { recipe = bytes; }) : undefined;
        const build = await database.transaction(async tx => {
          const actor = await confirm(tx, req, id, preview);
          if (command.action === 'cancel') return cancelImageBuild(tx, id, command.buildId, buildNow());
          if (!preview || !recipe || preview.source.sourceKey !== command.sourceKey) throw new ImageSourceError(409, 'Reviewed source changed.');
          return queueImageBuild(tx, { monitor: preview.monitor, actor, source: preview.source, recipe, sourceGeneration: command.sourceGeneration,
            artifactGeneration: command.artifactGeneration, config: loadArtifactTrust(), now: buildNow() });
        });
        res.json({ build });
      } catch (e) { fail(res, e); }
    },
    async readArtifactDecision(req: Request, res: Response) {
      res.setHeader('Cache-Control', 'no-store');
      try {
        origin(req);
        const id = entryId(req);
        const row = await database.transaction(async tx => { await requireActor(req, tx); return latestArtifact(tx, id); });
        res.json(artifactStatus(row));
      } catch (e) { fail(res, e); }
    },
    async decideArtifact(req: Request, res: Response) {
      res.setHeader('Cache-Control', 'no-store');
      try {
        origin(req);
        await requireActor(req, database);
        const id = entryId(req);
        const parsed = artifactDecisionInput.safeParse(req.body);
        if (!req.is('application/json') || !parsed.success) throw new ImageSourceError(400, 'Invalid artifact decision or receipt.');
        const command = parsed.data;
        let fingerprint: string | undefined;
        if (command.action === 'accept') {
          if (command.receipt.payload.artifactManifestDigest !== command.outputManifestDigest ||
              command.receipt.payload.artifactImageId !== command.outputImageId) {
            throw new ImageSourceError(400, 'Explicitly selected output does not match the signed receipt.');
          }
          fingerprint = verifyArtifactReceipt(command.receipt, loadArtifactTrust());
          verifyArtifactObjectProof(command.receipt.payload, command.proof);
        }
        const preview = command.action === 'accept' ? await discover(req, id) : undefined;
        const result = await database.transaction(async tx => {
          const actor = await confirm(tx, req, id, preview);
          const previous = await latestArtifact(tx, id);
          if ((previous?.generation ?? 0) !== command.expectedGeneration) throw new ImageSourceError(409, 'Artifact decision changed. Refresh first.');
          let provenance = {};
          if (command.action === 'accept') {
            if (verifyArtifactReceipt(command.receipt, loadArtifactTrust()) !== fingerprint) throw new ImageSourceError(409, 'Controller trust changed. Retry.');
            const approved = await latest(tx, id);
            if (!preview || approved?.action !== 'approve' || !approved.provenance) throw new ImageSourceError(409, 'No current source approval.');
            assertApprovedArtifactSource(command.receipt.payload, JSON.parse(approved.provenance) as Candidate,
              preview.source, { source: approved.generation, artifact: command.expectedGeneration });
            await assertBuildReceiptAcceptance(tx, { monitoredId: id, buildId: command.buildId, source: preview.source,
              trust: loadArtifactTrust(), receipt: command.receipt });
            provenance = { receipt: JSON.stringify(command.receipt), controller_key_fingerprint: fingerprint,
              source_generation: approved.generation, controller_build_id: command.buildId ?? null };
          }
          const inserted = await tx(artifactLedger).insert({ monitored_id: id, generation: command.expectedGeneration + 1,
            actor_id: actor, action: command.action, ...provenance }).onConflict(['monitored_id', 'generation']).ignore().returning('generation');
          if (inserted.length !== 1) throw new ImageSourceError(409, 'Another artifact decision won. Refresh first.');
          return artifactStatus(await latestArtifact(tx, id));
        });
        res.json(result);
      } catch (e) { fail(res, e); }
    },
    async readImageSource(req: Request, res: Response) {
      res.setHeader('Cache-Control', 'no-store');
      try {
        origin(req);
        await requireActor(req, database);
        const id = entryId(req);
        const preview = await discover(req, id);
        const row = await database.transaction(async tx => { await confirm(tx, req, id, preview); return latest(tx, id); });
        const previous = row?.action === 'approve' && row.provenance ? JSON.parse(row.provenance) as Candidate : null;
        res.json({ ...status(row), source: preview.source, matchesLastSourceApproval: previous?.sourceKey === preview.source.sourceKey });
      } catch (e) { fail(res, e); }
    },
    async readImageSourceDecision(req: Request, res: Response) {
      res.setHeader('Cache-Control', 'no-store');
      try {
        origin(req);
        const id = entryId(req);
        const row = await database.transaction(async tx => { await requireActor(req, tx); return latest(tx, id); });
        res.json(status(row)); // Excludes source/provenance; works even after removal or a GitHub outage.
      } catch (e) { fail(res, e); }
    },
    async decideImageSource(req: Request, res: Response) {
      res.setHeader('Cache-Control', 'no-store');
      try {
        origin(req);
        await requireActor(req, database);
        const id = entryId(req);
        const parsed = sourceDecisionInput.safeParse(req.body);
        if (!req.is('application/json') || !parsed.success) throw new ImageSourceError(400, 'Invalid source decision or generation.');
        const command = parsed.data;
        const preview = command.action === 'approve' ? await discover(req, id) : undefined;
        if (command.action === 'approve' && preview?.source.sourceKey !== command.sourceKey) {
          throw new ImageSourceError(409, 'The inspected source changed. Review the current immutable revision.');
        }
        const result = await database.transaction(async tx => {
          const actor = await confirm(tx, req, id, preview);
          const previous = await latest(tx, id);
          if ((previous?.generation ?? 0) !== command.expectedGeneration) throw new ImageSourceError(409, 'Decision changed. Refresh first.');
          const generation = command.expectedGeneration + 1;
          // Unique (monitor, generation) is the CAS even under concurrent operations on different connections.
          const inserted = await tx(ledger).insert({ monitored_id: id, generation, action: command.action, actor_id: actor,
            provenance: preview ? JSON.stringify(preview.source) : null }).onConflict(['monitored_id', 'generation']).ignore().returning('generation');
          if (inserted.length !== 1) throw new ImageSourceError(409, 'Another decision won. Refresh first.');
          return status(await latest(tx, id));
        });
        res.json(result);
      } catch (e) { fail(res, e); }
    },
  };
}
