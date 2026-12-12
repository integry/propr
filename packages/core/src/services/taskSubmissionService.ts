import { createHash, randomUUID } from 'node:crypto';
import { sealExtensionSecrets, unsealExtensionSecrets } from '../extensions/privateSecrets.js';
import { ExtensionLibraryStore } from '../extensions/extensionProfileStore.js';
import type { AgentExtensionRequest } from '../agents/types.js';
import knex, { type Knex } from 'knex';
import fs from 'fs-extra';
import path from 'node:path';
import { db } from '../db/connection.js';
import type { IssueJobData } from '../queue/taskQueue.types.js';

export interface SubmissionAttachment {
  id: string;
  originalName: string;
  mimeType: string;
  content: string;
  extension: string;
}
export interface TaskSubmission {
  id: string;
  user_id: string;
  submission_key: string;
  payload_hash: string;
  extension_authorization?: string | null;
  repository: string;
  payload: string;
  attachments: string;
  state: 'prepared' | 'creating' | 'issue_created' | 'queued' | 'failed';
  issue_number: number | null;
  issue_url: string | null;
  task_id: string | null;
  latest_task_id: string | null;
  dispatch_claim: string | null;
  retry_event_id: string | null;
  dispatch_complete: boolean;
  /** When set, only the SQLite dispatch ledger may settle this intake. */
  issue_dispatch_id?: string | null;
  /** Set together with completing the payload's to-dos, so replays never reapply it. */
  todos_linked: boolean;
  error: string | null;
}
export interface SubmissionPayload {
  /**
   * New Task write opt-in: library servers with `capability: write` are exposed
   * to this submission's initial task only. Sealed by authenticated submission handling.
   */
  extensionAllowWrite?: boolean;
  /** "Run without extensions": applies the shared `disable-extensions` label to the issue. */
  disableExtensions?: boolean;
  /** Legacy profile selection of submissions queued before the extension library; never set by new submissions. */
  extensionProfile?: import('@propr/shared').ExtensionSelection | null;
  instruction: string;
  agentAlias: string;
  model: string;
  routingLabel: string;
  baseBranch?: string;
  trigger: string;
  username: string;
  todoIds?: string[];
  /** Applies the shared `auto-merge` label so the resulting pull request merges itself. */
  autoMerge?: boolean;
  /** Applies the shared `ultrafix` label so the resulting pull request runs the review/fix loop. */
  runUltrafix?: boolean;
  /** Bounds only travel with an ultrafix opt-in; null keeps the loop's own defaults. */
  ultrafixGoal?: number | null;
  ultrafixMaxCycles?: number | null;
  /** Per-task spend cap in USD; beats `.propr/workflow.yml` and the instance default. */
  maxCostUsd?: number;
}
export const submissionMarker = (id: string): string => `<!-- propr-task-submission:${id} -->`;
export const submissionAssetPath = (file: SubmissionAttachment, issue: string | number): string =>
  `.propr/assets/${issue}/${file.id}${file.extension}`;

export async function findIssueSubmission(issue: IssueJobData, database: Knex = db): Promise<TaskSubmission | undefined> {
  const match = database<TaskSubmission>('task_submissions').where({
    repository: `${issue.repoOwner}/${issue.repoName}`.toLowerCase(), issue_number: issue.number,
  });
  // For a versioned child, extensions, budget and submission ownership
  // come from the row bound to this dispatch, never from historical work.
  if (issue.durableDispatchId) void match.where({ issue_dispatch_id: issue.durableDispatchId });
  const submission = await match.first();
  // A fresh human label is a retry, even if disk admission refused the
  // original submission before it could bind a first task. Keep the durable
  // receipt intact, but never lend that label the submitter's write grant.
  return submission && issue.durableDispatchId && issue.durableTriggerEventId
    ? { ...submission, extension_authorization: null } : submission;
}

/** Persisted only by authenticated submission handling; issue text/labels cannot create authority. */
export async function sealSubmissionExtensions(database: Knex, row: TaskSubmission, environment: NodeJS.ProcessEnv = process.env): Promise<void> {
  const payload = JSON.parse(row.payload) as SubmissionPayload;
  if (!payload.extensionProfile && payload.extensionAllowWrite !== true) return;
  const authorization = sealExtensionSecrets({ payloadDigest: createHash('sha256').update(row.payload).digest('hex'), allowWrite: payload.extensionAllowWrite === true ? 'true' : 'false' }, `submission/${row.id}/${row.user_id}/${row.repository}/${row.payload_hash}`, environment);
  await database('task_submissions').where({ id: row.id }).whereNull('extension_authorization').update({ extension_authorization: authorization });
}
/**
 * Extension authority a submission gives its run. Only the submission's
 * initial task uses it; retries, replacement tasks and native restores receive
 * none, so they get the auto-applied read items of every issue task.
 *
 * - New submissions carry no selection. A sealed write opt-in authorizes write
 *   servers for the initial task; a run it does not match exactly gets none.
 * - A queued submission recorded before profiles were replaced by the
 *   extension library maps its old profile to the migrated library items,
 *   added explicitly (no auto-applied items), only when it selected the
 *   migrated revision; a superseded selection is refused, as it was at launch before.
 */
export async function submissionExtensionsForRun(row: TaskSubmission | undefined, run: { taskId: string; agentAlias: string; model: string; repository: string; issueNumber: number }, environment: NodeJS.ProcessEnv = process.env, database: Knex = db): Promise<{ extensions?: AgentExtensionRequest }> {
  if (!row) return {};
  const payload = JSON.parse(row.payload) as SubmissionPayload;
  if (!payload.extensionProfile && payload.extensionAllowWrite !== true) return {};
  // Retries, replacement tasks and native restores receive no inherited authority.
  if (row.task_id !== run.taskId || row.latest_task_id !== run.taskId || !['queued', 'issue_created'].includes(row.state) || !row.extension_authorization) return {};
  const identity = `submission/${row.id}/${row.user_id}/${row.repository}/${row.payload_hash}`;
  const exact = (authorization: Record<string, string>) => row.issue_number === run.issueNumber && row.repository === run.repository.toLowerCase() && payload.agentAlias === run.agentAlias && payload.model === run.model && authorization.payloadDigest === createHash('sha256').update(row.payload).digest('hex');
  if (!payload.extensionProfile) {
    // The write opt-in fails safe: an unreadable or mismatched authorization leaves read items only.
    let authorization: Record<string, string>;
    try { authorization = unsealExtensionSecrets(row.extension_authorization, identity, environment); } catch { return {}; }
    return exact(authorization) && authorization.allowWrite === 'true'
      ? { extensions: { autoApply: true, servers: [], skills: [], repositories: [row.repository], allowWrite: true } }
      : {};
  }
  const authorization = unsealExtensionSecrets(row.extension_authorization, identity, environment);
  if (!exact(authorization)) throw new Error('Extension submission does not authorize this exact run');
  const store = new ExtensionLibraryStore(database, environment);
  let items = await store.legacyProfileExtensions(payload.extensionProfile.profileId);
  if (!items) {
    // The mapping is written by the startup migration. Until it completes, a missing mapping
    // is not an absent selection: retry it now, and refuse the run rather than drop the extensions.
    const { ensureExtensionLibraryMigrated } = await import('../extensions/extensionLibraryMigration.js');
    if (!await ensureExtensionLibraryMigrated(database, environment)) throw new Error('The extension library migration has not completed, so this submission\'s extensions cannot be resolved yet; retry the task once it succeeds');
    items = await store.legacyProfileExtensions(payload.extensionProfile.profileId);
  }
  if (!items) return {};
  // The sealed payload authorized this exact revision; the mapping holds the migrated
  // revision's items. Never give the task another revision's extensions.
  if (items.revision !== payload.extensionProfile.revision) throw new Error(`This submission selected revision ${payload.extensionProfile.revision} of its extension profile, which was superseded before the upgrade to the extension library; its extensions are never taken from another revision, so submit the task again`);
  return { extensions: { autoApply: false, servers: items.servers, skills: items.skills, repositories: [row.repository], allowWrite: authorization.allowWrite === 'true' && payload.extensionAllowWrite === true } };
}

/** The submission owns the initial delivery only; normal task retries keep their own contract. */
export async function materializeSubmissionAttachments(issue: IssueJobData, root: string, database: Knex = db): Promise<void> {
  const submission = await findIssueSubmission(issue, database);
  if (!submission) return;
  const files = JSON.parse(submission.attachments) as SubmissionAttachment[];
  for (const file of files) {
    const relative = submissionAssetPath(file, submission.id);
    await fs.outputFile(path.join(root, relative), Buffer.from(file.content, 'base64'));
  }
}

interface SubmissionServices {
  createIssue: (row: TaskSubmission) => Promise<{ number: number; url: string }>;
  reconcileIssue: (row: TaskSubmission) => Promise<{ number: number; url: string } | null>;
  dispatch: (row: TaskSubmission, recovering: boolean, claim: string) => Promise<void>;
}

// A separate SQLite file keeps dispatch exclusion independent of task writes.
// The OS releases its write lock on process death; a slow live attempt never expires.
// Keep these files: unlinking a lock file would let callers lock different inodes.
const memoryDispatchLocks = new WeakMap<Knex, Set<string>>();
/**
 * The submission's dispatch lock, or null while another holder has it. A
 * retry restores a failed submission to queued only while holding it.
 */
export async function acquireDispatchLock(database: Knex, id: string): Promise<(() => Promise<void>) | null> {
  const filename = database.client.config.connection?.filename as string | undefined;
  if (!filename || filename === ':memory:') {
    let locks = memoryDispatchLocks.get(database);
    if (!locks) { locks = new Set(); memoryDispatchLocks.set(database, locks); }
    if (locks.has(id)) return null;
    locks.add(id);
    return async () => { locks.delete(id); };
  }
  const directory = `${filename}.submission-locks`;
  await fs.ensureDir(directory);
  const lock = knex({ client: 'better-sqlite3', connection: { filename: path.join(directory, `${id}.sqlite`) },
    useNullAsDefault: true, pool: { min: 1, max: 1 } });
  try {
    await lock.raw('PRAGMA busy_timeout = 0');
    await lock.raw('BEGIN IMMEDIATE');
    return async () => {
      try { await lock.raw('ROLLBACK'); } finally { await lock.destroy(); }
    };
  } catch (error) {
    await lock.destroy();
    if ((error as { code?: string }).code === 'SQLITE_BUSY') return null;
    throw error;
  }
}

/** A single CAS authorizes creation. An ambiguous response NEVER authorizes another POST. */
export async function resumeTaskSubmission(database: Knex, id: string, services: SubmissionServices): Promise<TaskSubmission> {
  const read = async () => (await database<TaskSubmission>('task_submissions').where({ id }).first())!;
  let row = await read();
  if (!row.issue_number) {
    const won = await database('task_submissions').where({ id, state: 'prepared' }).update({ state: 'creating', error: null });
    try {
      const issue = won ? await services.createIssue(row) : await services.reconcileIssue(row);
      if (!issue) return read();
      await database('task_submissions').where({ id }).whereNull('issue_number').update({ issue_number: issue.number, issue_url: issue.url, state: 'issue_created', error: null });
    } catch (error) {
      // Only an explicit rejection of the create request permits another POST.
      const status = (error as { status?: number }).status;
      const rejected = won && status !== undefined && [400, 401, 403, 404, 410, 422].includes(status);
      await database('task_submissions').where({ id }).whereNull('issue_number').update({
        ...(rejected ? { state: 'prepared' } : {}),
        error: (rejected ? 'Could not create the issue. ' : 'Issue creation is unconfirmed. Retry to reconcile with GitHub. ') + (error as Error).message,
      });
      return read();
    }
    row = await read();
  }
  if (row.state === 'queued' || row.dispatch_complete) return row;
  const release = await acquireDispatchLock(database, id);
  if (!release) return read();
  const claim = randomUUID();
  try {
    // With no live owner, an interrupted claim is safe to replace. Reconcile
    // receipts before external effects, including work started by a webhook.
    row = await read();
    if (row.state === 'queued' || row.dispatch_complete || row.task_id) return row;
    const recovering = Boolean(row.dispatch_claim) || row.state === 'failed';
    const pending = await database('task_submissions').where({ id, dispatch_complete: false })
      .whereNot('state', 'queued').whereNull('task_id').update({ dispatch_claim: claim, state: 'issue_created', error: null });
    if (!pending) return read();
    await services.dispatch(row, recovering, claim);
    await database('task_submissions').where({ id, dispatch_claim: claim, state: 'issue_created' }).update({ state: 'queued', error: null });
  } catch (error) {
    await database('task_submissions').where({ id, dispatch_claim: claim, dispatch_complete: false }).whereNot('state', 'queued')
      .update({ state: 'failed', error: (error as Error).message });
  } finally {
    try {
      await database('task_submissions').where({ id, dispatch_claim: claim }).update({ dispatch_claim: null });
    } finally { await release(); }
  }
  return read();
}

export async function insertTaskSubmission(database: Knex, input: Pick<TaskSubmission, 'user_id' | 'submission_key' | 'payload_hash' | 'repository' | 'payload' | 'attachments'>): Promise<TaskSubmission> {
  await database('task_submissions').insert({ id: randomUUID(), ...input }).onConflict(['user_id', 'submission_key']).ignore();
  const row = (await database<TaskSubmission>('task_submissions').where({ user_id: input.user_id, submission_key: input.submission_key }).first())!;
  if (row.payload_hash !== input.payload_hash) throw Object.assign(new Error('Submission identity was already used with different content'), { status: 409 });
  return row;
}

/** Receipts follow the first execution; label retries follow the latest execution. */
export async function associateSubmissionTask(database: Knex, id: string, taskId: string): Promise<void> {
  await database('task_submissions').where({ id }).update({
    task_id: database.raw('coalesce(task_id, ?)', [taskId]),
    latest_task_id: taskId,
  });
}
