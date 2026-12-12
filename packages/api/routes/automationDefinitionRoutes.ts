import { automationTemplateCatalog } from '../../core/src/plugins/pluginTemplates.js';
import { ExtensionLibraryStore } from '../../core/src/extensions/extensionProfileStore.js';
/* eslint-disable max-lines -- automation definitions, their input files and their runs share one owner-scoped HTTP boundary */
import path from 'node:path';
import fs from 'fs-extra';
import type { Request, RequestHandler, Response } from 'express';
import type { Knex } from 'knex';
import type { RedisClientType } from 'redis';
import {
  AttachmentService,
  changeAgentDefinitionAttachments,
  createAgentDefinition,
  createAgentRunCostGate,
  deleteAgentDefinitionUnlessRunInStates,
  enqueueAgentRunActionOrFail,
  evaluateProviderCapacity,
  findUnproductiveScheduledStreak,
  findUnproductiveStreakNotification,
  getAgentDefinition,
  getAgentRun,
  readGitHubTokenScopes,
  listAgentDefinitions,
  listAgentRuns,
  loadUsagePauseThreshold,
  logger,
  pauseScheduleForUnproductiveStreak,
  transitionAgentRun,
  triggerAgentRun,
  updateAgentDefinition,
  validateAgentDefinitionRuntime,
  type AgentDefinitionPatch,
  type AgentDefinitionWriteGuard,
  type AgentRunGate,
  type Attachment,
  type MulterFile,
  type ProviderCapacity,
  type StoredAgentDefinition,
  type StoredAgentRun,
  type TriggerAgentRunInput,
  type TriggerAgentRunResult,
} from '@propr/core';
import {
  AUTOMATION_ACTION_OPERATOR_NOTE_MAX_CHARS,
  AUTOMATION_DEFINITION_CONTRACT,
  automationReportPreview,
  automationRunNoChangeReason,
  hasAutomationExtensions,
  type AutomationExtensions,
  DEFAULT_AUTOMATION_PREVIOUS_REPORTS,
  MAX_AUTOMATION_ATTACHMENTS,
  normalizeAutomationEventTriggers,
  validateAutomationDefinitionInput,
  validateAutomationEventTriggerScope,
  type AutomationDefinitionInput,
  type AutomationRunState,
  type AutomationRunTrigger,
} from '@propr/shared';
import {
  handleGitHubRepositoryAccessError,
  resolveGitHubMetadataToken,
  verifyGitHubRepositoryAccess,
} from '../githubMetadataAuth.js';
import { stopTaskExecution, type StopTaskExecutionResult } from './dockerRoutes.js';
import { evaluateUnproductiveStreakQuietly } from '../../../src/jobs/agentRuns/unproductiveStreak.js';
import { goalAttachmentUpload } from './plannerRoutes.js';
import { publicGoalAttachments, removeTemporaryGoalUploads } from '../services/goalAttachmentService.js';
import { attachCreator, projectCreator, rememberCreator } from '../services/creatorProjection.js';

/**
 * REST surface for Automations: definitions, their input files and their runs.
 * `/api/agents/*` belongs to coding-agent operations, so Automations live under
 * `/api/automation-definitions` and `/api/automation-runs`.
 *
 * Every route is owner-scoped: another user's definition or run answers 404,
 * never 403, so existence is not leaked. Handlers stay thin; the core stores
 * and `triggerAgentRun` do the work.
 */

export const AUTOMATION_DEFINITION_ATTACHMENT_ROOT = path.join(process.cwd(), 'storage', 'agent-definitions');

/** Triggers a REST caller may name; `schedule` and `event` belong to the daemon, `mcp` to MCP. */
const REST_AGENT_RUN_TRIGGERS = ['manual', 'api', 'cli'] as const satisfies readonly AutomationRunTrigger[];
const TRIGGER_SOURCE_MAX_LENGTH = 255;
const IDEMPOTENCY_KEY_MAX_LENGTH = 255;
/** Runs that own a live agent container; their definition cannot be deleted under them. */
const ACTIVE_AGENT_RUN_STATES: readonly AutomationRunState[] = ['running', 'acting'];
const CANCELLABLE_AGENT_RUN_STATES: readonly AutomationRunState[] = ['queued', 'deferred', 'running', 'awaiting_approval', 'acting'];
/** Cancel retries when the run keeps moving between the read and the guarded transition. */
const MAX_CANCEL_ATTEMPTS = 5;

type StopTask = (taskId: string, options: Parameters<typeof stopTaskExecution>[1]) => Promise<StopTaskExecutionResult>;

export interface AutomationDefinitionRouteServices {
  verifyAccess?: (repository: string, accessToken: string) => Promise<void>;
  resolveToken?: (req: Request) => Promise<string>;
  trigger?: (input: TriggerAgentRunInput) => Promise<TriggerAgentRunResult>;
  validateRuntime?: (definition: StoredAgentDefinition) => Promise<string | null>;
  stopTask?: StopTask;
  /** Cost gate for triggered runs; defaults to the Agent Tank usage gate (`manual` always proceeds). */
  gate?: AgentRunGate;
  /** Current provider capacity for a definition, with the pause threshold it was judged against. */
  evaluateCapacity?: (definition: StoredAgentDefinition) => Promise<{ capacity: ProviderCapacity; threshold: number }>;
  processUpload?: (file: MulterFile, definitionId: string) => Promise<Attachment>;
  removeTemporaryUploads?: (files: readonly MulterFile[]) => Promise<void>;
  removeAttachmentFiles?: (definitionId: string, attachments: readonly Attachment[] | 'all') => Promise<void>;
  /** Enqueues the acting step of an approved run, failing the run when that is impossible. */
  startActing?: (run: StoredAgentRun, operatorNote: string | null) => Promise<StoredAgentRun>;
  /** Unproductive-streak check once a rejection or a cancellation makes a run's verdict final; never throws. */
  evaluateStreak?: (run: StoredAgentRun) => Promise<void>;
  now?: () => number;
}

export interface AutomationDefinitionRoutesDeps {
  db: Knex;
  /** Needed by the default `stopTask` to stop a running run's task. */
  redisClient?: RedisClientType;
  services?: AutomationDefinitionRouteServices;
}

class RouteError extends Error {
  constructor(readonly status: number, message: string, readonly code?: string) {
    super(message);
  }
}

/** Multer for automation input files: same types and limits as goal attachments, with a JSON 400 on rejection. */
export const automationDefinitionAttachmentUpload: RequestHandler = (req, res, next) => {
  goalAttachmentUpload(req, res, error => {
    if (!error) { next(); return; }
    const files = (Array.isArray(req.files) ? req.files : []) as MulterFile[];
    void removeTemporaryGoalUploads(files).finally(() => res.status(400).json({ error: (error as Error).message }));
  });
};

function ownerId(req: Request): string | null {
  return req.user?.id ? String(req.user.id) : null;
}

function requireOwner(req: Request): string {
  const owner = ownerId(req);
  if (!owner) throw new RouteError(401, 'Authentication required');
  return owner;
}

const sameExtensions = (left: AutomationExtensions | undefined, right: AutomationExtensions | undefined) => {
  const normalize = (value: AutomationExtensions | undefined) => JSON.stringify({ servers: [...(value?.servers ?? [])].sort(), skills: [...(value?.skills ?? [])].sort() });
  return normalize(left) === normalize(right);
};

const addedExtensions = (next: AutomationExtensions, current: AutomationExtensions | undefined): AutomationExtensions => ({
  servers: next.servers.filter(name => !current?.servers.includes(name)),
  skills: next.skills.filter(id => !current?.skills.includes(id)),
});
const addsExtensions = (next: AutomationExtensions, current: AutomationExtensions | undefined) => hasAutomationExtensions(addedExtensions(next, current));

const extensionRouteError = (error: unknown): RouteError => {
  const status = (error as { status?: number }).status;
  return new RouteError(typeof status === 'number' && status < 500 ? status : 400, (error as Error).message);
};

/**
 * Adding library items to an automation is instance extension administration:
 * the same durable administrator with instance.manage_settings that manages the
 * library, over the preflight-protected JSON contract. Every named item must exist.
 */
async function authorizeAutomationExtensions(req: Request, database: Knex, extensions: AutomationExtensions): Promise<void> {
  if (req.get('X-ProPR-Extensions') !== '1') throw new RouteError(403, 'Extension changes require a preflight-protected request');
  if (req.authorization?.role !== 'admin' || !req.authorization.permissions.includes('instance.manage_settings')) throw new RouteError(403, 'Instance settings administration is required to change automation extensions');
  const store = new ExtensionLibraryStore(database);
  try {
    await store.authorize(requireOwner(req));
    await store.assertItemsExist(extensions);
  } catch (error) {
    throw extensionRouteError(error);
  }
}

/**
 * The check above runs before the definition is written, with awaited
 * validation in between, so a library removal could land in that window.
 * This guard repeats it in the transaction that writes the definition, under
 * the library's write lock, for the items added relative to the definition
 * read there. Additions the request was not authorized for, because the stored
 * definition changed since it was read, are refused.
 */
function automationExtensionsGuard(database: Knex, actor: string, extensions: AutomationExtensions, authorized: boolean): AgentDefinitionWriteGuard {
  return async (trx, current) => {
    const added = addedExtensions(extensions, current?.extensions);
    if (!hasAutomationExtensions(added)) return;
    if (!authorized) throw new RouteError(409, 'Automation definition was changed concurrently; reload and retry');
    try {
      await new ExtensionLibraryStore(database).assertAdditionInTransaction(trx, actor, added);
    } catch (error) {
      throw extensionRouteError(error);
    }
  };
}

function sendError(res: Response, error: unknown, fallback: string): void {
  const status = (error as { status?: unknown })?.status;
  if (typeof status === 'number' && status >= 400 && status < 500) {
    const code = (error as { code?: unknown }).code;
    res.status(status).json({ error: (error as Error).message, ...(typeof code === 'string' ? { code } : {}) });
    return;
  }
  logger.error({ err: error }, fallback);
  res.status(500).json({ error: fallback });
}

function parsePage(query: Request['query']): { limit?: number; offset?: number } {
  const page: { limit?: number; offset?: number } = {};
  for (const key of ['limit', 'offset'] as const) {
    const raw = query[key];
    if (raw === undefined) continue;
    const value = typeof raw === 'string' && /^\d+$/.test(raw) ? Number(raw) : Number.NaN;
    if (!Number.isSafeInteger(value) || (key === 'limit' && value < 1)) {
      throw new RouteError(400, `${key} must be a ${key === 'limit' ? 'positive' : 'non-negative'} integer`);
    }
    page[key] = value;
  }
  return page;
}

function has(body: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(body, key) && body[key] !== undefined;
}

/** Map the shared input contract onto the store's columns; only present fields are mapped. */
export function automationDefinitionInputToPatch(body: Partial<AutomationDefinitionInput>): AgentDefinitionPatch {
  const input = body as Record<string, unknown>;
  const patch: AgentDefinitionPatch = {};
  if (Object.prototype.hasOwnProperty.call(input, 'extensions')) patch.extensions = body.extensions ?? { servers: [], skills: [] };
  if (has(input, 'name')) patch.name = body.name!.trim();
  if (has(input, 'description')) patch.description = body.description?.trim() || null;
  if (has(input, 'prompt')) patch.prompt = body.prompt;
  if (has(input, 'repositories')) patch.repositories = body.repositories;
  if (has(input, 'capabilities')) patch.capabilities = body.capabilities;
  if (has(input, 'autonomy')) patch.autonomyMode = body.autonomy;
  if (has(input, 'enabled')) patch.enabled = body.enabled;
  if (has(input, 'agentId')) patch.agentAlias = body.agentId ?? null;
  if (has(input, 'model')) patch.modelName = body.model ?? null;
  if (has(input, 'previousReportCount')) {
    patch.previousReportsLimit = body.previousReportCount;
    patch.includePreviousReports = body.previousReportCount! > 0;
  }
  return Object.assign(patch, triggerInputToPatch(body));
}

/** The fields that decide when the definition runs: schedule, its pause opt-in and event triggers. */
function triggerInputToPatch(body: Partial<AutomationDefinitionInput>): AgentDefinitionPatch {
  const input = body as Record<string, unknown>;
  const patch: AgentDefinitionPatch = {};
  if (has(input, 'schedule')) {
    patch.scheduleCron = body.schedule ?? null;
    patch.scheduleEnabled = body.schedule != null;
  }
  if (has(input, 'pauseWhenUnproductive')) patch.pauseWhenUnproductive = body.pauseWhenUnproductive;
  if (has(input, 'eventTriggers')) patch.eventTriggers = normalizeAutomationEventTriggers(body.eventTriggers);
  return patch;
}

/** Fields that change whether the definition can run against the live configuration. */
const RUNTIME_FIELDS: readonly (keyof AgentDefinitionPatch)[] = ['repositories', 'agentAlias', 'modelName', 'capabilities', 'autonomyMode', 'enabled', 'extensions'];

function sameRepositories(left: readonly string[], right: readonly string[]): boolean {
  const normalize = (repositories: readonly string[]) => [...new Set(repositories.map(repository => repository.toLowerCase()))].sort();
  return JSON.stringify(normalize(left)) === JSON.stringify(normalize(right));
}

/** Stored paths are server internals; clients only see attachment metadata. */
export function publicAutomationDefinition(definition: StoredAgentDefinition) {
  return { ...definition, attachments: publicGoalAttachments(definition.attachments) };
}

/** The public projection with its creator resolved from the profile cache. */
async function attributedAgentDefinition(definition: StoredAgentDefinition) {
  return { ...publicAutomationDefinition(definition), createdBy: await projectCreator(definition.ownerId) };
}

/**
 * A run as clients see it. `reportHash`, `reportNovelty` and `actingMutations`
 * are stored flags; `noChangeReason` derives from them (null when the run
 * produced something or has no flags) so every client shows the same badge.
 * The list form drops the report and carries `reportPreview`, the first
 * sentence of its body after the heading in plain text, when the run has one.
 */
export function publicAutomationRun(run: StoredAgentRun, { includeReport }: { includeReport: boolean }) {
  const snapshot = run.definitionSnapshot ? publicAutomationDefinition(run.definitionSnapshot) : null;
  const noChangeReason = automationRunNoChangeReason(run);
  // Whether the acting step's count is still being settled is worker bookkeeping, not a run flag.
  const visible: Partial<StoredAgentRun> = { ...run };
  delete visible.actingMutationsPending;
  if (includeReport) return { ...visible, noChangeReason, definitionSnapshot: snapshot };
  // History rows stay light: the report and the definition snapshot are only in the run detail;
  // a one-line preview of the report stands in for it.
  const reportPreview = automationReportPreview(run.report);
  const summary: Partial<StoredAgentRun> & { noChangeReason: typeof noChangeReason; reportPreview?: string } = {
    ...visible, noChangeReason, ...(reportPreview ? { reportPreview } : {}),
  };
  delete summary.report;
  delete summary.definitionSnapshot;
  return summary;
}

async function defaultProcessUpload(file: MulterFile, definitionId: string): Promise<Attachment> {
  return AttachmentService.processUpload(file, definitionId, {
    storageRoot: AUTOMATION_DEFINITION_ATTACHMENT_ROOT,
    persistAttachment: async () => undefined,
  });
}

function attachmentPath(definitionId: string, attachment: Attachment): string | null {
  const directory = path.join(AUTOMATION_DEFINITION_ATTACHMENT_ROOT, path.basename(definitionId));
  const resolved = path.resolve(process.cwd(), attachment.storedPath);
  return resolved.startsWith(`${directory}${path.sep}`) ? resolved : null;
}

async function defaultRemoveAttachmentFiles(definitionId: string, attachments: readonly Attachment[] | 'all'): Promise<void> {
  if (attachments === 'all') {
    await fs.remove(path.join(AUTOMATION_DEFINITION_ATTACHMENT_ROOT, path.basename(definitionId)));
    return;
  }
  await Promise.all(attachments.map(attachment => {
    const file = attachmentPath(definitionId, attachment);
    return file ? fs.remove(file).catch(() => undefined) : undefined;
  }));
}

/** A subscription stays within the definition's repositories, which the definition must name. */
function requireEventTriggerScope(definition: Pick<StoredAgentDefinition, 'eventTriggers' | 'repositories'>): void {
  const error = validateAutomationEventTriggerScope(definition.eventTriggers, definition.repositories);
  if (error) throw new RouteError(400, error);
}

/** The scope check for an update that changes the subscriptions or the repositories they must stay within. */
function requirePatchedEventTriggerScope(current: StoredAgentDefinition, patch: AgentDefinitionPatch): void {
  if (patch.eventTriggers === undefined && patch.repositories === undefined) return;
  requireEventTriggerScope({ eventTriggers: patch.eventTriggers ?? current.eventTriggers, repositories: patch.repositories ?? current.repositories });
}

/**
 * The revision an update is written onto: the one its checks read. Pinning it,
 * with or without the caller's `expectedRevision`, makes an edit committed while
 * those checks await fail with a 409 instead of being merged unchecked.
 */
function updateRevision(current: StoredAgentDefinition, expectedRevision: unknown): number {
  if (expectedRevision !== undefined && expectedRevision !== current.revision) {
    throw new RouteError(409, `Automation definition was changed (revision ${current.revision}, expected ${String(expectedRevision)}); reload and retry`);
  }
  return current.revision;
}

function requestedTrigger(req: Request, body: Record<string, unknown>): AutomationRunTrigger {
  if (body.trigger === undefined || body.trigger === null) {
    return req.authenticationMethod === 'session' ? 'manual' : 'api';
  }
  if (!REST_AGENT_RUN_TRIGGERS.includes(body.trigger as typeof REST_AGENT_RUN_TRIGGERS[number])) {
    throw new RouteError(400, `trigger must be one of: ${REST_AGENT_RUN_TRIGGERS.join(', ')}`);
  }
  return body.trigger as AutomationRunTrigger;
}

function requestIdempotencyKey(req: Request): string | null {
  const key = req.get('Idempotency-Key');
  if (key === undefined || key === '') return null;
  if (key.length > IDEMPOTENCY_KEY_MAX_LENGTH) {
    throw new RouteError(400, `Idempotency-Key must be at most ${IDEMPOTENCY_KEY_MAX_LENGTH} characters`);
  }
  return key;
}

function operatorNote(body: Record<string, unknown>): string | null {
  if (body.note === undefined || body.note === null) return null;
  if (typeof body.note !== 'string' || body.note.length > AUTOMATION_ACTION_OPERATOR_NOTE_MAX_CHARS) {
    throw new RouteError(400, `note must be a string of at most ${AUTOMATION_ACTION_OPERATOR_NOTE_MAX_CHARS} characters`);
  }
  return body.note.trim() || null;
}

function requestBody(req: Request): Record<string, unknown> {
  const body: unknown = req.body ?? {};
  if (typeof body !== 'object' || Array.isArray(body)) throw new RouteError(400, 'Request body must be a JSON object');
  return body as Record<string, unknown>;
}

export function createAutomationDefinitionRoutes(deps: AutomationDefinitionRoutesDeps) {
  const database = deps.db;
  const services = deps.services ?? {};
  const now = services.now ?? Date.now;
  const storeDeps = { database, now };
  const verifyAccess = services.verifyAccess ?? ((repository: string, token: string) => verifyGitHubRepositoryAccess(repository, token));
  const resolveToken = services.resolveToken ?? ((req: Request) => resolveGitHubMetadataToken(req));
  const trigger = services.trigger ?? ((input: TriggerAgentRunInput) => triggerAgentRun(input, storeDeps));
  const validateRuntime = services.validateRuntime ?? ((definition: StoredAgentDefinition) => validateAgentDefinitionRuntime(definition));
  const stopTask: StopTask = services.stopTask ?? stopTaskExecution;
  const processUpload = services.processUpload ?? defaultProcessUpload;
  const removeTemporaryUploads = services.removeTemporaryUploads ?? removeTemporaryGoalUploads;
  const removeAttachmentFiles = services.removeAttachmentFiles ?? defaultRemoveAttachmentFiles;
  const gate = services.gate ?? createAgentRunCostGate({ now });
  const evaluateCapacity = services.evaluateCapacity ?? (async (definition: StoredAgentDefinition) => {
    const threshold = await loadUsagePauseThreshold();
    const capacity = await evaluateProviderCapacity(definition.agentAlias, threshold, { modelName: definition.modelName, now });
    return { capacity, threshold };
  });
  const startActing = services.startActing
    ?? ((run: StoredAgentRun, note: string | null) => enqueueAgentRunActionOrFail(run, { ...storeDeps, operatorNote: note }));
  const evaluateStreak = services.evaluateStreak ?? ((run: StoredAgentRun) => evaluateUnproductiveStreakQuietly(run, {
    findStreak: (definitionId, threshold) => findUnproductiveScheduledStreak(definitionId, threshold, storeDeps),
    getDefinition: (definitionId, owner) => getAgentDefinition(definitionId, owner, storeDeps),
    pauseSchedule: (definitionId, pause) => pauseScheduleForUnproductiveStreak(definitionId, pause, storeDeps),
    findNotification: key => findUnproductiveStreakNotification(key, storeDeps),
  }));

  /**
   * The user's GitHub grant must be able to read every repository, exactly
   * like planner context repositories. Returns false when the response was
   * already sent (inaccessible repository or missing authorization).
   */
  async function verifyRepositories(req: Request, res: Response, repositories: readonly string[]): Promise<boolean> {
    if (repositories.length === 0) return true;
    try {
      const token = await resolveToken(req);
      for (const repository of repositories) await verifyAccess(repository, token);
      return true;
    } catch (error) {
      if (await handleGitHubRepositoryAccessError(req, res, error)) return false;
      throw error;
    }
  }

  async function requireDefinition(req: Request, owner: string): Promise<StoredAgentDefinition> {
    const definition = await getAgentDefinition(String(req.params.id), owner, storeDeps);
    if (!definition) throw new RouteError(404, 'Automation not found');
    return definition;
  }

  async function requireRuntimeValid(definition: StoredAgentDefinition): Promise<void> {
    const invalid = await validateRuntime(definition);
    if (invalid) throw new RouteError(400, invalid, 'AGENT_INVALID');
  }

  function handler(fallback: string, run: (req: Request, res: Response) => Promise<void>): RequestHandler {
    return async (req, res) => {
      try {
        await run(req, res);
      } catch (error) {
        if (!res.headersSent) sendError(res, error, fallback);
      }
    };
  }

  const list = handler('Failed to list automation definitions', async (req, res) => {
    const owner = requireOwner(req);
    const page = await listAgentDefinitions(owner, parsePage(req.query), storeDeps);
    // One profile read for the page: the creator of every definition is resolved together.
    const definitions = await attachCreator(page.definitions.map(publicAutomationDefinition), 'ownerId');
    res.json({ ...page, definitions });
  });

  const contract = handler('Failed to load the automation definition contract', async (req, res) => {
    requireOwner(req);
    res.json(AUTOMATION_DEFINITION_CONTRACT);
  });

  /** The template catalog: shipped templates and those of enabled plugins (marked with `plugin`). A template only prefills the new-automation form and creates nothing. */
  const templates = handler('Failed to load the automation template catalog', async (req, res) => {
    requireOwner(req);
    res.json(await automationTemplateCatalog(database));
  });

  const create = handler('Failed to create automation definition', async (req, res) => {
    const owner = requireOwner(req);
    const body = requestBody(req);
    const validationError = validateAutomationDefinitionInput(body);
    if (validationError) throw new RouteError(400, validationError);
    const patch = automationDefinitionInputToPatch(body as unknown as AutomationDefinitionInput);
    const input = {
      ownerId: owner,
      ...patch,
      name: patch.name!,
      prompt: patch.prompt!,
      previousReportsLimit: patch.previousReportsLimit ?? DEFAULT_AUTOMATION_PREVIOUS_REPORTS,
      includePreviousReports: patch.includePreviousReports ?? DEFAULT_AUTOMATION_PREVIOUS_REPORTS > 0,
    };

    // Check the would-be definition against the live config before it exists.
    const timestamp = now();
    const candidate: StoredAgentDefinition = {
      id: '', ownerId: owner, name: input.name, description: input.description ?? null,
      repositories: input.repositories ?? [], prompt: input.prompt, attachments: [],
      agentAlias: input.agentAlias ?? null, modelName: input.modelName ?? null,
      capabilities: input.capabilities ?? [...AUTOMATION_DEFINITION_CONTRACT.defaultCapabilities],
      includePreviousReports: input.includePreviousReports, previousReportsLimit: input.previousReportsLimit,
      scheduleCron: input.scheduleCron ?? null, scheduleTimezone: 'UTC', scheduleEnabled: input.scheduleEnabled ?? false,
      nextRunAt: null, autonomyMode: input.autonomyMode ?? AUTOMATION_DEFINITION_CONTRACT.defaultAutonomyMode,
      eventTriggers: input.eventTriggers ?? [],
      extensions: input.extensions ?? { servers: [], skills: [] }, pauseWhenUnproductive: input.pauseWhenUnproductive ?? false,
      enabled: input.enabled ?? true, revision: 0, createdAt: timestamp, updatedAt: timestamp,
    };
    const adding = hasAutomationExtensions(input.extensions);
    if (adding) await authorizeAutomationExtensions(req, database, input.extensions!);
    requireEventTriggerScope(candidate);
    await requireRuntimeValid(candidate);
    if (!await verifyRepositories(req, res, candidate.repositories)) return;

    const definition = await createAgentDefinition(input, {
      ...storeDeps,
      ...(adding ? { guard: automationExtensionsGuard(database, owner, input.extensions!, true) } : {}),
    });
    // Warm the profile cache so the new automation's creator renders with an avatar.
    await rememberCreator(req.user);
    res.status(201).json({ definition: await attributedAgentDefinition(definition) });
  });

  const get = handler('Failed to load automation definition', async (req, res) => {
    const definition = await requireDefinition(req, requireOwner(req));
    res.json({ definition: await attributedAgentDefinition(definition) });
  });

  const update = handler('Failed to update automation definition', async (req, res) => {
    const owner = requireOwner(req);
    const { expectedRevision, ...body } = requestBody(req);
    if (expectedRevision !== undefined && (!Number.isSafeInteger(expectedRevision) || Number(expectedRevision) < 0)) {
      throw new RouteError(400, 'expectedRevision must be a non-negative integer');
    }
    const validationError = validateAutomationDefinitionInput(body, { partial: true });
    if (validationError) throw new RouteError(400, validationError);
    const current = await requireDefinition(req, owner);
    const revision = updateRevision(current, expectedRevision);
    const patch = automationDefinitionInputToPatch(body as Partial<AutomationDefinitionInput>);
    // Adding items needs the extension administrator; removing some or all of them grants nothing new.
    const adding = patch.extensions != null && !sameExtensions(patch.extensions, current.extensions) && addsExtensions(patch.extensions, current.extensions);
    if (adding) await authorizeAutomationExtensions(req, database, patch.extensions!);

    requirePatchedEventTriggerScope(current, patch);
    if (RUNTIME_FIELDS.some(field => patch[field] !== undefined)) {
      await requireRuntimeValid({ ...current, ...patch } as StoredAgentDefinition);
    }
    if (patch.repositories !== undefined && !sameRepositories(patch.repositories, current.repositories)) {
      if (!await verifyRepositories(req, res, patch.repositories)) return;
    }

    const definition = await updateAgentDefinition(current.id, owner, patch, {
      ...storeDeps,
      expectedRevision: revision,
      ...(patch.extensions != null ? { guard: automationExtensionsGuard(database, owner, patch.extensions, adding) } : {}),
    });
    if (!definition) throw new RouteError(404, 'Automation not found');
    res.json({ definition: await attributedAgentDefinition(definition) });
  });

  const remove = handler('Failed to delete automation definition', async (req, res) => {
    const owner = requireOwner(req);
    const definition = await requireDefinition(req, owner);
    // The active-run check is part of the delete itself, so a run starting concurrently cannot be cascaded away.
    const outcome = await deleteAgentDefinitionUnlessRunInStates(definition.id, owner, ACTIVE_AGENT_RUN_STATES, storeDeps);
    if (outcome === 'run_active') {
      throw new RouteError(409, 'Automation has a run in progress; cancel it before deleting the automation', 'AGENT_RUN_ACTIVE');
    }
    if (outcome === 'not_found') throw new RouteError(404, 'Automation not found');
    await removeAttachmentFiles(definition.id, 'all').catch(error => {
      logger.warn({ definitionId: definition.id, err: error }, 'Failed to remove automation definition input files');
    });
    res.status(204).end();
  });

  const uploadAttachments = handler('Failed to upload automation input files', async (req, res) => {
    const files = (Array.isArray(req.files) ? req.files : req.file ? [req.file] : []) as MulterFile[];
    const processed: Attachment[] = [];
    try {
      const owner = requireOwner(req);
      const definition = await requireDefinition(req, owner);
      if (files.length === 0) throw new RouteError(400, 'No files uploaded');
      if (definition.attachments.length + files.length > MAX_AUTOMATION_ATTACHMENTS) {
        throw new RouteError(400, `An automation can have at most ${MAX_AUTOMATION_ATTACHMENTS} input files`);
      }
      for (const file of files) {
        try {
          processed.push(await processUpload(file, definition.id));
        } catch (error) {
          // Unsupported or binary content is the caller's fault.
          throw new RouteError(400, (error as Error).message);
        }
      }
      // Append to the list stored now, not the one read before processing, and re-check the limit against it.
      const changed = await changeAgentDefinitionAttachments(definition.id, owner, current => {
        if (current.length + processed.length > MAX_AUTOMATION_ATTACHMENTS) {
          throw new RouteError(400, `An automation can have at most ${MAX_AUTOMATION_ATTACHMENTS} input files`);
        }
        return [...current, ...processed];
      }, storeDeps);
      if (!changed) throw new RouteError(404, 'Automation not found');
      const updated = changed.definition;
      const added = new Set(processed.map(attachment => attachment.id));
      res.status(201).json({
        definition: await attributedAgentDefinition(updated),
        attachments: publicGoalAttachments(updated.attachments.filter(attachment => added.has(attachment.id))),
      });
    } catch (error) {
      if (processed.length > 0) await removeAttachmentFiles(String(req.params.id), processed).catch(() => undefined);
      throw error;
    } finally {
      await removeTemporaryUploads(files).catch(() => undefined);
    }
  });

  const deleteAttachment = handler('Failed to remove automation input file', async (req, res) => {
    const owner = requireOwner(req);
    const definitionId = String(req.params.id);
    const attachmentId = String(req.params.attachmentId);
    let attachment: Attachment | undefined;
    // Remove from the list stored at write time so a concurrent change is not reverted.
    const changed = await changeAgentDefinitionAttachments(definitionId, owner, current => {
      attachment = current.find(candidate => candidate.id === attachmentId);
      if (!attachment) throw new RouteError(404, 'Attachment not found');
      return current.filter(candidate => candidate.id !== attachmentId);
    }, storeDeps);
    if (!changed || !attachment) throw new RouteError(404, 'Automation not found');
    // The file goes only once no stored list references it.
    await removeAttachmentFiles(definitionId, [attachment]);
    res.json({ definition: await attributedAgentDefinition(changed.definition) });
  });

  /** The trigger primitive over HTTP: run now, GitHub Actions, webhook relays and external cron. */
  const triggerRun = handler('Failed to trigger automation run', async (req, res) => {
    const owner = requireOwner(req);
    const body = requestBody(req);
    const runTrigger = requestedTrigger(req, body);
    if (body.source != null && (typeof body.source !== 'string' || body.source.length > TRIGGER_SOURCE_MAX_LENGTH)) {
      throw new RouteError(400, `source must be a string of at most ${TRIGGER_SOURCE_MAX_LENGTH} characters`);
    }
    const idempotencyKey = requestIdempotencyKey(req);
    const definition = await requireDefinition(req, owner);
    if (!await verifyRepositories(req, res, definition.repositories)) return;

    const result = await trigger({
      definition,
      trigger: runTrigger,
      triggerSource: (body.source as string | undefined)?.trim() || `user:${owner}`,
      idempotencyKey,
      gate,
    });
    res.status(result.created ? 202 : 200).json({ run: publicAutomationRun(result.run, { includeReport: true }), created: result.created });
  });

  /** Subscription capacity of the definition's agent, for the UI's usage warning before Run now. */
  const capacity = handler('Failed to load agent capacity', async (req, res) => {
    const definition = await requireDefinition(req, requireOwner(req));
    res.json(await evaluateCapacity(definition));
  });

  const listRuns = handler('Failed to list automation runs', async (req, res) => {
    const owner = requireOwner(req);
    const definition = await requireDefinition(req, owner);
    const page = await listAgentRuns(definition.id, owner, parsePage(req.query), storeDeps);
    res.json({ ...page, runs: page.runs.map(run => publicAutomationRun(run, { includeReport: false })) });
  });

  async function requireRun(req: Request, owner: string): Promise<StoredAgentRun> {
    const run = await getAgentRun(String(req.params.runId), owner, storeDeps);
    if (!run) throw new RouteError(404, 'Automation run not found');
    return run;
  }

  const getRun = handler('Failed to load automation run', async (req, res) => {
    const run = await requireRun(req, requireOwner(req));
    // Do not expose the rest of an installation's private inventory to an automation owner.
    const visible = req.authorization?.role === 'admin' && req.authorization.permissions.includes('instance.manage_settings')
      ? 'all' : run.definitionSnapshot?.repositories ?? [];
    const githubGrants = await readGitHubTokenScopes(database, [run.reportTaskId, run.actionTaskId], visible);
    res.json({ run: { ...publicAutomationRun(run, { includeReport: true }), githubGrants } });
  });

  /**
   * Cancel first so a late worker write cannot resurrect the run, then stop its
   * task. The transition is guarded on the exact state just read, so `run.state`
   * is the state that was cancelled; when the run moved in between (for example
   * queued → running), the cancel retries against the new state.
   */
  async function cancelCurrentState(req: Request, owner: string): Promise<{ run: StoredAgentRun; cancelled: StoredAgentRun }> {
    for (let attempt = 0; attempt < MAX_CANCEL_ATTEMPTS; attempt += 1) {
      const run = await requireRun(req, owner);
      if (!CANCELLABLE_AGENT_RUN_STATES.includes(run.state)) {
        throw new RouteError(409, `Automation run is ${run.state} and can no longer be cancelled`, 'AGENT_RUN_NOT_CANCELLABLE');
      }
      const cancelled = await transitionAgentRun(run.id, [run.state], 'cancelled', {}, storeDeps);
      if (cancelled) return { run, cancelled };
    }
    throw new RouteError(409, 'Automation run changed state before it could be cancelled', 'AGENT_RUN_NOT_CANCELLABLE');
  }

  const cancelRun = handler('Failed to cancel automation run', async (req, res) => {
    const owner = requireOwner(req);
    const { run, cancelled } = await cancelCurrentState(req, owner);

    // Task ids come from the row the cancel produced, for the state it actually cancelled.
    const taskId = run.state === 'running' ? cancelled.reportTaskId : run.state === 'acting' ? cancelled.actionTaskId : null;
    if (taskId) {
      try {
        if (!services.stopTask && !deps.redisClient) throw new Error('No Redis client is configured to stop the task');
        await stopTask(taskId, {
          redisClient: deps.redisClient!,
          requestedBy: req.user?.username ?? owner,
          reason: 'Automation run cancelled by user. Terminating execution...',
          cancellationReason: 'agent_run_cancelled',
        });
      } catch (error) {
        logger.warn({ runId: run.id, taskId, err: error }, 'Automation run was cancelled but its task could not be stopped');
      }
    }
    // A run cancelled with its report stored and no acting step under way (awaiting approval,
    // say) has no worker left to evaluate it, so its final verdict is evaluated here. A run
    // whose claimed acting step still holds its grant stays pending until that worker settles
    // the count and evaluates it.
    await evaluateStreak(cancelled);
    res.json({ run: publicAutomationRun(cancelled, { includeReport: true }) });
  });

  /**
   * An approved run whose acting step has not been claimed yet. The approval
   * committed, but the request that made it may have stopped before the
   * acting step was enqueued, so approving again re-dispatches it.
   */
  function isUnclaimedApproval(run: StoredAgentRun): boolean {
    return run.state === 'acting' && run.approvedBy !== null && run.actionTaskId === null;
  }

  /**
   * Decides a preview run with a compare-and-set from `awaiting_approval`, so
   * a double-clicked Approve moves the run once. The operator note is stored
   * with the approval, so a re-dispatch keeps the approver's guidance.
   */
  async function decideRun(req: Request, owner: string, to: 'acting' | 'rejected', note: string | null = null): Promise<StoredAgentRun> {
    const run = await requireRun(req, owner);
    const notAwaiting = (state: AutomationRunState) => new RouteError(409, `Automation run is ${state} and is not awaiting approval`, 'AGENT_RUN_NOT_AWAITING_APPROVAL');
    if (to === 'acting' && isUnclaimedApproval(run)) return run;
    if (run.state !== 'awaiting_approval') throw notAwaiting(run.state);
    const patch = to === 'acting' ? { approvedBy: owner, operatorNote: note } : {};
    const decided = await transitionAgentRun(run.id, ['awaiting_approval'], to, patch, storeDeps);
    if (decided) return decided;
    const current = await requireRun(req, owner);
    if (to === 'acting' && isUnclaimedApproval(current)) return current;
    throw notAwaiting(current.state);
  }

  /**
   * Approving again repeats the handoff of an approval whose acting step was
   * not claimed yet; the acting job id is deterministic, so this never runs
   * the step twice. The note stored with the first approval is the one used.
   */
  const approveRun = handler('Failed to approve automation run', async (req, res) => {
    const owner = requireOwner(req);
    const note = operatorNote(requestBody(req));
    const acting = await decideRun(req, owner, 'acting', note);
    const run = await startActing(acting, acting.operatorNote);
    res.json({ run: publicAutomationRun(run, { includeReport: true }) });
  });

  const rejectRun = handler('Failed to reject automation run', async (req, res) => {
    const rejected = await decideRun(req, requireOwner(req), 'rejected');
    // A rejected acting step can no longer change anything, so the run's verdict is final now.
    await evaluateStreak(rejected);
    res.json({ run: publicAutomationRun(rejected, { includeReport: true }) });
  });

  return {
    list, contract, templates, create, get, update, remove,
    uploadAttachments, deleteAttachment,
    triggerRun, capacity, listRuns, getRun, cancelRun, approveRun, rejectRun,
  };
}
