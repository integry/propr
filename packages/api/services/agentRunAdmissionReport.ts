/**
 * The capacity report served by `GET /api/agent-run-admission`, the
 * `get_agent_run_admission` MCP tool and `propr admission`.
 *
 * It reports what admission enforces (the instance-wide agent-run limit and
 * per-agent ceilings) and, labelled separately, the other limits a scheduler
 * must respect: queue worker concurrency and repository workflow slots.
 * Subscription usage (Agent Tank, `get_provider_usage`, the automation
 * `/capacity` routes) is a different thing and is deliberately not included.
 *
 * `runtime` says what the default agent runtime can enforce: admission
 * refuses a run whose spec needs a capability its runtime lacks (restricted
 * networking above all), and this section reports that refusal before a run
 * hits it.
 *
 * Redaction: no holder token, container ID, daemon identity, instance ID or
 * environment value other than the limits. Task IDs and repository names
 * appear only when the caller's `access` says it may see them; the counts
 * always cover everything.
 */
import { readSpritePoolStatus } from './spritePoolStatus.js';
import type { Queue } from 'bullmq';
import type { RedisClientType } from 'redis';
import { readAgentRunAdmissionSnapshot, readAgentRuntimeCapabilityReport, type AgentRunAdmissionSnapshot, type AgentRuntimeCapabilityReport } from '@propr/core';
import type { RunnerStatus } from '@propr/shared';

const WORKER_SET_KEY = 'system:status:workers';
const WORKER_CAPACITY_KEY = 'system:status:worker-capacity';

export interface AgentRunAdmissionReportDeps {
  taskQueue: Pick<Queue, 'getActiveCount'> & { opts?: { prefix?: string } };
  redisClient: Pick<RedisClientType, 'sMembers' | 'hGetAll' | 'eval'>;
  /** Test hook; defaults to the core snapshot over a short-lived Redis connection. */
  readSnapshot?: () => Promise<AgentRunAdmissionSnapshot>;
  /** Test hook; defaults to the default agent runtime's capabilities against the instance network policy. */
  readRuntime?: () => Promise<AgentRuntimeCapabilityReport>;
  /** The runners read model (connection, effective limit); omitted, runner rows carry the ledger's counts only. */
  readRunners?: () => Promise<RunnerStatus[]>;
}

type LedgerRunner = AgentRunAdmissionSnapshot['runners'][number];

/** Why launches wait on a runner, one sentence per reason with a count. */
export function runnerWaitReasons(runner: Pick<LedgerRunner, 'waiting'>, status?: Pick<RunnerStatus, 'connection' | 'enabled' | 'limits'>): string[] {
  const { waiting } = runner;
  const reasons: string[] = [];
  if (waiting.runnerLimit) reasons.push(`${waiting.runnerLimit} waiting on the runner's limit${status?.limits.effective !== null && status?.limits.effective !== undefined ? ` (${status.limits.effective})` : ''}`);
  if (waiting.globalLimit) reasons.push(`${waiting.globalLimit} waiting on the instance-wide limit`);
  if (waiting.agentCeiling) reasons.push(`${waiting.agentCeiling} waiting on an agent ceiling`);
  if (waiting.recovering) reasons.push(`${waiting.recovering} waiting until an unconfirmed execution is removed`);
  if (waiting.starting) reasons.push(`${waiting.starting} registered, first admission reply pending`);
  if (waiting.total && status?.connection === 'disconnected') reasons.push('the runner is disconnected');
  if (waiting.total && status && !status.enabled) reasons.push('the runner is disabled');
  return reasons;
}

export interface AgentRunAdmissionReportAccess {
  /** The subset of `taskIds` the caller may see. */
  visibleTasks(taskIds: string[]): Promise<Set<string>>;
  /** The subset of (lowercased) repository handles the caller may see. */
  visibleRepositories(repositories: string[]): Promise<Set<string>>;
}

export const QUEUE_WORKERS_LABEL = 'Queue worker concurrency: jobs the worker processes run at once (WORKER_CONCURRENCY per worker). A job holds its worker slot while it waits for admission; a deferred job does not.';
export const REPOSITORY_SLOTS_LABEL = 'Repository workflow slots: runs of one repository at once (limits.max_parallel_tasks in .propr/workflow.yml). Every repository with a limit and running work is listed.';
export const SUBSCRIPTION_USAGE_NOTE = 'Subscription usage (provider quota through Agent Tank) is not part of this report; read it with get_provider_usage or the automation capacity routes.';

/** Only a runtime selection error is specific enough to show; anything else stays generic. */
function runtimeUnavailable(error: unknown): string {
  const message = error instanceof Error ? error.message : '';
  return /^Unknown agent runtime "[a-z0-9-]{1,64}"/.test(message) ? message : 'The agent runtime capabilities could not be read.';
}

async function queueWorkers(deps: AgentRunAdmissionReportDeps) {
  const [inUse, workers] = await Promise.all([deps.taskQueue.getActiveCount(), deps.redisClient.sMembers(WORKER_SET_KEY)]);
  const published = workers.length ? await deps.redisClient.hGetAll(WORKER_CAPACITY_KEY) as Record<string, string> : {};
  let total: number | null = 0;
  for (const worker of workers) {
    const reported = Number(published[worker]);
    // A worker that has not reported its concurrency makes the total unknown, not smaller.
    if (!Number.isSafeInteger(reported) || reported <= 0) { total = null; break; }
    total += reported;
  }
  return { label: QUEUE_WORKERS_LABEL, inUse, total, workers: workers.length };
}

export async function buildAgentRunAdmissionReport(deps: AgentRunAdmissionReportDeps, access: AgentRunAdmissionReportAccess) {
  const read = deps.readSnapshot ?? (() => readAgentRunAdmissionSnapshot({ queuePrefix: deps.taskQueue.opts?.prefix }));
  const [snapshot, workers, runtime, spritePool, runnerStatuses] = await Promise.all([
    read(),
    queueWorkers(deps).catch(() => ({ label: QUEUE_WORKERS_LABEL, inUse: null, total: null, workers: null })),
    (deps.readRuntime ?? (() => readAgentRuntimeCapabilityReport()))()
      .then(report => ({ report }), (error: unknown) => ({ unavailable: runtimeUnavailable(error) })),
    readSpritePoolStatus(deps.redisClient).catch(() => undefined),
    deps.readRunners ? deps.readRunners().catch(() => undefined) : Promise.resolve(undefined),
  ]);
  const taskIds = [...new Set(snapshot.agents.flatMap(agent => agent.tasks.map(task => task.taskId)))];
  const [visibleTasks, visibleRepositories] = await Promise.all([
    taskIds.length ? access.visibleTasks(taskIds) : Promise.resolve(new Set<string>()),
    snapshot.repositoryWorkflowSlots.length
      ? access.visibleRepositories(snapshot.repositoryWorkflowSlots.map(slot => slot.repository))
      : Promise.resolve(new Set<string>()),
  ]);
  return {
    asOf: snapshot.asOf,
    admission: {
      enabled: snapshot.enabled,
      agentCeilingsConfigured: snapshot.agentCeilingsConfigured,
      global: snapshot.global ?? null,
      ...(snapshot.unavailable ? { unavailable: snapshot.unavailable } : {}),
    },
    agents: snapshot.agents.map(agent => ({ ...agent, tasks: agent.tasks.filter(task => visibleTasks.has(task.taskId)) })),
    runners: (snapshot.runners ?? []).map(runner => {
      const status = runnerStatuses?.find(entry => entry.id === runner.runner);
      const tasks = snapshot.agents.flatMap(agent => agent.tasks.filter(task => task.runner === runner.runner && visibleTasks.has(task.taskId)));
      return {
        ...runner,
        ...(status ? { connection: status.connection, effectiveLimit: status.limits.effective } : {}),
        waitReasons: runnerWaitReasons(runner, status),
        tasks,
      };
    }),
    queueWorkers: workers,
    ...(spritePool && { spritePool }),
    repositoryWorkflowSlots: {
      label: REPOSITORY_SLOTS_LABEL,
      repositories: snapshot.repositoryWorkflowSlots.filter(slot => visibleRepositories.has(slot.repository)),
      // Present when usage could not be read: the empty list then means unknown, not idle.
      ...(snapshot.repositoryWorkflowSlotsUnavailable ? { unavailable: snapshot.repositoryWorkflowSlotsUnavailable } : {}),
    },
    runtime: 'report' in runtime ? runtime.report : null,
    ...('unavailable' in runtime ? { runtimeUnavailable: runtime.unavailable } : {}),
    subscriptionUsage: SUBSCRIPTION_USAGE_NOTE,
  };
}

export type AgentRunAdmissionReport = Awaited<ReturnType<typeof buildAgentRunAdmissionReport>>;
