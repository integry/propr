import { createHash, timingSafeEqual } from 'node:crypto';
import { McpServer, createMcpHandler } from '@modelcontextprotocol/server';
import { toNodeHandler } from '@modelcontextprotocol/node';
import { DotAgentQueue, RoutedDotQueue, DOT_IMPLEMENTATION_START_ACK_MS, loadMonitoredReposRaw, readDotWorkerConfig } from '@propr/core';
import type { Request, Response } from 'express';
import type { Knex } from 'knex';
import {
  DOT_REVIEW_CLAIM_WINDOW_MS, DOT_AGENT_PLAN_MAX_BYTES, DOT_AGENT_PLAN_MAX_FILES, DOT_AGENT_PLAN_REFINEMENT_MAX_BYTES, DOT_AGENT_MERGE_MAX_FILES, DOT_AGENT_MERGE_MAX_FILE_BYTES,
  DOT_REVIEW_EFFORTS, DOT_REVIEW_MODEL_ID_MAX_LENGTH, DOT_REVIEW_MODEL_ID_PATTERN, DOT_PREVIEW_PNG_MAX_BASE64_LENGTH, DOT_PREVIEW_PNG_MAX_BYTES,
} from '@propr/shared';
import { z } from 'zod';
import { MCP_MAX_REQUEST_BODY_BYTES, type McpConfig } from './config.js';
import { recordDotOAuthLastClaim, recordDotOAuthWorkerPoll, recordDotWorkerPoll, type DotPollRedis } from './dotWorkerPolling.js';
import { authenticateDotOAuthWorker, dotWorkerRepositoryPattern, monitoredDotWorkerRepositories, type DotOAuthProvider } from './dotOAuth.js';
import { dotReviewStrategy, DOT_REVIEW_STRATEGY_HELP } from './dotReviewStrategy.js';
import { DotCheckoutAdmission } from './dotCheckoutAdmission.js';
import { registerDotCheckoutTools } from './dotCheckoutTools.js';

const repository = z.string().max(255).regex(dotWorkerRepositoryPattern).transform(value => value.toLowerCase());
const progress = z.object({
  stage: z.enum(['inspecting', 'editing', 'testing', 'preview', 'reporting']),
  message: z.string().min(1).max(2048),
}).strict();
const result = z.object({
  status: z.enum(['succeeded', 'failed']),
  summary: z.string().min(1).max(16 * 1024),
  patch: z.string().max(128 * 1024).optional(),
  implementationValidation: z.object({
    version: z.literal(1), assignmentId: z.string().regex(/^[a-z0-9_.:-]{1,255}$/iu),
    attempt: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    baseSha: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u), patchSha256: z.string().regex(/^[a-f0-9]{64}$/u),
    checks: z.literal('passed'), selfReview: z.literal('clear'),
  }).strict().optional().describe('Worker-reported checks and final self-review only. Required with a patch for implementationValidation claims. Hash the exact UTF-8 patch string, not its JSON encoding.'),
  planRefinementResult: z.string().min(1).max(DOT_AGENT_PLAN_REFINEMENT_MAX_BYTES).optional()
    .describe('Raw refinement JSON text only for a successful analyze assignment marked planRefinement: true. Keep the summary short and do not repeat the JSON there.'),
  previewImage: z.object({
    pngBase64: z.string().min(1).max(DOT_PREVIEW_PNG_MAX_BASE64_LENGTH).regex(/^[A-Za-z0-9+/]+={0,2}$/),
  }).strict().optional().describe('Optional static PNG only for successful implementation assignments marked previewImageAllowed. Supply raw standard Base64 with a patch. Never send credentials or private data. No path or URL.'),
  reviewExecution: z.object({
    actualModel: z.string().max(DOT_REVIEW_MODEL_ID_MAX_LENGTH).regex(DOT_REVIEW_MODEL_ID_PATTERN).optional()
      .describe('Exact actual primary model ID, only when directly known from this run.'),
    reasoningEffort: z.enum(DOT_REVIEW_EFFORTS).optional()
      .describe('Actual primary reasoning effort, only when directly known from this run.'),
  }).strict().optional().describe('Only on a successful assignment marked prReview: true. Include one or both known fields; omit when unknown. Never report the assigned model or subagent preferences as actual. ProPR displays these values publicly.'),
  mergeResult: z.object({
    snapshotId: z.string().regex(/^[a-f0-9]{64}$/),
    files: z.array(z.object({ path: z.string().min(1).max(255), text: z.string().max(DOT_AGENT_MERGE_MAX_FILE_BYTES) }).strict()).min(1).max(DOT_AGENT_MERGE_MAX_FILES),
  }).strict().optional(),
  planResult: z.object({
    inputDigest: z.string().regex(/^[a-f0-9]{64}$/),
    files: z.array(z.object({ path: z.string().max(64), text: z.string().max(DOT_AGENT_PLAN_MAX_BYTES) }).strict()).max(DOT_AGENT_PLAN_MAX_FILES),
  }).strict().optional(),
}).strict();
const leaseFields = { repository, id: z.string().min(1).max(255), lease: z.string().regex(/^[a-f0-9]{64}$/) };
type Worker = ReturnType<typeof readDotWorkerConfig>[number];
type Queue = Pick<DotAgentQueue, 'claim' | 'heartbeat' | 'progress' | 'complete'> & Partial<Pick<DotAgentQueue, 'claimFrom' | 'supportsScheduledReviews' | 'supportsPreviewImages' | 'supportsImplementationStartAck'>> & Partial<Pick<RoutedDotQueue, 'ownIdentity'>>;
type AuthorizedWork<T> = (queue: Queue, eligible: readonly string[]) => Promise<T>;
type Observation<T> = { kind: 'claim' | 'heartbeat'; accepted: (result: T) => boolean };
type WorkerAccess = <T>(repo: string | undefined, action: AuthorizedWork<T>, observe?: Observation<T>) => Promise<T>;
type Endpoint = Pick<McpConfig, 'instanceId' | 'resource'>;
type WorkerEndpointDeps = { db: Knex; redis: DotPollRedis; endpoint: Endpoint; checkout?: DotCheckoutAdmission };

export function authenticateDotWorker(bearer: string, raw?: string): Worker | undefined {
  if (!/^propr_dot_[a-f0-9]{64}$/.test(bearer)) return;
  const digest = createHash('sha256').update(bearer).digest();
  return readDotWorkerConfig(raw).find(worker => timingSafeEqual(digest, Buffer.from(worker.tokenSha256, 'hex')));
}

function assignmentForWorker(assignment: Awaited<ReturnType<Queue['claim']>>, includeSubagentDefaults?: boolean, includeReviewStrategy?: boolean) {
  if (!assignment) return null;
  const { dotSubagentDefaults, ...original } = assignment;
  return {
    ...original,
    ...(includeSubagentDefaults && dotSubagentDefaults && { dotSubagentDefaults }),
    ...(includeReviewStrategy && assignment.prReview === true && assignment.kind === 'analyze'
      && assignment.baseSha && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(assignment.baseSha)
      && { reviewStrategy: dotReviewStrategy(dotSubagentDefaults) }),
  };
}

// Client guidance; the worker reports its checks, ProPR only verifies their binding.
const EXECUTE_VALIDATION = 'For execute, verify the exact baseSha, run the required checks and self-review the whole final diff against the task before returning a patch. Fix findings, rerun affected checks and review the revised diff until clear within the live lease. Report useful milestones via report_dot_work_progress (editing, testing, reporting), separately renew with heartbeat_dot_work. Never stream raw logs or private reasoning. If required validation is unavailable or still fails, return failed without a patch while the lease is live. ProPR alone publishes. On a compatible foreground claim set includeImplementationValidation:true. If the assignment includes implementationValidation, return its version and attempt, assignmentId (assignment.id), baseSha, patchSha256 (lowercase SHA-256 of exact UTF-8 patch bytes), checks:passed and selfReview:clear in result.implementationValidation. Do not copy a receipt across edits or claims.';

function failure(message: string) {
  return { isError: true as const, content: [{ type: 'text' as const, text: message }] };
}

export function buildDotWorkerServer(
  worker: Worker, queue: Queue, monitored: (repo: string) => Promise<boolean>,
  recordPoll?: (repo: string) => Promise<void>,
) {
  return workerTools(worker.id, async (repo, action, observe) => {
    if (!repo || !worker.repositories.includes(repo) || !await monitored(repo)) throw new WorkerRepositoryDenied();
    const result = await action(queue, [repo]);
    if (observe?.accepted(result)) void recordPoll?.(repo).catch(() => undefined);
    return result;
  });
}

class WorkerRepositoryDenied extends Error {}

async function workerCapabilities(queue: Queue) {
  const [scheduledReviews, previewImages, startAck] = await Promise.all([
    queue.supportsScheduledReviews?.().catch(() => false),
    queue.supportsPreviewImages?.().catch(() => false),
    queue.supportsImplementationStartAck?.().catch(() => false),
  ]);
  if (!scheduledReviews && !previewImages && !startAck) return {};
  return { capabilities: {
    ...(scheduledReviews && { reviewOnlyClaim: true, reviewClaimWindowMs: DOT_REVIEW_CLAIM_WINDOW_MS }),
    ...(startAck && { implementationStartAck: true, implementationStartAckMs: DOT_IMPLEMENTATION_START_ACK_MS }),
    ...(previewImages && { previewImage: true, previewPngMaxBytes: DOT_PREVIEW_PNG_MAX_BYTES }),
  } };
}

function workerTools(holder: string, access: WorkerAccess, workerConnectionId?: string) {
  const oauth = workerConnectionId !== undefined;
  const server = new McpServer({ name: 'propr-dot-worker', version: '1.0.0' });
  async function invoke<T extends object>(repo: string | undefined, action: AuthorizedWork<T>, observe?: Observation<T>) {
    try {
      return { content: [{ type: 'text' as const, text: JSON.stringify(await access(repo, action, observe)) }] };
    } catch (error) {
      // Queue errors may include storage details or task text. Do not send or log them here.
      return failure(error instanceof WorkerRepositoryDenied
        ? 'Repository is not authorized for this worker.' : 'Dot work operation failed.');
    }
  }
  if (oauth) server.registerTool('get_dot_worker_instructions', {
    description: 'Identify this Dot by its ProPR display name and short connection ID, and read worker instructions without claiming or revealing work.',
    inputSchema: z.object({}).strict(), annotations: { readOnlyHint: true, destructiveHint: false },
  }, () => invoke(undefined, async queue => ({
    workerConnectionId, workerIdentity: await queue.ownIdentity?.(),
    ...await workerCapabilities(queue),
    instructions: 'Only act when the operator explicitly starts this worker. For start propr loop, prefer a verified host-saved MCP watch for the confirmed instance and repository; find and reuse one existing watch instead of duplicating it. A supported personal Dot watch uses a 30-minute cadence; never assume host support. Verify and report what was saved and whether it has run. Start with read-only connectivity checks. Scheduled review claims require operator authorization, advertised capabilities.reviewOnlyClaim and a verified capabilities.reviewClaimWindowMs longer than cadence plus margin (at least 10 minutes for a 30-minute cadence). check propr and check propr tasks run once on the already configured repository without changing the watch. Use reviewsOnly:true with the exact repository and both capability flags false only when the server confirms review-only selection before claiming. Otherwise check connectivity only and say the queue was not checked. Do not broaden repository scope. Otherwise offer a bounded foreground check and say what is active. Status separates saved watch, actual connectivity, active foreground, and ProPR Last checked for work (successful OAuth claim only, including empty); never claim to check status. Stop pauses or cancels the confirmed saved watch and stops new foreground claims; an authorized in-flight assignment may finish only while executing with its live lease. For the baseline foreground loop, call claim_dot_work with {"includePlanning": false, "includeMergeConflicts": false}. Omitted OAuth flags default to true; set a flag to true only after verifying that workflow’s exact inputs, any needed checkout or snapshot, and its result. These flags do not exclude execute. Omit repository only for a loop authorized across the grant; supply it for a repository-specific loop. Claim at most one assignment and only with a free execution slot. If implementationStartAck is advertised and the claim schema supports ackImplementationStart, set it for implementation-capable loops. For startRequired:true, when actually starting send inspecting progress with the exact repository, id and lease before its short lease expires; then heartbeat immediately. Do not acknowledge mere receipt or start more work than you can execute. A missed acknowledgment returns the assignment to the queue within its existing task deadline. Use its exact repository, id and lease for bounded progress, heartbeat, checkout and completion. Prefer your already-authorized direct checkout only when you can verify the exact assigned baseSha. If it is unavailable, use list_dot_checkout_files and read_dot_checkout_file for an execute assignment’s pinned UTF-8 checkout, with its repository, id, lease and baseSha. These reads do not test or modify a workspace. Read only the assigned context and stop on lost authorization or lease. To invalidate authorization, revoke this worker in ProPR Connected apps. For execute only, if an assignment marks previewImageAllowed and completion advertises previewImage, a successful text patch may include one optional non-sensitive screenshot as previewImage.pngBase64. Never put media in the patch or summary. Never push, merge, open a pull request, deploy, or copy secrets. ProPR owns all Git publication. ' + DOT_REVIEW_STRATEGY_HELP + ' ' + EXECUTE_VALIDATION,
  })));
  server.registerTool('claim_dot_work', {
    description: oauth
      ? 'Claim one queued assignment across enabled monitored repositories, or from the supplied repository. Supports all workflow steps unless opted out. reviewsOnly selects only explicitly assigned PR reviews. Null means no work.'
      : 'Claim one queued ProPR assignment from the given repository. Opt in via includePlanning for planWorkspace/planResult or includeMergeConflicts for mergeSnapshot/mergeResult. Null means no work.',
    inputSchema: z.object({
      repository: oauth ? repository.optional() : repository, includePlanning: z.boolean().optional(), includeMergeConflicts: z.boolean().optional(),
      reviewsOnly: z.boolean().optional().describe('Select only assignments created by the exact-head PR reviewer, before leasing work.'),
      ackImplementationStart: z.boolean().optional()
        .describe('Opt in only if you report inspecting progress when actually starting an implementation marked startRequired.'),
      includeImplementationValidation: z.boolean().optional().describe('Negotiate a claim-bound validation record for pinned execute patches only. Does not select additional work.'),
      includeReviewStrategy: z.boolean().optional().describe(DOT_REVIEW_STRATEGY_HELP),
      includeSubagentDefaults: z.boolean().optional().describe('Set only if this client handles advisory subagent model and reasoning preferences. The root assignment model is unchanged.'),
    }).strict(),
  }, ({ repository: repo, includePlanning, includeMergeConflicts, includeSubagentDefaults, includeReviewStrategy, includeImplementationValidation, reviewsOnly, ackImplementationStart }) => invoke(repo, async (queue, eligible) => {
    const plan = includePlanning ?? (oauth || undefined);
    const merge = includeMergeConflicts ?? (oauth || undefined);
    const lanes = reviewsOnly ? { reviewsOnly } : includeImplementationValidation || ackImplementationStart
      ? { includePlanning: plan, includeMergeConflicts: merge, includeImplementationValidation, ackImplementationStart } : plan;
    const assignment = repo
      ? await queue.claim(repo, holder, lanes, merge)
      : await queue.claimFrom!(eligible, holder, lanes, merge);
    return { assignment: assignmentForWorker(assignment, includeSubagentDefaults, includeReviewStrategy) };
  }, { kind: 'claim', accepted: () => true })); // an eligible empty claim is real poll evidence
  server.registerTool('heartbeat_dot_work', {
    description: 'Renew a live assignment lease. For startRequired work, first report inspecting when starting. Null means no renewal; stop if the lease is lost.',
    inputSchema: z.object(leaseFields).strict(),
  }, ({ repository: repo, id, lease }) => invoke(repo, async queue => ({
    leaseExpiresAt: await queue.heartbeat(repo, holder, id, lease),
  }), { kind: 'heartbeat', accepted: result => result.leaseExpiresAt !== null && result.leaseExpiresAt > Date.now() }));
  server.registerTool('report_dot_work_progress', {
    description: 'Record factual progress. For startRequired work, the first inspecting report confirms actual start and activates the normal lease. No private reasoning or credentials.',
    inputSchema: z.object({ ...leaseFields, progress }).strict(),
  }, ({ repository: repo, id, lease, progress: report }) => invoke(repo, async queue => ({
    accepted: await queue.progress(repo, holder, id, lease, report),
  })));
  server.registerTool('complete_dot_work', {
    description: 'Return a result for a live assignment. A successful PR review can report directly known primary runtime settings in reviewExecution when the assignment has prReview: true. For a successful planRefinement assignment, put the raw refinement JSON in planRefinementResult and leave summary short. A successful plan needs planResult with its exact inputDigest and allowed output files, not a patch. A successful merge needs mergeResult with its exact snapshotId and full text for precisely its conflicted files. For an implementation marked previewImageAllowed, one optional previewImage PNG may accompany the successful patch. Never put preview bytes in the patch. ProPR validates and owns Git publication. Never put credentials in the result. ' + EXECUTE_VALIDATION,
    inputSchema: z.object({ ...leaseFields, result }).strict(),
  }, ({ repository: repo, id, lease, result: outcome }) => invoke(repo, async queue => ({
    accepted: await queue.complete(repo, holder, id, lease, outcome),
  })));
  return server;
}

async function serve(worker: () => McpServer, req: Request, res: Response): Promise<void> {
  const handler = createMcpHandler(worker, { legacy: 'stateless', maxRequestBodySize: MCP_MAX_REQUEST_BODY_BYTES });
  try { await toNodeHandler(handler)(req, res, req.body); }
  finally { await handler.close(); }
}

export async function serveDotWorkerRequest(worker: Worker, req: Request, res: Response,
  { db, redis, endpoint }: WorkerEndpointDeps): Promise<void> {
  const queue = new RoutedDotQueue(db);
  const monitored = async (repo: string) => (await loadMonitoredReposRaw({ fresh: true })).some(config => config.enabled && config.name.toLowerCase() === repo);
  return serve(() => buildDotWorkerServer(worker, queue, monitored, repo => recordDotWorkerPoll(redis, endpoint, worker, repo)), req, res);
}

type DotOAuthAccess = { id: string; grantId: string; provider: DotOAuthProvider; bearer: string };

export function buildDotOAuthWorkerServer(worker: DotOAuthAccess, { db, redis, endpoint, checkout = new DotCheckoutAdmission() }: WorkerEndpointDeps,
  disconnected?: AbortSignal) {
  async function access<T>(repo: string | undefined, action: (queue: DotAgentQueue, eligible: readonly string[]) => Promise<T>,
    observe?: Observation<T>): Promise<T> {
    // All reads and the exact lease operation share SQLite's transaction,
    // serialized with same-DB revocation and repository policy writes.
    const { result, eligible, generation } = await db.transaction(async tx => {
      const current = await authenticateDotOAuthWorker(worker.provider, worker.bearer, tx);
      if (current?.id !== worker.id) throw new Error('Dot worker authorization ended');
      const scope = await monitoredDotWorkerRepositories(tx);
      if (repo && !scope.includes(repo)) throw new WorkerRepositoryDenied();
      return { result: await action(new RoutedDotQueue(tx, { id: current.grantId, generation: current.generation }), scope), eligible: scope.length > 0, generation: current.generation };
    });
    if (eligible && observe?.accepted(result)) {
      void recordDotOAuthWorkerPoll(redis, endpoint, worker.grantId);
      if (observe.kind === 'claim') void recordDotOAuthLastClaim(redis, endpoint, { id: worker.grantId, generation });
    }
    return result;
  }
  const server = workerTools(worker.id, access, worker.grantId);
  registerDotCheckoutTools(server, { admission: checkout, disconnected,
    // Read the OAuth/repository/lease fence in short transactions before and
    // after Git I/O, never hold SQLite's write lock while reading a file.
    readPin: ({ repository, id, lease }) => access(repository, queue => queue.checkoutPin(repository, worker.id, id, lease)),
  });
  return server;
}

export async function serveDotOAuthWorkerRequest(worker: DotOAuthAccess, req: Request, res: Response,
  deps: WorkerEndpointDeps): Promise<void> {
  const disconnected = new AbortController();
  const close = () => { if (!res.writableEnded) disconnected.abort(); };
  res.once('close', close);
  try { await serve(() => buildDotOAuthWorkerServer(worker, deps, disconnected.signal), req, res); }
  finally { res.off('close', close); }
}
