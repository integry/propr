import { createHash, timingSafeEqual } from 'node:crypto';
import { McpServer, createMcpHandler } from '@modelcontextprotocol/server';
import { toNodeHandler } from '@modelcontextprotocol/node';
import { DotAgentQueue, loadMonitoredReposRaw, readDotWorkerConfig } from '@propr/core';
import type { Request, Response } from 'express';
import type { Knex } from 'knex';
import { DOT_AGENT_PLAN_MAX_BYTES, DOT_AGENT_PLAN_MAX_FILES, DOT_AGENT_MERGE_MAX_FILES, DOT_AGENT_MERGE_MAX_FILE_BYTES } from '@propr/shared';
import { z } from 'zod';
import { MCP_MAX_REQUEST_BODY_BYTES, type McpConfig } from './config.js';
import { recordDotWorkerPoll, type DotPollRedis } from './dotWorkerPolling.js';

const repository = z.string().max(255).regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/).transform(value => value.toLowerCase());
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
type Queue = Pick<DotAgentQueue, 'claim' | 'heartbeat' | 'progress' | 'complete'>;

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
  const server = new McpServer({ name: 'propr-dot-worker', version: '1.0.0' });
  async function invoke(repo: string, action: () => Promise<object>) {
    try {
      if (!worker.repositories.includes(repo) || !await monitored(repo)) return failure('Repository is not authorized for this worker.');
      return { content: [{ type: 'text' as const, text: JSON.stringify(await action()) }] };
    } catch {
      // Queue errors may include storage details or task text. Do not send or log them here.
      return failure('Dot work operation failed.');
    }
  }
  server.registerTool('claim_dot_work', {
    description: 'Claim one queued ProPR assignment from the given repository. Opt in via includePlanning for planWorkspace/planResult or includeMergeConflicts for mergeSnapshot/mergeResult. Null means no work.',
    inputSchema: z.object({
      repository, includePlanning: z.boolean().optional(), includeMergeConflicts: z.boolean().optional(),
      includeSubagentDefaults: z.boolean().optional().describe('Set only if this client handles advisory subagent model and reasoning preferences. The root assignment model is unchanged.'),
    }).strict(),
  }, ({ repository: repo, includePlanning, includeMergeConflicts, includeSubagentDefaults }) => invoke(repo, async () => {
    const assignment = await queue.claim(repo, worker.id, includePlanning, includeMergeConflicts);
    void recordPoll?.(repo).catch(() => undefined); // an authorized empty poll is evidence too
    return { assignment: assignmentForWorker(assignment, includeSubagentDefaults) };
  }));
  server.registerTool('heartbeat_dot_work', {
    description: 'Renew a live assignment lease. Null means the lease is lost; stop work and do not submit results.',
    inputSchema: z.object(leaseFields).strict(),
  }, ({ repository: repo, id, lease }) => invoke(repo, async () => {
    const leaseExpiresAt = await queue.heartbeat(repo, worker.id, id, lease);
    if (leaseExpiresAt !== null && leaseExpiresAt > Date.now()) void recordPoll?.(repo).catch(() => undefined);
    return { leaseExpiresAt };
  }));
  server.registerTool('report_dot_work_progress', {
    description: 'Record a brief factual report of actions or checks, not private reasoning or credentials.',
    inputSchema: z.object({ ...leaseFields, progress }).strict(),
  }, ({ repository: repo, id, lease, progress: report }) => invoke(repo, async () => ({
    accepted: await queue.progress(repo, worker.id, id, lease, report),
  })));
  server.registerTool('complete_dot_work', {
    description: 'Return a result for a live assignment. A successful plan needs planResult with its exact inputDigest and allowed output files, not a patch. A successful merge needs mergeResult with its exact snapshotId and full text for precisely its conflicted files. ProPR validates and owns Git publication. Never put credentials in the result.',
    inputSchema: z.object({ ...leaseFields, result }).strict(),
  }, ({ repository: repo, id, lease, result: outcome }) => invoke(repo, async () => ({
    accepted: await queue.complete(repo, worker.id, id, lease, outcome),
  })));
  return server;
}

export async function serveDotWorkerRequest(worker: Worker, req: Request, res: Response,
  { db, redis, endpoint }: { db: Knex; redis: DotPollRedis; endpoint: Pick<McpConfig, 'instanceId' | 'resource'> }): Promise<void> {
  const queue = new DotAgentQueue(db);
  const monitored = async (repo: string) => (await loadMonitoredReposRaw({ fresh: true })).some(config => config.enabled && config.name.toLowerCase() === repo);
  const handler = createMcpHandler(() => buildDotWorkerServer(worker, queue, monitored,
    repo => recordDotWorkerPoll(redis, endpoint, worker, repo)),
  { legacy: 'stateless', maxRequestBodySize: MCP_MAX_REQUEST_BODY_BYTES });
  try { await toNodeHandler(handler)(req, res, req.body); }
  finally { await handler.close(); }
}
