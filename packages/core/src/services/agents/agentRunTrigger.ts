import { randomUUID } from 'node:crypto';
import type { JobsOptions } from 'bullmq';
import type { Knex } from 'knex';
import { DOT_AUTOMATION_REFUSAL, syntheticModelMayRouteToDot, agentRuntimeSupportsExtensions, agentSupportsSavedModel, agentTypeSupportsProprMcp, extensionRuntimesLabel, hasAutomationExtensions, parseAutomationExtensions, type AutomationRunTrigger, type AutomationTriggerEvent, type SyntheticAgentConfig } from '@propr/shared';
import { loadMonitoredReposRaw, loadSettings, type RepoToMonitor } from '../../config/configManager.js';
import { loadAgents, type AgentConfig } from '../../config/configManagerAgents.js';
import { loadSyntheticAgents } from '../../config/configManagerSyntheticAgents.js';
import { getIssueQueue } from '../../queue/taskQueue.js';
import type { AgentRunJobData, AgentRunPhase } from '../../queue/taskQueue.types.js';
import logger from '../../utils/logger.js';
import type { StoredAgentDefinition } from './agentDefinitionStore.js';
import { createAgentRunCostGate, type AgentRunCostGateOptions } from './agentRunCostGate.js';
import {
  createAgentRun,
  failUnclaimedAgentRunAction,
  getAgentRunById,
  getAgentRunByIdempotencyKey,
  transitionAgentRun,
  type AgentRunAdmission,
  type StoredAgentRun,
} from './agentRunStore.js';

/**
 * The single trigger primitive for agent runs. UI "Run now", the schedule and
 * the API/MCP/CLI all call `triggerAgentRun`, so validation, idempotency, the
 * repository/model checks and the cost gate live in one place.
 *
 * GitHub repository access is not checked here: core has no request context.
 * The API and MCP layers check it before calling, and the scheduler re-checks
 * enablement when the run fires.
 */

export const AGENT_RUN_JOB_NAMES: Readonly<Record<AgentRunPhase, string>> = {
  report: 'processAgentRun',
  action: 'processAgentAction',
};

/**
 * Retried only to finish storing state: a delivery fails when a run's state
 * could not be persisted. The processor never executes a claimed run again (a
 * retry fails an abandoned `running` run, or finishes one whose report is
 * stored), so a retry does not spend tokens twice.
 */
export const AGENT_RUN_JOB_OPTIONS: Readonly<JobsOptions> = { attempts: 3, backoff: { type: 'exponential', delay: 5_000 } };

export type AgentRunTriggerErrorCode = 'AGENT_DISABLED' | 'AGENT_INVALID' | 'EXTENSIONS_MIGRATION_PENDING';

export class AgentRunTriggerError extends Error {
  readonly status: number;
  readonly code: AgentRunTriggerErrorCode;

  constructor(message: string, status: number, code: AgentRunTriggerErrorCode) {
    super(message);
    this.name = 'AgentRunTriggerError';
    this.status = status;
    this.code = code;
  }
}

export type AgentRunEnqueue = (name: string, data: AgentRunJobData, options: JobsOptions) => Promise<unknown>;

export interface AgentRunTriggerDependencies {
  database?: Knex;
  now?: () => number;
  enqueue?: AgentRunEnqueue;
  loadAgents?: () => Promise<AgentConfig[]>;
  loadSyntheticAgents?: () => Promise<SyntheticAgentConfig[]>;
  loadRepos?: () => Promise<RepoToMonitor[]>;
  /** The configured default agent alias (settings.default_agent_alias), if any. */
  loadDefaultAgentAlias?: () => Promise<string | null>;
  /**
   * Options for the default cost gate `triggerAgentRun` uses when the input
   * names no gate (e.g. the usage source); without them a shared gate is used.
   */
  costGate?: AgentRunCostGateOptions;
}

export type AgentRunGateDecision =
  | { action: 'proceed' }
  | { action: 'skip'; reason: string }
  | { action: 'defer'; until: number; reason: string };

export interface AgentRunGateContext {
  definition: StoredAgentDefinition;
  trigger: AutomationRunTrigger;
  triggerSource: string | null;
  /**
   * The existing run when one is re-evaluated: a deferred run being retried,
   * or an `auto` run about to start its acting step. Its `deferrals` count is
   * what bounds repeated deferrals.
   */
  run?: StoredAgentRun | null;
}

/** Pre-run admission check (the cost gate); returning nothing proceeds. */
export type AgentRunGate = (context: AgentRunGateContext) => Promise<AgentRunGateDecision | null | undefined>
  | AgentRunGateDecision | null | undefined;

export interface TriggerAgentRunInput {
  definition: StoredAgentDefinition;
  trigger: AutomationRunTrigger;
  /** Who or what fired the run, e.g. a user id or the schedule slot. */
  triggerSource?: string | null;
  /** Replays with the same key return the existing run without enqueueing again. */
  idempotencyKey?: string | null;
  /** For an `event` run: the event handed to the run and the subject (issue) it concerns. */
  triggerEvent?: AutomationTriggerEvent | null;
  triggerSubject?: string | null;
  /**
   * Checked in the transaction that records the receipt (see `createAgentRun`); a refusal
   * records and enqueues nothing and throws `AgentRunAdmissionRefusedError`.
   */
  admit?: AgentRunAdmission | null;
  gate?: AgentRunGate;
  /**
   * Leave the receipt `queued` when its report phase cannot be enqueued, for a
   * caller that keeps its own dispatch obligation and re-dispatches the
   * receipt (the schedule's pending slot). Failing it instead could fail a run
   * another caller has meanwhile enqueued.
   */
  keepQueuedOnEnqueueFailure?: boolean;
}

export interface TriggerAgentRunResult {
  run: StoredAgentRun;
  /** False when an existing run with the same idempotency key was returned. */
  created: boolean;
  /** True only when this call enqueued the report phase. */
  enqueued: boolean;
}

let sharedCostGate: AgentRunGate | null = null;

/**
 * The gate an unattended run is admitted through unless the caller supplies
 * one. Shared, so its "usage unknown" log stays once per provider.
 */
function defaultCostGate({ now, costGate }: AgentRunTriggerDependencies): AgentRunGate {
  if (costGate) return createAgentRunCostGate({ now, ...costGate });
  return sharedCostGate ??= createAgentRunCostGate();
}

async function defaultEnqueue(name: string, data: AgentRunJobData, options: JobsOptions): Promise<unknown> {
  const queue = await getIssueQueue();
  // The issue queue is typed for its original payloads; agent runs share it.
  return (queue as unknown as { add: AgentRunEnqueue }).add(name, data, options);
}

export function agentRunJobId(runId: string, phase: AgentRunPhase): string {
  return `agent-run-${runId}-${phase}`;
}

/**
 * Enqueue one phase of a run. The job id is deterministic, so a double
 * enqueue of the same phase is deduplicated by BullMQ.
 */
export async function enqueueAgentRunPhase(
  run: Pick<StoredAgentRun, 'id' | 'definitionId' | 'ownerId'>,
  phase: AgentRunPhase,
  { enqueue = defaultEnqueue }: Pick<AgentRunTriggerDependencies, 'enqueue'> = {},
  { operatorNote }: { operatorNote?: string | null } = {},
): Promise<string> {
  const jobId = agentRunJobId(run.id, phase);
  const data: AgentRunJobData = {
    runId: run.id,
    definitionId: run.definitionId,
    ownerId: run.ownerId,
    phase,
    correlationId: randomUUID(),
    ...(phase === 'action' && operatorNote ? { operatorNote } : {}),
  };
  await enqueue(AGENT_RUN_JOB_NAMES[phase], data, { ...AGENT_RUN_JOB_OPTIONS, jobId });
  return jobId;
}

export interface EnqueueAgentRunActionDependencies extends Pick<AgentRunTriggerDependencies, 'database' | 'now' | 'enqueue'> {
  /** Fails the run only while its acting step is still unclaimed. */
  failUnclaimedAction?: typeof failUnclaimedAgentRunAction;
  /** Guidance from the approver, passed to the acting prompt; defaults to the note stored with the approval. */
  operatorNote?: string | null;
}

/**
 * Enqueues the acting step of a run that just moved to `acting` (auto mode or
 * an approval). When the job cannot be enqueued nothing would ever pick the
 * run up, so it is failed with the reason instead. Returns the run as stored.
 *
 * Safe to repeat for an unclaimed `acting` run: the job id is deterministic,
 * so re-dispatching an interrupted handoff never enqueues a second job.
 */
export async function enqueueAgentRunActionOrFail(
  run: StoredAgentRun,
  { database, now, enqueue, failUnclaimedAction = failUnclaimedAgentRunAction, operatorNote = run.operatorNote }: EnqueueAgentRunActionDependencies = {},
): Promise<StoredAgentRun> {
  try {
    await enqueueAgentRunPhase(run, 'action', { enqueue }, { operatorNote });
    return run;
  } catch (error) {
    const reason = `Could not start the acting step: ${error instanceof Error ? error.message : String(error)}`;
    logger.error({ runId: run.id, err: error }, 'Failed to enqueue agent run acting step');
    // A concurrent dispatch may have succeeded and the worker claimed the run;
    // only an unclaimed run is failed. Otherwise report what is stored.
    const failed = await failUnclaimedAction(run.id, reason, { database, now });
    return failed ?? await getAgentRunById(run.id, { database }) ?? run;
  }
}

function directAgentSupportsModel(agent: AgentConfig, modelName: string | null): boolean {
  return agent.enabled && (modelName === null || agentSupportsSavedModel(agent, modelName));
}

function syntheticAgentSupportsModel(agent: SyntheticAgentConfig, modelName: string | null): boolean {
  return agent.enabled && agent.models.some(model => model.enabled && model.id === (modelName ?? agent.defaultModel));
}

/**
 * A synthetic model can route to any enabled member whose physical agent is
 * enabled, so every such member must support propr_mcp. Members on a disabled
 * or missing physical agent are never selected by routing and are ignored.
 */
function syntheticAgentSupportsProprMcp(agent: SyntheticAgentConfig, modelName: string | null, agents: AgentConfig[]): boolean {
  const model = agent.models.find(choice => choice.enabled && choice.id === (modelName ?? agent.defaultModel));
  const selectable = (model?.members ?? []).flatMap(member => {
    if (!member.enabled) return [];
    const direct = agents.find(candidate => candidate.alias === member.directAgentAlias);
    return direct?.enabled ? [direct] : [];
  });
  return selectable.length > 0 && selectable.every(direct => agentTypeSupportsProprMcp(direct.type, agentCliVersion(direct)));
}

/** The agent's CLI version for capability predicates (OpenCode 1.x has none): resolved, else pinned. */
function agentCliVersion(agent: Pick<AgentConfig, 'cliVersion' | 'cliVersionResolved'> | undefined): string | null {
  return agent?.cliVersionResolved ?? agent?.cliVersion ?? null;
}

/** The configured default agent alias (settings.default_agent_alias), or null. */
export async function loadConfiguredDefaultAgentAlias(): Promise<string | null> {
  const alias = (await loadSettings() as Record<string, unknown>).default_agent_alias;
  return typeof alias === 'string' && alias.trim() ? alias.trim() : null;
}

async function defaultAutomationUsesDot(
  agents: AgentConfig[], configuredAlias: string | null, loadSynthetic: () => Promise<SyntheticAgentConfig[]>,
): Promise<boolean> {
  const enabledDirect = (alias: string) => agents.find(agent => agent.enabled && agent.alias === alias);
  const configured = configuredAlias ? enabledDirect(configuredAlias) : undefined;
  if (configured) return configured.type === 'dot';
  const fallback = enabledDirect('default');
  // When there is no usable Dot account, no pool can select one.
  if (!agents.some(agent => agent.enabled && agent.type === 'dot')) return false;
  if (configuredAlias === null && fallback) return fallback.type === 'dot';

  const synthetic = await loadSynthetic();
  const configuredPool = synthetic.find(agent => agent.enabled && agent.alias === configuredAlias);
  if (configuredPool) return syntheticModelMayRouteToDot(configuredPool, null, enabledDirect);
  if (fallback) return fallback.type === 'dot';
  const fallbackPool = synthetic.find(agent => agent.enabled && agent.alias === 'default');
  return fallbackPool ? syntheticModelMayRouteToDot(fallbackPool, null, enabledDirect) : false;
}

async function extensionAdmissionRefusal(agent?: AgentConfig) {
  const [{ configuredExtensionRefusal }, { parseAgentRunnerList }] = await Promise.all([import('../../agents/runtime/registry.js'), import('../../agents/runtime/runtimeSelection.js')]);
  const listed = parseAgentRunnerList(agent?.runtime);
  if (!listed.length) return;
  // Placement can choose any listed runner: refused only when none of them applies extensions.
  const refusals = listed.map(id => configuredExtensionRefusal(id));
  return refusals.every(Boolean) ? refusals[0] : undefined;
}

/**
 * The agent type the worker uses when a definition names no agent, resolved
 * like `AgentRegistry.getDefaultAgent`: the configured default alias, then the
 * `default` alias, among enabled direct agents. With no agents configured the
 * registry falls back to a Claude agent from the environment. Null when no
 * default agent can be resolved.
 */
function defaultAgent(agents: AgentConfig[], configuredAlias: string | null) {
  const enabled = agents.filter(agent => agent.enabled);
  const resolved = (configuredAlias ? enabled.find(agent => agent.alias === configuredAlias) : undefined)
    ?? enabled.find(agent => agent.alias === 'default');
  return resolved;
}

/**
 * Check a definition against the live configuration. Returns a user-facing
 * error, or null when the definition can run.
 *
 * - every repository is an enabled monitored repository;
 * - the agent alias is enabled and supports the model (same rule as
 *   `implement_plan`); without an alias the worker uses the default agent,
 *   which must resolve when propr_mcp is needed;
 * - even a text-only report needs runtime-enforced tool isolation that external Dot workers do not provide;
 * - propr_mcp, requested by the capability or by the acting step of preview
 *   and auto runs, is only used with agent types that support it.
 */
// eslint-disable-next-line complexity -- runtime validation coordinates agent, model, network and extension compatibility
export async function validateAgentDefinitionRuntime(
  definition: StoredAgentDefinition,
  deps: AgentRunTriggerDependencies = {},
): Promise<string | null> {
  // A run snapshot captured before the upgrade still names its profile; launching it before the
  // migration translated it would run without the extensions it selected. Once the migration has
  // settled (possibly after the caller read the run), the caller's snapshot takes the translation
  // the migration wrote into the stored one, so the launch uses it rather than an empty selection.
  const snapshot = definition as StoredAgentDefinition & { extensionProfile?: unknown };
  if (snapshot.extensionProfile && snapshot.extensions === undefined) {
    const migration = await import('../../extensions/extensionLibraryMigration.js');
    const knex = await extensionDatabase(deps.database);
    if (await migration.legacyAutomationExtensionsPending(snapshot, knex, { snapshotOnly: true })) return EXTENSIONS_MIGRATION_PENDING_REASON;
    snapshot.extensions = await migration.legacySnapshotExtensions(snapshot.extensionProfile, knex);
  }
  const {
    loadRepos = loadMonitoredReposRaw,
    loadAgents: loadDirectAgents = loadAgents,
    loadSyntheticAgents: loadSynthetic = () => loadSyntheticAgents(),
    loadDefaultAgentAlias = loadConfiguredDefaultAgentAlias,
  } = deps;

  if (definition.repositories.length > 0) {
    const enabled = new Set((await loadRepos()).filter(repo => repo.enabled).map(repo => repo.name.trim().toLowerCase()));
    const unavailable = definition.repositories.filter(repository => !enabled.has(repository.toLowerCase()));
    if (unavailable.length > 0) return `Repositories are not enabled: ${unavailable.join(', ')}`;
  }

  const alias = definition.agentAlias;
  const modelName = definition.modelName;
  const needsProprMcp = definition.capabilities.includes('propr_mcp') || definition.autonomyMode !== 'dry_run';
  if (alias === null) {
    if (modelName !== null) return 'A model requires an agent';
    const explicitExtensions = hasAutomationExtensions(definition.extensions);
    const [agents, configuredAlias] = await Promise.all([loadDirectAgents(), loadDefaultAgentAlias()]);
    if (await defaultAutomationUsesDot(agents, configuredAlias, loadSynthetic)) return DOT_AUTOMATION_REFUSAL;
    if (!needsProprMcp && !explicitExtensions) return null;
    const agent = defaultAgent(agents, configuredAlias);
    const type = agent?.type ?? (agents.length ? null : 'claude');
    const cliVersion = agentCliVersion(agent);
    if (explicitExtensions && !agentRuntimeSupportsExtensions(type, cliVersion)) return `Added extensions require a ${extensionRuntimesLabel()} task runtime`;
    if (explicitExtensions) {
      const refusal = await extensionAdmissionRefusal(agent);
      if (refusal) return refusal;
    }
    if (!needsProprMcp) return null;
    if (type === null) return 'No default agent is configured; choose an agent that supports propr_mcp';
    if (!agentTypeSupportsProprMcp(type, cliVersion)) {
      return 'The default agent does not support propr_mcp, which the propr_mcp capability and the preview and auto acting steps require';
    }
    return null;
  }

  const [agents, synthetic] = await Promise.all([loadDirectAgents(), loadSynthetic()]);
  const direct = agents.find(agent => agent.alias === alias && directAgentSupportsModel(agent, modelName));
  const syntheticAgent = direct ? undefined
    : synthetic.find(agent => agent.alias === alias && syntheticAgentSupportsModel(agent, modelName));
  if (!direct && !syntheticAgent) return 'Choose an enabled agent and a model it supports';
  if (direct?.type === 'dot' || (syntheticAgent && syntheticModelMayRouteToDot(
    syntheticAgent, modelName, memberAlias => agents.find(candidate => candidate.alias === memberAlias),
  ))) return DOT_AUTOMATION_REFUSAL;

  if (hasAutomationExtensions(definition.extensions) && (!direct || !agentRuntimeSupportsExtensions(direct.type, agentCliVersion(direct)))) return `Added extensions require a direct ${extensionRuntimesLabel()} task runtime`;
  if (hasAutomationExtensions(definition.extensions)) {
    const refusal = await extensionAdmissionRefusal(direct);
    if (refusal) return refusal;
  }
  if (needsProprMcp) {
    const supported = direct ? agentTypeSupportsProprMcp(direct.type, agentCliVersion(direct))
      : syntheticAgentSupportsProprMcp(syntheticAgent!, modelName, agents);
    if (!supported) return `Agent ${alias} does not support propr_mcp, which the propr_mcp capability and the preview and auto acting steps require`;
  }
  return null;
}

const EXTENSIONS_MIGRATION_PENDING_REASON = 'The extension library migration has not completed, so the extensions this automation selected cannot be resolved yet; it runs once the migration succeeds';
const extensionDatabase = async (database?: Knex): Promise<Knex> => database ?? (await import('../../db/connection.js')).db;
/**
 * A definition still holding an untranslated profile selection would capture
 * empty `extensions` in its run snapshot, which a later migration cannot
 * repair. Retry the migration now and use the translated selection; while it
 * still fails, refuse the run with 409 (a schedule slot stays pending and retries).
 *
 * The caller's definition may have been read before another process committed
 * the migration, so for any stored row with a profile selection the run takes
 * the persisted `extensions`, never the copy the caller holds.
 */
async function withMigratedLegacyExtensions(definition: StoredAgentDefinition, database?: Knex): Promise<StoredAgentDefinition> {
  const migration = await import('../../extensions/extensionLibraryMigration.js');
  const knex = await extensionDatabase(database);
  let stored = await migration.storedLegacyDefinitionExtensions(definition.id, knex);
  if (!stored) return definition;
  if (stored.extensions === null) {
    if (!await migration.ensureExtensionLibraryMigrated(knex)) throw new AgentRunTriggerError(EXTENSIONS_MIGRATION_PENDING_REASON, 409, 'EXTENSIONS_MIGRATION_PENDING');
    stored = await migration.storedLegacyDefinitionExtensions(definition.id, knex);
  }
  return { ...definition, extensions: parseAutomationExtensions(stored?.extensions) };
}

/**
 * Create the run receipt and enqueue its report phase.
 *
 * Throws `AgentRunTriggerError` 409 `AGENT_DISABLED` for a disabled definition
 * and 400 `AGENT_INVALID` when the definition cannot run with the current
 * configuration; no run is created in either case. A gate may create the run
 * as `skipped` or `deferred` instead, without enqueueing. Without a `gate`
 * input the Agent Tank cost gate is used, so every caller of this primitive
 * checks usage before an unattended run is queued. If enqueueing fails
 * after the run exists, the run is marked `failed` (or left `queued` with
 * `keepQueuedOnEnqueueFailure`) and the error is rethrown.
 */
export async function triggerAgentRun(
  { definition, trigger, triggerSource = null, idempotencyKey = null, gate, keepQueuedOnEnqueueFailure = false, ...event }: TriggerAgentRunInput,
  deps: AgentRunTriggerDependencies = {},
): Promise<TriggerAgentRunResult> {
  const storeDeps = { database: deps.database, now: deps.now };

  // A replay sees the original receipt even if the definition changed since.
  if (idempotencyKey !== null) {
    const existing = await getAgentRunByIdempotencyKey(definition.id, idempotencyKey, storeDeps);
    if (existing) return { run: existing, created: false, enqueued: false };
  }

  if (!definition.enabled) throw new AgentRunTriggerError('Automation is disabled', 409, 'AGENT_DISABLED');
  definition = await withMigratedLegacyExtensions(definition, deps.database);
  const invalid = await validateAgentDefinitionRuntime(definition, deps);
  if (invalid) throw new AgentRunTriggerError(invalid, 400, 'AGENT_INVALID');

  const admit = gate ?? defaultCostGate(deps);
  const decision = (await admit({ definition, trigger, triggerSource })) ?? { action: 'proceed' as const };
  // `event`: the triggering event and its subject, for an `event` run, and its admission fence.
  const base = { definition, trigger, triggerSource, idempotencyKey, ...event };
  const { run, created } = decision.action === 'skip'
    ? await createAgentRun({ ...base, initialState: 'skipped', skipReason: decision.reason }, storeDeps)
    : decision.action === 'defer'
      ? await createAgentRun({ ...base, initialState: 'deferred', deferredUntil: decision.until, skipReason: decision.reason }, storeDeps)
      : await createAgentRun(base, storeDeps);

  if (decision.action !== 'proceed') {
    logger.info({ runId: run.id, definitionId: definition.id, action: decision.action, reason: decision.reason },
      'Agent run held by the trigger gate');
  }
  // A concurrent replay won the insert; that caller owns the enqueue.
  if (!created || run.state !== 'queued') return { run, created, enqueued: false };

  try {
    await enqueueAgentRunPhase(run, 'report', deps);
  } catch (error) {
    if (keepQueuedOnEnqueueFailure) throw error;
    const message = error instanceof Error ? error.message : String(error);
    const failureReason = `Failed to enqueue the automation run on the job queue: ${message}`;
    try {
      await transitionAgentRun(run.id, ['queued'], 'failed', { failureReason }, storeDeps);
    } catch (transitionError) {
      logger.error({ runId: run.id, err: transitionError }, 'Could not mark agent run failed after an enqueue failure');
    }
    throw error;
  }
  return { run, created, enqueued: true };
}
