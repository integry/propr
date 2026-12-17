import { createHash, timingSafeEqual } from 'node:crypto';
import { McpServer, createMcpHandler } from '@modelcontextprotocol/server';
import { toNodeHandler } from '@modelcontextprotocol/node';
import { DotAgentQueue, getConfigWithClient, loadMonitoredReposRaw, readDotWorkerConfig, type RepoToMonitor } from '@propr/core';
import type { Request, Response } from 'express';
import type { Knex } from 'knex';
import { DOT_AGENT_PLAN_MAX_BYTES, DOT_AGENT_PLAN_MAX_FILES, DOT_AGENT_MERGE_MAX_FILES, DOT_AGENT_MERGE_MAX_FILE_BYTES } from '@propr/shared';
import { z } from 'zod';
import { MCP_MAX_REQUEST_BODY_BYTES, type McpConfig } from './config.js';
import { recordDotOAuthWorkerPoll, recordDotWorkerPoll, type DotPollRedis } from './dotWorkerPolling.js';
import { authenticateDotOAuthWorker, type DotOAuthProvider } from './dotOAuth.js';
import { DotCheckoutAdmission } from './dotCheckoutAdmission.js';
import { registerDotCheckoutTools } from './dotCheckoutTools.js';

const repositoryPattern = /^[A-Za-z0-9-]+\/(?!\.{1,2}$)[A-Za-z0-9_.-]+$/;
const repository = z.string().max(255).regex(repositoryPattern).transform(value => value.toLowerCase());
const progress = z.object({
  stage: z.enum(['inspecting', 'editing', 'testing', 'preview', 'reporting']),
  message: z.string().min(1).max(2048),
}).strict();
const result = z.object({
  status: z.enum(['succeeded', 'failed']),
  summary: z.string().min(1).max(16 * 1024),
  patch: z.string().max(128 * 1024).optional(),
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
type Queue = Pick<DotAgentQueue, 'claim' | 'heartbeat' | 'progress' | 'complete'> & Partial<Pick<DotAgentQueue, 'claimFrom'>>;
type AuthorizedWork<T> = (queue: Queue, eligible: readonly string[]) => Promise<T>;
type WorkerAccess = <T>(repo: string | undefined, action: AuthorizedWork<T>, observe?: (result: T) => boolean) => Promise<T>;
type Endpoint = Pick<McpConfig, 'instanceId' | 'resource'>;
type WorkerEndpointDeps = { db: Knex; redis: DotPollRedis; endpoint: Endpoint; checkout?: DotCheckoutAdmission };

export function authenticateDotWorker(bearer: string, raw?: string): Worker | undefined {
  if (!/^propr_dot_[a-f0-9]{64}$/.test(bearer)) return;
  const digest = createHash('sha256').update(bearer).digest();
  return readDotWorkerConfig(raw).find(worker => timingSafeEqual(digest, Buffer.from(worker.tokenSha256, 'hex')));
}

function assignmentForWorker(assignment: Awaited<ReturnType<Queue['claim']>>, includeSubagentDefaults?: boolean) {
  if (!assignment?.dotSubagentDefaults || includeSubagentDefaults) return assignment;
  const legacy = { ...assignment };
  delete legacy.dotSubagentDefaults;
  return legacy;
}

function failure(message: string) {
  return { isError: true as const, content: [{ type: 'text' as const, text: message }] };
}

export function buildDotWorkerServer(
  worker: Worker, queue: Queue, monitored: (repo: string) => Promise<boolean>,
  recordPoll?: (repo: string) => Promise<void>,
) {
  return workerTools(worker.id, false, async (repo, action, observe) => {
    if (!repo || !worker.repositories.includes(repo) || !await monitored(repo)) throw new WorkerRepositoryDenied();
    const result = await action(queue, [repo]);
    if (observe?.(result)) void recordPoll?.(repo).catch(() => undefined);
    return result;
  });
}

class WorkerRepositoryDenied extends Error {}

function workerTools(holder: string, oauth: boolean, access: WorkerAccess) {
  const server = new McpServer({ name: 'propr-dot-worker', version: '1.0.0' });
  async function invoke<T extends object>(repo: string | undefined, action: AuthorizedWork<T>, observe?: (result: T) => boolean) {
    try {
      return { content: [{ type: 'text' as const, text: JSON.stringify(await access(repo, action, observe)) }] };
    } catch (error) {
      // Queue errors may include storage details or task text. Do not send or log them here.
      return failure(error instanceof WorkerRepositoryDenied
        ? 'Repository is not authorized for this worker.' : 'Dot work operation failed.');
    }
  }
  if (oauth) server.registerTool('get_dot_worker_instructions', {
    description: 'Read worker workflow instructions without claiming or revealing work.',
    inputSchema: z.object({}).strict(), annotations: { readOnlyHint: true, destructiveHint: false },
  }, () => invoke(undefined, async () => ({
    instructions: 'Only start polling when the operator explicitly starts this worker. For the baseline foreground loop, call claim_dot_work with {"includePlanning": false, "includeMergeConflicts": false}. Omitted OAuth flags default to true; set a flag to true only after verifying that workflow’s exact inputs, any needed checkout or snapshot, and its result. These flags do not exclude execute. Omit repository only for a loop authorized across the grant; supply it for a repository-specific loop. Use its exact repository, id and lease for bounded progress, heartbeat, checkout and completion. Prefer your already-authorized direct checkout only when you can verify the exact assigned baseSha. If it is unavailable, use list_dot_checkout_files and read_dot_checkout_file for an execute assignment’s pinned UTF-8 checkout, with its repository, id, lease and baseSha. These reads do not test or modify a workspace. Read only the assigned context and stop on lost authorization or lease. If the operator asks to stop, stop claiming work; to invalidate authorization, revoke this worker in ProPR Connected apps. Never push, merge, open a pull request, deploy, or copy secrets. ProPR owns all Git publication.',
  })));
  server.registerTool('claim_dot_work', {
    description: oauth
      ? 'Claim one queued assignment across enabled monitored repositories, or from the supplied repository. Supports all workflow steps unless opted out. Null means no work.'
      : 'Claim one queued ProPR assignment from the given repository. Opt in via includePlanning for planWorkspace/planResult or includeMergeConflicts for mergeSnapshot/mergeResult. Null means no work.',
    inputSchema: z.object({
      repository: oauth ? repository.optional() : repository, includePlanning: z.boolean().optional(), includeMergeConflicts: z.boolean().optional(),
      includeSubagentDefaults: z.boolean().optional().describe('Set only if this client handles advisory subagent model and reasoning preferences. The root assignment model is unchanged.'),
    }).strict(),
  }, ({ repository: repo, includePlanning, includeMergeConflicts, includeSubagentDefaults }) => invoke(repo, async (queue, eligible) => {
    const plan = includePlanning ?? (oauth || undefined);
    const merge = includeMergeConflicts ?? (oauth || undefined);
    const assignment = repo
      ? await queue.claim(repo, holder, plan, merge)
      : await queue.claimFrom!(eligible, holder, plan, merge);
    return { assignment: assignmentForWorker(assignment, includeSubagentDefaults) };
  }, () => true)); // an eligible empty claim is real poll evidence
  server.registerTool('heartbeat_dot_work', {
    description: 'Renew a live assignment lease. Null means the lease is lost; stop work and do not submit results.',
    inputSchema: z.object(leaseFields).strict(),
  }, ({ repository: repo, id, lease }) => invoke(repo, async queue => ({
    leaseExpiresAt: await queue.heartbeat(repo, holder, id, lease),
  }), result => result.leaseExpiresAt !== null && result.leaseExpiresAt > Date.now()));
  server.registerTool('report_dot_work_progress', {
    description: 'Record a brief factual report of actions or checks, not private reasoning or credentials.',
    inputSchema: z.object({ ...leaseFields, progress }).strict(),
  }, ({ repository: repo, id, lease, progress: report }) => invoke(repo, async queue => ({
    accepted: await queue.progress(repo, holder, id, lease, report),
  })));
  server.registerTool('complete_dot_work', {
    description: 'Return a result for a live assignment. A successful plan needs planResult with its exact inputDigest and allowed output files, not a patch. A successful merge needs mergeResult with its exact snapshotId and full text for precisely its conflicted files. ProPR validates and owns Git publication. Never put credentials in the result.',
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
  const queue = new DotAgentQueue(db);
  const monitored = async (repo: string) => (await loadMonitoredReposRaw({ fresh: true })).some(config => config.enabled && config.name.toLowerCase() === repo);
  return serve(() => buildDotWorkerServer(worker, queue, monitored, repo => recordDotWorkerPoll(redis, endpoint, worker, repo)), req, res);
}

async function monitoredRepositories(database: Knex): Promise<string[]> {
  const repos = await getConfigWithClient<RepoToMonitor[]>('repos_to_monitor', [], database, true);
  if (!Array.isArray(repos)) return [];
  return [...new Set(repos.flatMap(repo => repo?.enabled === true && typeof repo.name === 'string'
    && repo.name.length <= 255 && repositoryPattern.test(repo.name) ? [repo.name.toLowerCase()] : []))];
}

type DotOAuthAccess = { id: string; grantId: string; provider: DotOAuthProvider; bearer: string };

export function buildDotOAuthWorkerServer(worker: DotOAuthAccess, { db, redis, endpoint, checkout = new DotCheckoutAdmission() }: WorkerEndpointDeps,
  disconnected?: AbortSignal) {
  async function access<T>(repo: string | undefined, action: (queue: DotAgentQueue, eligible: readonly string[]) => Promise<T>,
    observe?: (result: T) => boolean): Promise<T> {
    // All reads and the exact lease operation share SQLite's transaction,
    // serialized with same-DB revocation and repository policy writes.
    const { result, eligible } = await db.transaction(async tx => {
      const current = await authenticateDotOAuthWorker(worker.provider, worker.bearer, tx);
      if (current?.id !== worker.id) throw new Error('Dot worker authorization ended');
      const scope = await monitoredRepositories(tx);
      if (repo && !scope.includes(repo)) throw new WorkerRepositoryDenied();
      return { result: await action(new DotAgentQueue(tx), scope), eligible: scope.length > 0 };
    });
    if (eligible && observe?.(result)) void recordDotOAuthWorkerPoll(redis, endpoint, worker.grantId);
    return result;
  }
  const server = workerTools(worker.id, true, access);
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
