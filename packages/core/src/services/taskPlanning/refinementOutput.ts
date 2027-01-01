import { duplicatePlanItemIdErrors } from '@propr/shared';
import type { Plan, PlanItem } from './types.js';

export const REFINEMENT_OUTPUT_INVALID = 'REFINEMENT_OUTPUT_INVALID' as const;

export type RefinementOutputFailureReason =
  | 'incomplete_tasks'
  | 'unknown_operation'
  | 'unknown_target'
  | 'mixed_shape'
  | 'empty_plan'
  | 'duplicate_id';

export interface IncompleteRefinedTask {
  index: number;
  missing: string[];
}

/** A refined task whose id an earlier task of the refined plan already carries. */
export interface DuplicateRefinedTaskId {
  index: number;
  id: string;
  title?: string;
}

export interface RefinementOutputDetails {
  reason: RefinementOutputFailureReason;
  incomplete?: IncompleteRefinedTask[];
  duplicates?: DuplicateRefinedTaskId[];
  operations?: number;
}

export type NormalizedRefinedPlan =
  | { ok: true; plan: Plan; merged: boolean; operations?: number }
  | { ok: false; code: typeof REFINEMENT_OUTPUT_INVALID; message: string; details: RefinementOutputDetails };

export class RefinementOutputError extends Error {
  readonly code = REFINEMENT_OUTPUT_INVALID;

  constructor(message: string, readonly details: RefinementOutputDetails) {
    super(message);
    this.name = 'RefinementOutputError';
  }
}

type TaskRecord = Record<string, unknown>;
type EditOperation = 'retain' | 'keep' | 'extend' | 'update' | 'replace' | 'add' | 'remove' | 'delete';

const operations = new Set<EditOperation>([
  'retain', 'keep', 'extend', 'update', 'replace', 'add', 'remove', 'delete',
]);
const requiredFields = ['title', 'body', 'implementation'] as const;
const operationFields = new Set(['action', 'op', 'index', 'afterIndex']);

function record(value: unknown): TaskRecord | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as TaskRecord
    : undefined;
}

function incompleteTasks(plan: unknown[], currentPlan: Plan): IncompleteRefinedTask[] {
  const currentById = new Map(currentPlan.filter(item => item.id).map(item => [item.id, item]));
  return plan.flatMap((value, index) => {
    const item = record(value);
    const previous = currentById.get(itemId(item));
    // Imported items can already have an empty description or implementation.
    // Preserve those fields when explicitly returned, while requiring content for new tasks.
    const missing = requiredFields.filter(field =>
      typeof item?.[field] !== 'string'
      || (!(item[field] as string).trim() && (field === 'title' || previous?.[field] !== item[field])),
    );
    return missing.length ? [{ index, missing }] : [];
  });
}

function failure(reason: RefinementOutputFailureReason, message: string, extra: Omit<RefinementOutputDetails, 'reason'> = {}): NormalizedRefinedPlan {
  return { ok: false, code: REFINEMENT_OUTPUT_INVALID, message, details: { reason, ...extra } };
}

/**
 * Rejects a refined plan in which two tasks carry the same id. Which task the
 * id belongs to is ambiguous, so neither identity recovery nor storage-time
 * repair may guess: renaming one copy would detach its dependents.
 */
function duplicateIdFailure(plan: unknown[], extra: Omit<RefinementOutputDetails, 'reason'> = {}): NormalizedRefinedPlan | undefined {
  const errors = duplicatePlanItemIdErrors(plan);
  if (!errors.length) return undefined;
  const duplicates = errors.map(error => ({ index: error.index, id: error.itemId!, ...(error.title !== undefined ? { title: error.title } : {}) }));
  return failure('duplicate_id', `The refinement returned duplicate task ids. ${errors[0].message}`, { ...extra, duplicates });
}

function operationName(item: TaskRecord): unknown {
  if (Object.hasOwn(item, 'action') && Object.hasOwn(item, 'op') && item.action !== item.op) return undefined;
  return Object.hasOwn(item, 'action') ? item.action : item.op;
}

function targetIndex(item: TaskRecord, current: TaskRecord[]): number | undefined {
  // A supplied index is authoritative. This also lets an update target by
  // index while providing a new title for the task.
  if (Object.hasOwn(item, 'index')) {
    return Number.isSafeInteger(item.index) && Number(item.index) >= 0 && Number(item.index) < current.length
      ? Number(item.index)
      : undefined;
  }
  if (Object.hasOwn(item, 'id')) {
    const matches = current.flatMap((task, index) => task.id === item.id ? [index] : []);
    return matches.length === 1 ? matches[0] : undefined;
  }
  if (typeof item.title === 'string') {
    const matches = current.flatMap((task, index) => task.title === item.title ? [index] : []);
    return matches.length === 1 ? matches[0] : undefined;
  }
  return undefined;
}

function editableFields(item: TaskRecord): TaskRecord {
  return Object.fromEntries(Object.entries(item).filter(([key]) => !operationFields.has(key)));
}

function appendText(existing: unknown, addition: string): string {
  if (!addition) return typeof existing === 'string' ? existing : '';
  return typeof existing === 'string' && existing.length > 0 ? `${existing}\n\n${addition}` : addition;
}

function itemId(item: TaskRecord | undefined): string | undefined {
  return typeof item?.id === 'string' && item.id.trim() ? item.id : undefined;
}

function omitsDependencies(item: TaskRecord): boolean {
  return !Object.hasOwn(item, 'dependsOn') || item.dependsOn === undefined || item.dependsOn === null;
}

/**
 * The current task a refined item stands for when the model dropped or
 * changed its id: the one current task with the same title, provided no
 * refined item already carries its id. A changed id is reconciled only when
 * no other refined item has the same title either, so an ambiguous match keeps
 * the returned id (a new task) instead of guessing.
 */
function matchedCurrentId(item: TaskRecord, current: TaskRecord[], refined: TaskRecord[], used: ReadonlySet<string>): string | undefined {
  if (typeof item.title !== 'string') return undefined;
  if (itemId(item) !== undefined && refined.filter(other => other.title === item.title).length !== 1) return undefined;
  const matches = current.filter(task => task.title === item.title);
  const id = matches.length === 1 ? itemId(matches[0]) : undefined;
  return id !== undefined && !used.has(id) ? id : undefined;
}

/**
 * A complete refined plan should copy every item id and dependsOn, but a model
 * may drop or rewrite them. An item without an id, or with an id no current
 * task has, takes the id of the one current task with the same title when no
 * other refined item carries that id, so a task the model rewrote in full
 * keeps its identity and its dependents; references to a replaced id follow
 * it back. An item matched to a current task that omits dependsOn keeps that
 * task's prerequisites; only an explicit list (empty to remove them all)
 * changes them. References to tasks the refinement removed are pruned when
 * the plan is stored.
 */
function restoreOmittedIdentity(currentPlan: Plan, refined: TaskRecord[]): TaskRecord[] {
  const current = currentPlan as unknown as TaskRecord[];
  const currentIds = new Set(current.map(itemId).filter((id): id is string => id !== undefined));
  const used = new Set(refined.map(itemId).filter((id): id is string => id !== undefined));
  const replaced = new Map<string, string>();
  const identified = refined.map(item => {
    const returned = itemId(item);
    if (returned !== undefined && currentIds.has(returned)) return item;
    const id = matchedCurrentId(item, current, refined, used);
    if (id === undefined) return item;
    used.add(id);
    // A replacement id that more than one refined item uses is not renamed for references.
    if (returned !== undefined) replaced.set(returned, refined.filter(other => itemId(other) === returned).length === 1 ? id : returned);
    // The model may return an explicit null or empty id; the recovered id must win over it.
    if (returned !== undefined || 'id' in item) return { ...item, id };
    return { id, ...item };
  });
  return identified.map(item => {
    let restored = item;
    if (!omitsDependencies(item) && Array.isArray(item.dependsOn) && replaced.size > 0) {
      restored = { ...item, dependsOn: item.dependsOn.map(entry => typeof entry === 'string' ? replaced.get(entry) ?? entry : entry) };
    }
    const id = itemId(restored);
    if (id === undefined) return restored;
    const matches = current.filter(task => itemId(task) === id);
    if (matches.length !== 1) return restored;
    for (const field of ['issueType', 'blockedByIssues']) {
      if (!Object.hasOwn(restored, field) && Object.hasOwn(matches[0], field)) {
        restored = { ...restored, [field]: matches[0][field] };
      }
    }
    if (!omitsDependencies(restored)) return restored;
    const previous = matches[0].dependsOn;
    return Array.isArray(previous) && previous.length > 0 ? { ...restored, dependsOn: [...previous] } : restored;
  });
}

/**
 * Accept a complete refined plan, or deterministically apply an edit-style
 * model response to the plan it was asked to refine. Ambiguous output fails
 * closed so callers never replace a complete plan with partial instructions.
 */
// eslint-disable-next-line complexity -- every accepted edit variant is validated and merged in one deterministic pass
export function normalizeRefinedPlan(currentPlan: Plan, refined: unknown): NormalizedRefinedPlan {
  if (!Array.isArray(refined)) {
    return failure('mixed_shape', 'The refinement output is not a plan array or edit list.');
  }
  if (refined.length === 0) {
    return failure('empty_plan', 'The refinement returned an empty plan.');
  }

  const records = refined.map(record);
  const hasDiscriminator = records.map(item => !!item && (Object.hasOwn(item, 'action') || Object.hasOwn(item, 'op')));
  const operationCount = hasDiscriminator.filter(Boolean).length;
  if (operationCount === 0) {
    const duplicate = duplicateIdFailure(refined);
    if (duplicate) return duplicate;
    const identified = records.every(item => item !== undefined)
      ? restoreOmittedIdentity(currentPlan, records as TaskRecord[])
      : refined;
    const incomplete = incompleteTasks(identified, currentPlan);
    if (incomplete.length) return failure('incomplete_tasks', 'The refinement returned incomplete plan tasks.', { incomplete });
    return { ok: true, plan: identified as unknown as Plan, merged: false };
  }
  if (operationCount !== refined.length || records.some(item => !item)) {
    return failure('mixed_shape', 'The refinement mixed complete tasks with edit operations.', { operations: operationCount });
  }

  const edits = records as TaskRecord[];
  const names = edits.map(operationName);
  if (names.some(name => typeof name !== 'string' || !operations.has(name as EditOperation))) {
    return failure('unknown_operation', 'The refinement contained an unrecognised edit operation.', { operations: edits.length });
  }

  const current = currentPlan.map(item => ({ ...item })) as TaskRecord[];
  const removed = new Set<number>();
  const targeted = new Set<number>();
  const additionsAfter = new Map<number, TaskRecord[]>();
  const appended: TaskRecord[] = [];

  for (let operationIndex = 0; operationIndex < edits.length; operationIndex++) {
    const edit = edits[operationIndex];
    const name = names[operationIndex] as EditOperation;
    if (name === 'add') {
      const added = editableFields(edit);
      if (Object.hasOwn(edit, 'afterIndex')) {
        if (!Number.isSafeInteger(edit.afterIndex) || Number(edit.afterIndex) < 0 || Number(edit.afterIndex) >= current.length) {
          return failure('unknown_target', 'An add operation referred to an unknown insertion target.', { operations: edits.length });
        }
        const afterIndex = Number(edit.afterIndex);
        const additions = additionsAfter.get(afterIndex) ?? [];
        additions.push(added);
        additionsAfter.set(afterIndex, additions);
      } else {
        appended.push(added);
      }
      continue;
    }

    const index = targetIndex(edit, current);
    if (index === undefined) {
      return failure('unknown_target', 'A refinement edit referred to an unknown task.', { operations: edits.length });
    }
    if (targeted.has(index)) {
      return failure('unknown_target', 'More than one refinement edit targeted the same task.', { operations: edits.length });
    }
    targeted.add(index);

    if (name === 'remove' || name === 'delete') {
      removed.add(index);
    } else if (name === 'update' || name === 'replace') {
      // An edit changes a task's content, never its identity.
      const id = itemId(current[index]);
      current[index] = { ...current[index], ...editableFields(edit), ...(id !== undefined ? { id } : {}) };
    } else if (name === 'extend') {
      for (const field of ['body', 'implementation', 'notes'] as const) {
        if (!Object.hasOwn(edit, field)) continue;
        if (typeof edit[field] !== 'string') {
          return failure('incomplete_tasks', `An extend operation provided an invalid ${field} value.`, {
            operations: edits.length,
            incomplete: [{ index, missing: [field] }],
          });
        }
        current[index][field] = appendText(current[index][field], edit[field] as string);
      }
    }
  }

  const merged: TaskRecord[] = [];
  current.forEach((task, index) => {
    if (!removed.has(index)) merged.push(task);
    merged.push(...(additionsAfter.get(index) ?? []));
  });
  merged.push(...appended);

  if (merged.length === 0) {
    return failure('empty_plan', 'The refinement edits removed every task from the plan.', { operations: edits.length });
  }
  const incomplete = incompleteTasks(merged, currentPlan);
  if (incomplete.length) {
    return failure('incomplete_tasks', 'The merged refinement contains incomplete plan tasks.', {
      operations: edits.length,
      incomplete,
    });
  }
  const duplicate = duplicateIdFailure(merged, { operations: edits.length });
  if (duplicate) return duplicate;
  return { ok: true, plan: merged as unknown as PlanItem[], merged: true, operations: edits.length };
}
