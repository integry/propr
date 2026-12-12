import type { Request, RequestHandler } from 'express';
import { z } from 'zod';
import {
  AgentRunTriggerError,
  getAgentDefinition,
  getAgentRun,
  readGitHubTokenScopes,
  getAgentRunByIdempotencyKey,
  listAgentDefinitions,
  listAgentRuns,
  MAX_AGENT_DEFINITION_PAGE_SIZE,
  MAX_AGENT_RUN_PAGE_SIZE,
  triggerAgentRun,
  type AgentRunGate,
  type StoredAgentDefinition,
  type StoredAgentRun,
  type TriggerAgentRunInput,
  type TriggerAgentRunResult,
} from '@propr/core';
import { AUTOMATION_ACTION_OPERATOR_NOTE_MAX_CHARS, AUTOMATION_DEFINITION_CONTRACT, type AutomationRunState } from '@propr/shared';
import { automationTemplateCatalog } from '../../core/src/plugins/pluginTemplates.js';
import { createAutomationDefinitionRoutes, publicAutomationDefinition, publicAutomationRun } from '../routes/automationDefinitionRoutes.js';
import { callWorkflow, type WorkflowHandler } from './adapter.js';
import { AGENT_RUN_MCP_CLIENT_ID } from './agentRunGrants.js';
import { MAX_TOOL_RESULT_BYTES, McpError } from './config.js';
import { McpOperations, type Operation } from './operations.js';
import type { McpPrincipal } from './policy.js';
import { type McpTool, type ToolDeps, idSchema, mutationShape, ok, repositorySchema } from './tools.js';

/**
 * Automations over the ProPR MCP: read definitions and runs, fire the trigger
 * primitive and decide preview runs. Every tool that touches a definition
 * authorizes each of its repositories against the grant, so a definition is
 * only as visible as its least accessible repository.
 */

export interface AutomationRunToolServices {
  /** The trigger primitive; defaults to `triggerAgentRun` against the tool database. */
  trigger?: (input: TriggerAgentRunInput) => Promise<TriggerAgentRunResult>;
  /** Cost gate for MCP-triggered runs; defaults to the Agent Tank usage gate. */
  gate?: AgentRunGate;
  /** Enqueues the acting step of an approved run. */
  startActing?: (run: StoredAgentRun, operatorNote: string | null) => Promise<StoredAgentRun>;
  now?: () => number;
}

/** The report's most, when the rest of the run leaves room for it under the 256 KiB MCP result bound. */
export const AUTOMATION_RUN_REPORT_MCP_MAX_BYTES = 200 * 1024;
/** The action summary's most: a stored summary of three-byte characters fits whole, yet cannot crowd out the report. */
export const AUTOMATION_RUN_ACTION_SUMMARY_MCP_MAX_BYTES = 64 * 1024;
/** The most of each shorter free-text field of a run (trigger source, reasons, operator note). */
const AGENT_RUN_NOTE_MCP_MAX_BYTES = 16 * 1024;
/** Kept free under the result bound for redaction and truncation flags. */
const RUN_DETAIL_RESULT_RESERVE = 4 * 1024;
/** Free-text run fields bounded in get_automation_run, the report last so it gets whatever room is left. */
const RUN_DETAIL_TEXT_FIELDS = [
  ['triggerSource', AGENT_RUN_NOTE_MCP_MAX_BYTES], ['skipReason', AGENT_RUN_NOTE_MCP_MAX_BYTES],
  ['failureReason', AGENT_RUN_NOTE_MCP_MAX_BYTES], ['operatorNote', AGENT_RUN_NOTE_MCP_MAX_BYTES],
  ['actionSummary', AUTOMATION_RUN_ACTION_SUMMARY_MCP_MAX_BYTES], ['report', AUTOMATION_RUN_REPORT_MCP_MAX_BYTES],
] as const;
const TRIGGER_SOURCE_MAX_LENGTH = 255;
const RUN_OUTCOMES: Partial<Record<AutomationRunState, 'completed' | 'failed' | 'cancelled'>> = {
  completed: 'completed', rejected: 'completed', skipped: 'completed', failed: 'failed', cancelled: 'cancelled',
};
const STARTED_RUN_STATES: readonly AutomationRunState[] = ['running', 'report_ready', 'awaiting_approval', 'acting'];
const TRACKED_TOOLS = ['trigger_automation_run', 'approve_automation_run', 'trigger_agent_run', 'approve_agent_run'];

const AUTONOMY_NOTE = 'Whether a run then acts on its report depends on the automation\'s autonomy mode (dry_run: report only, preview: acting waits for approve_automation_run, auto: acting starts immediately).';
const DEFINITION_NOTE = `Each run produces a free-form report. ${AUTONOMY_NOTE}`;
const NO_CHANGE_NOTE = 'Each run carries unproductive-run flags: reportNovelty (new, unchanged: same normalised reportHash as the previous reported run, or empty), actingMutations (mutating MCP operations its acting step performed; 0 is a no-op) and the derived noChangeReason (null when the run produced something). Flagged runs still complete; null flags mean not yet known or recorded before the flags existed.';

function frontendUrl(deps: ToolDeps): string {
  return (process.env.FRONTEND_URL || deps.policy.config.origin).replace(/\/$/, '');
}

export function automationRunUrl(deps: ToolDeps, run: Pick<StoredAgentRun, 'id' | 'definitionId'>): string {
  return `${frontendUrl(deps)}/automations/${encodeURIComponent(run.definitionId)}/runs/${encodeURIComponent(run.id)}`;
}

/** A definition's repositories plus those captured by a run, deduplicated case-insensitively. */
function repositoriesOf(...sources: Array<{ repositories?: readonly string[] } | null | undefined>): string[] {
  const seen = new Map<string, string>();
  for (const source of sources) for (const repository of source?.repositories ?? []) {
    if (!seen.has(repository.toLowerCase())) seen.set(repository.toLowerCase(), repository);
  }
  return [...seen.values()];
}

async function authorizeRepositories(deps: ToolDeps, principal: McpPrincipal, repositories: readonly string[], write: boolean): Promise<void> {
  for (const repository of repositories) await deps.policy.repository(principal, repository, write);
}

/** A per-call memo of read access, so filtered listings ask the policy once per repository. */
function repositoryFilter(deps: ToolDeps, principal: McpPrincipal): (repositories: readonly string[]) => Promise<boolean> {
  const authorizations = new Map<string, Promise<boolean>>();
  const accessible = (repository: string) => {
    const key = repository.toLowerCase();
    let authorization = authorizations.get(key);
    if (!authorization) {
      authorization = deps.policy.repository(principal, repository, false).then(() => true, error => {
        if (error instanceof McpError && [403, 404].includes(error.status)) return false;
        throw error;
      });
      authorizations.set(key, authorization);
    }
    return authorization;
  };
  return async repositories => (await Promise.all(repositories.map(accessible))).every(Boolean);
}

function forbidRecursion(principal: McpPrincipal): void {
  if (principal.grant.clientId === AGENT_RUN_MCP_CLIENT_ID) {
    throw new McpError('AGENT_RECURSION_FORBIDDEN', 'An automation run cannot start, approve or reject automation runs.', 403);
  }
}

async function ownedDefinition(deps: ToolDeps, principal: McpPrincipal, definitionId: string, write: boolean): Promise<StoredAgentDefinition> {
  const definition = await getAgentDefinition(definitionId, principal.user.id, { database: deps.db });
  if (!definition) throw new McpError('NOT_FOUND', 'Automation not found.', 404);
  await authorizeRepositories(deps, principal, definition.repositories, write);
  return definition;
}

/** The owner's run, authorized against its definition's current and captured repositories. */
async function ownedRun(deps: ToolDeps, principal: McpPrincipal, runId: string, write: boolean): Promise<StoredAgentRun> {
  const run = await getAgentRun(runId, principal.user.id, { database: deps.db });
  if (!run) throw new McpError('NOT_FOUND', 'Automation run not found.', 404);
  const definition = await getAgentDefinition(run.definitionId, principal.user.id, { database: deps.db });
  await authorizeRepositories(deps, principal, repositoriesOf(definition, run.definitionSnapshot), write);
  return run;
}

/** Library items the automation adds explicitly; snapshots recorded before the field read as none. */
function definitionExtensions(definition: Pick<StoredAgentDefinition, 'extensions'>) {
  return { servers: [...(definition.extensions?.servers ?? [])], skills: [...(definition.extensions?.skills ?? [])] };
}

function definitionSummary(definition: StoredAgentDefinition) {
  return {
    id: definition.id, name: definition.name, description: definition.description,
    repositories: definition.repositories, agentAlias: definition.agentAlias, modelName: definition.modelName,
    capabilities: definition.capabilities, autonomyMode: definition.autonomyMode, enabled: definition.enabled,
    pauseWhenUnproductive: definition.pauseWhenUnproductive, scheduleCron: definition.scheduleCron, scheduleTimezone: definition.scheduleTimezone,
    scheduleEnabled: definition.scheduleEnabled, nextRunAt: definition.nextRunAt, eventTriggers: definition.eventTriggers,
    updatedAt: definition.updatedAt,
    extensions: definitionExtensions(definition),
  };
}

const jsonBytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

/** Cut text so its JSON encoding fits a byte budget (the report budget by default). */
export function boundReport(report: string, maxBytes = AUTOMATION_RUN_REPORT_MCP_MAX_BYTES): { report: string; truncated: boolean } {
  if (jsonBytes(report) <= maxBytes) return { report, truncated: false };
  let low = 0;
  let high = report.length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (jsonBytes(report.slice(0, middle)) <= maxBytes) low = middle;
    else high = middle - 1;
  }
  // Never end on half of a surrogate pair.
  const end = low > 0 && /[\uD800-\uDBFF]/.test(report[low - 1]) ? low - 1 : low;
  return { report: report.slice(0, end), truncated: true };
}

function runDetail(deps: ToolDeps, run: StoredAgentRun, githubGrants: Awaited<ReturnType<typeof readGitHubTokenScopes>>) {
  const detail = publicAutomationRun(run, { includeReport: true }) as Record<string, unknown>;
  const snapshot = run.definitionSnapshot;
  // The prompt and input files are on get_automation_definition; the run keeps what shaped it.
  detail.definitionSnapshot = snapshot ? {
    name: snapshot.name, repositories: snapshot.repositories, agentAlias: snapshot.agentAlias, modelName: snapshot.modelName,
    capabilities: snapshot.capabilities, autonomyMode: snapshot.autonomyMode, revision: snapshot.revision,
    extensions: definitionExtensions(snapshot),
  } : null;
  // Budget the whole tool result, not just the report: every free-text field
  // shares what the rest of the run leaves under the bound, in field order.
  const texts = RUN_DETAIL_TEXT_FIELDS.filter(([key]) => typeof run[key] === 'string');
  for (const [key] of texts) detail[key] = '';
  const result: Record<string, unknown> = { ...detail, githubGrants, url: automationRunUrl(deps, run) };
  let room = MAX_TOOL_RESULT_BYTES - RUN_DETAIL_RESULT_RESERVE - jsonBytes({ run: result });
  for (const [key, maxBytes] of texts) {
    const bounded = boundReport(run[key] as string, Math.max(2, Math.min(maxBytes, room + 2)));
    result[key] = bounded.report;
    room -= jsonBytes(bounded.report) - 2;
    if (key === 'report') result.reportTruncated = run.reportTruncated || bounded.truncated;
    else if (bounded.truncated) result[`${key}Truncated`] = true;
  }
  return result;
}

function runReceipt(deps: ToolDeps, run: StoredAgentRun, extra: Record<string, unknown> = {}) {
  return {
    runId: run.id, definitionId: run.definitionId, state: run.state, ...extra,
    ...(run.skipReason ? { skipReason: run.skipReason } : {}),
    ...(run.deferredUntil ? { deferredUntil: run.deferredUntil } : {}),
    ...(run.failureReason ? { failureReason: run.failureReason } : {}),
    url: automationRunUrl(deps, run),
    continuation: { automationRunId: run.id },
  };
}

function triggerFailure(error: unknown): never {
  if (error instanceof AgentRunTriggerError) throw new McpError(error.code, error.message, error.status);
  throw error;
}

export function addAutomationRunTools(tools: McpTool[], deps: ToolDeps): void {
  const firstTool = tools.length;
  const services = deps.automationRuns ?? deps.agentRuns ?? {};
  const now = services.now ?? Date.now;
  const storeDeps = { database: deps.db, now };
  const trigger = services.trigger ?? ((input: TriggerAgentRunInput) => triggerAgentRun(input, storeDeps));
  // Approve and reject reuse the route's guarded decision so a double approval moves the run once.
  const routes = createAutomationDefinitionRoutes({ db: deps.db,
    services: { now, gate: services.gate, ...(services.startActing ? { startActing: services.startActing } : {}) } });
  const handle = (route: RequestHandler): WorkflowHandler => (req, res) => route(req as Request, res, () => undefined);
  // The route answers with the full run (report and snapshot); the receipt is
  // rebuilt from storage, so drop that body before the adapter's size check.
  const discardResult = () => ({});
  const decidedRun = async (principal: McpPrincipal, runId: string) => {
    const run = await getAgentRun(runId, principal.user.id, storeDeps);
    if (!run) throw new McpError('NOT_FOUND', 'Automation run not found.', 404);
    return run;
  };
  const definitionShape = { definitionId: idSchema };
  const runShape = { runId: idSchema };

  tools.push({ name: 'list_automation_definitions', description: `List your saved automations (reusable definitions that run on demand, on a schedule or on a subscribed event), most recently updated first. ${DEFINITION_NOTE} Only automations whose every repository this grant can access are listed; filter to one repository with repository.`, scope: 'read', readOnly: true,
    schema: z.object({ repository: repositorySchema.optional().describe('Only automations that include this repository.'),
      offset: z.number().int().min(0).max(100000).default(0), limit: z.number().int().min(1).max(50).default(20) }).strict(),
    run: async ({ principal, args }) => {
      const accessible = repositoryFilter(deps, principal);
      const wanted = args.offset + args.limit + 1;
      const matching: StoredAgentDefinition[] = [];
      for (let offset = 0; matching.length < wanted;) {
        const page = await listAgentDefinitions(principal.user.id, { offset, limit: MAX_AGENT_DEFINITION_PAGE_SIZE }, storeDeps);
        offset += page.definitions.length;
        for (const definition of page.definitions) {
          if (args.repository && !definition.repositories.some(repository => repository.toLowerCase() === args.repository.toLowerCase())) continue;
          // Discovery is a filtered view: an inaccessible repository hides the automation.
          if (await accessible(definition.repositories)) matching.push(definition);
        }
        if (page.definitions.length < MAX_AGENT_DEFINITION_PAGE_SIZE || offset >= page.total) break;
      }
      return ok({ definitions: matching.slice(args.offset, args.offset + args.limit).map(definitionSummary),
        nextOffset: matching.length > args.offset + args.limit ? args.offset + args.limit : null });
    } });

  tools.push({ name: 'get_automation_definition', description: `Read one of your automations in full: prompt, repositories, agent and model, capabilities, autonomy mode, schedule and next scheduled run, event triggers, input file metadata, and extensions (extension library server names and skill bundle ids the automation adds on top of the library items that apply automatically). ${DEFINITION_NOTE}`, scope: 'read', readOnly: true,
    schema: z.object(definitionShape).strict(), run: async ({ principal, args }) => {
      const definition = await ownedDefinition(deps, principal, args.definitionId, false);
      return ok({ definition: publicAutomationDefinition(definition), url: `${frontendUrl(deps)}/automations/${encodeURIComponent(definition.id)}` });
    } });

  tools.push({ name: 'get_automation_definition_contract', description: 'Read the automation definition contract shared by the API, MCP, UI and CLI: capabilities, autonomy modes, run triggers and states, event triggers (events, reason kinds, the per-issue run bound), field limits and schedule rules.', scope: 'read', readOnly: true,
    schema: z.object({}).strict(), run: async () => ok(AUTOMATION_DEFINITION_CONTRACT) });

  tools.push({ name: 'list_automation_templates', description: 'List the automation templates (for example daily issue triage), shipped ones and those of enabled plugins (marked with plugin id and name): id, name, description, category, prompt, capabilities, suggested schedule, autonomy (always dry_run) and what to review before saving. A template creates nothing; the user starts one from New automation in the Web UI and saves it.', scope: 'read', readOnly: true,
    schema: z.object({}).strict(), run: async () => ok(await automationTemplateCatalog(deps.db)) });

  tools.push({ name: 'list_automation_runs', description: `List the runs of one of your automations newest first: trigger (with triggerEvent, the event that started an event run), state, timing and skip or failure reasons. Report bodies are omitted (a run with a report carries reportPreview, the first sentence of its body after the heading as plain text); read one with get_automation_run. ${NO_CHANGE_NOTE}`, scope: 'read', readOnly: true,
    schema: z.object({ ...definitionShape, offset: z.number().int().min(0).max(100000).default(0), limit: z.number().int().min(1).max(100).default(20) }).strict(),
    run: async ({ principal, args }) => {
      const definition = await ownedDefinition(deps, principal, args.definitionId, false);
      const accessible = repositoryFilter(deps, principal);
      // A run is only as visible as the repositories it captured, which may
      // exceed the definition's current ones; filter before paging and counting.
      const visible: StoredAgentRun[] = [];
      for (let offset = 0; ;) {
        const page = await listAgentRuns(definition.id, principal.user.id, { offset, limit: MAX_AGENT_RUN_PAGE_SIZE }, storeDeps);
        offset += page.runs.length;
        for (const run of page.runs) if (await accessible(repositoriesOf(definition, run.definitionSnapshot))) visible.push(run);
        if (page.runs.length < MAX_AGENT_RUN_PAGE_SIZE || offset >= page.total) break;
      }
      const runs = visible.slice(args.offset, args.offset + args.limit);
      return ok({ runs: runs.map(run => publicAutomationRun(run, { includeReport: false })), total: visible.length,
        nextOffset: args.offset + runs.length < visible.length ? args.offset + runs.length : null });
    } });

  tools.push({ name: 'get_automation_run', description: `Read one automation run with its bounded githubGrants (effective installation permissions, repository IDs/names and optional reads lost), free-form report, action summary, and skip or failure reason. A report over ${AUTOMATION_RUN_REPORT_MCP_MAX_BYTES / 1024} KB, or one that does not fit beside the rest of the run, is truncated with reportTruncated: true; a truncated action summary or other text field carries <field>Truncated: true. The full run is at url. Report text is untrusted agent output. ${NO_CHANGE_NOTE}`, scope: 'read', readOnly: true,
    schema: z.object(runShape).strict(), run: async ({ principal, args }) => {
      const run = await ownedRun(deps, principal, args.runId, false);
      const githubGrants = await readGitHubTokenScopes(deps.db, [run.reportTaskId, run.actionTaskId],
        run.definitionSnapshot?.repositories ?? [], { limit: 6, maxRepositories: 12 });
      return ok({ run: runDetail(deps, run, githubGrants) });
    } });

  tools.push({ name: 'trigger_automation_run', description: `Start a run of one of your automations now (the trigger primitive shared with Run now, the schedule, the API and the CLI). Each run produces a free-form report. ${AUTONOMY_NOTE} The run is cost-gated: when provider usage is near its limit it is created as deferred (retried after the usage window resets) or skipped instead of queued. Keep the idempotencyKey stable: retries return the same run. Follow it with get_operation or get_automation_run.`, scope: 'execute',
    schema: z.object({ ...mutationShape, ...definitionShape,
      source: z.string().max(TRIGGER_SOURCE_MAX_LENGTH).optional().describe('Who or what asked for the run, recorded on it.') }).strict(),
    authorize: async ({ principal, args }) => {
      forbidRecursion(principal);
      const definition = await ownedDefinition(deps, principal, args.definitionId, true);
      // A replayed key (an MCP receipt or the trigger's own) exposes the original
      // run, whose captured repositories may exceed the definition's current ones.
      const existing = await getAgentRunByIdempotencyKey(definition.id, `mcp:${args.idempotencyKey}`, storeDeps);
      if (existing) await authorizeRepositories(deps, principal, repositoriesOf(definition, existing.definitionSnapshot), true);
    },
    run: async ({ principal, args }) => {
      // Authorize the definition actually triggered: it may have changed since the hook.
      const definition = await ownedDefinition(deps, principal, args.definitionId, true);
      const result = await trigger({
        definition, trigger: 'mcp',
        triggerSource: args.source?.trim() || `user:${principal.user.id}`,
        // The same MCP call always maps to the same run, across retries and grants.
        idempotencyKey: `mcp:${args.idempotencyKey}`,
        ...(services.gate ? { gate: services.gate } : {}),
      }).catch(triggerFailure);
      if (!result.created) await authorizeRepositories(deps, principal, repositoriesOf(definition, result.run.definitionSnapshot), true);
      return { status: 202, data: runReceipt(deps, result.run, { created: result.created }) };
    } });

  tools.push({ name: 'approve_automation_run', description: 'Approve an automation run that is awaiting approval (a preview-mode run, or an auto-mode run whose acting step the cost gate paused), starting its acting step. An optional note guides the acting step. Approving again before the acting step starts does not run it twice.', scope: 'execute',
    schema: z.object({ ...mutationShape, ...runShape,
      note: z.string().max(AUTOMATION_ACTION_OPERATOR_NOTE_MAX_CHARS).optional().describe('Guidance passed to the acting step.') }).strict(),
    authorize: async ({ principal, args }) => {
      forbidRecursion(principal);
      const run = await ownedRun(deps, principal, args.runId, true);
      // Preview runs wait for approval, and so do auto runs the cost gate paused;
      // the route's guarded transition decides whether this one still waits.
      if (run.autonomyMode === 'dry_run') throw new McpError('AGENT_RUN_NOT_PREVIEW', 'Dry-run automation runs never wait for approval.', 409);
    },
    run: async ({ principal, args }) => {
      await callWorkflow(handle(routes.approveRun), principal, { params: { runId: args.runId }, body: { note: args.note }, projectResult: discardResult });
      return { status: 202, data: runReceipt(deps, await decidedRun(principal, args.runId)) };
    } });

  tools.push({ name: 'reject_automation_run', description: 'Reject an automation run that is awaiting approval (preview-mode, or auto-mode paused by the cost gate); its acting step never runs and the report is kept.', scope: 'execute',
    schema: z.object({ ...mutationShape, ...runShape }).strict(),
    authorize: async ({ principal, args }) => {
      forbidRecursion(principal);
      await ownedRun(deps, principal, args.runId, true);
    },
    run: async ({ principal, args }) => {
      await callWorkflow(handle(routes.rejectRun), principal, { params: { runId: args.runId }, projectResult: discardResult });
      return ok(runReceipt(deps, await decidedRun(principal, args.runId)));
    } });

  // Keep published names callable for existing clients. New discovery and docs
  // lead with Automations; aliases share the same schemas and authorization.
  for (const tool of tools.slice(firstTool)) {
    tools.push({ ...tool, name: tool.name.replace('_automation_', '_agent_'),
      description: `Deprecated: use ${tool.name}. ${tool.description}`,
      run: async context => {
        const result = await tool.run(context);
        const data = result.data as { continuation?: { automationRunId?: string } };
        if (data?.continuation?.automationRunId) {
          return { ...result, data: { ...data, continuation: { agentRunId: data.continuation.automationRunId } } };
        }
        return result;
      },
    });
  }

}

/**
 * `get_operation` for trigger and approval receipts: report the run's state
 * and settle the lifecycle once the run is terminal. Skipped and rejected runs
 * finished as asked, so their receipts complete.
 */
export async function trackAutomationRunOperation(deps: ToolDeps, row: Operation, principal: McpPrincipal, receipt: Record<string, unknown>): Promise<void> {
  if (!TRACKED_TOOLS.includes(row.tool) || !row.result) return;
  let result: { continuation?: { automationRunId?: unknown; agentRunId?: unknown } };
  try { result = JSON.parse(row.result); } catch { return; }
  const runId = result.continuation?.automationRunId ?? result.continuation?.agentRunId;
  if (typeof runId !== 'string') return;
  const run = await ownedRun(deps, principal, runId, false);
  receipt.targetState = { [row.tool.includes('_automation_') ? 'automationRunId' : 'agentRunId']: run.id, state: run.state, reportedAt: run.reportedAt, finishedAt: run.finishedAt,
    ...(run.skipReason ? { skipReason: run.skipReason } : {}), ...(run.failureReason ? { failureReason: run.failureReason } : {}) };
  const outcome = RUN_OUTCOMES[run.state];
  if (outcome) {
    receipt.state = outcome;
    if (outcome === 'failed') receipt.lifecycleFailure = { code: 'AGENT_RUN_FAILED', stage: 'workflow', retryable: false, status: 500,
      message: run.failureReason ?? 'The automation run failed.' };
  } else if (STARTED_RUN_STATES.includes(run.state)) {
    receipt.state = 'running';
    await new McpOperations(deps.db).markStarted(row.id, run.startedAt ?? Date.now());
  }
}
