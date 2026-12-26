/**
 * Service for managing repository to-dos and categories.
 */

import type { Knex } from 'knex';
import { db } from '../db/connection.js';
import logger from '../utils/logger.js';
import { RepoTodoValidationError, validateCreateCategory, validateCreateTodo, validateOrderIndex, validateReorderItems, validateUpdateCategory, validateUpdateTodo } from './repoTodoValidation.js';
export { RepoTodoValidationError } from './repoTodoValidation.js';
import type { RepoTodoCategoryRecord, RepoTodoRecord, RepoTodoCategory, RepoTodo, CreateCategoryParams, UpdateCategoryParams, CreateTodoParams, UpdateTodoParams, BatchReorderItem, CompleteTodosForIssueParams } from './repoTodosTypes.js';

export type { RepoTodoCategoryRecord, RepoTodoRecord, RepoTodoCategory, RepoTodo, CreateCategoryParams, UpdateCategoryParams, CreateTodoParams, UpdateTodoParams, BatchReorderItem, CompleteTodosForIssueParams } from './repoTodosTypes.js';

// Helper functions to convert database records to domain objects
function toCategoryDomain(record: RepoTodoCategoryRecord): RepoTodoCategory {
  return { categoryId: record.category_id, name: record.name, orderIndex: record.order_index, createdAt: record.created_at, updatedAt: record.updated_at };
}

function toTodoDomain(record: RepoTodoRecord): RepoTodo {
  return { todoId: record.todo_id, categoryId: record.category_id, content: record.content, orderIndex: record.order_index, isCompleted: Boolean(record.is_completed), linkedDraftId: record.linked_draft_id, linkedIssueRepository: record.linked_issue_repository ?? null, linkedIssueNumber: record.linked_issue_number ?? null, linkedTaskId: record.linked_task_id ?? null, createdAt: record.created_at, updatedAt: record.updated_at };
}

/** Legacy SQLite rows may contain text or fractional order values. Never append by concatenation or overflow. */
async function nextOrderIndex(query: Knex.QueryBuilder): Promise<number> {
  const row = await query.whereRaw("typeof(order_index) = 'integer'")
    .whereBetween('order_index', [0, Number.MAX_SAFE_INTEGER]).max('order_index as maxOrder').first() as { maxOrder: number | null } | undefined;
  const next = (row?.maxOrder ?? -1) + 1;
  validateOrderIndex(next, 'orderIndex', true);
  return next;
}

/** The one response deliberately does not distinguish an absent category from another owner's category. */
async function assertOwnedCategory(trx: Knex.Transaction, userId: string, repository: string, { categoryId, field = 'categoryId' }: { categoryId?: string | null; field?: string }): Promise<void> {
  if (categoryId === undefined || categoryId === null) return;
  const owned = await trx<RepoTodoCategoryRecord>('repo_todo_categories').where({ category_id: categoryId, user_id: userId })
    .andWhereRaw('repository = ? COLLATE NOCASE', [repository]).first('category_id');
  if (!owned) throw new RepoTodoValidationError(field, 'is not available in this repository');
}

/** Get all categories for a user and repository, ordered by order_index. */
export async function getCategoriesForRepository(userId: string, repository: string): Promise<RepoTodoCategory[]> {
  try {
    const records = await db<RepoTodoCategoryRecord>('repo_todo_categories').where('user_id', userId).andWhereRaw('repository = ? COLLATE NOCASE', [repository]).orderBy('order_index', 'asc');
    return records.map(toCategoryDomain);
  } catch (error) {
    logger.error({ error: (error as Error).message, userId, repository }, 'Failed to get categories');
    throw error;
  }
}

/** Create a new category. */
export async function createCategory(params: CreateCategoryParams): Promise<RepoTodoCategory> {
  validateCreateCategory(params);
  try {
    return await db.transaction(async trx => {
      const orderIndex = params.orderIndex ?? await nextOrderIndex(trx<RepoTodoCategoryRecord>('repo_todo_categories')
        .where('user_id', params.userId).andWhereRaw('repository = ? COLLATE NOCASE', [params.repository]));
      await trx<RepoTodoCategoryRecord>('repo_todo_categories').insert({ category_id: params.categoryId, user_id: params.userId, repository: params.repository, name: params.name, order_index: orderIndex });
      const record = await trx<RepoTodoCategoryRecord>('repo_todo_categories').where('category_id', params.categoryId).first();
      logger.debug({ categoryId: params.categoryId, repository: params.repository }, 'Category created');
      return toCategoryDomain(record!);
    });
  } catch (error) {
    if (!(error instanceof RepoTodoValidationError)) logger.error({ error: (error as Error).message, categoryId: params.categoryId }, 'Failed to create category');
    throw error;
  }
}

/** Update a category. */
export async function updateCategory(categoryId: string, userId: string, updates: UpdateCategoryParams): Promise<RepoTodoCategory | null> {
  validateUpdateCategory(updates);
  try {
    const updateData: Record<string, unknown> = { updated_at: db.fn.now() };
    if (updates.name !== undefined) updateData.name = updates.name;
    if (updates.orderIndex !== undefined) updateData.order_index = updates.orderIndex;
    await db<RepoTodoCategoryRecord>('repo_todo_categories').where('category_id', categoryId).andWhere('user_id', userId).update(updateData);
    const record = await db<RepoTodoCategoryRecord>('repo_todo_categories').where('category_id', categoryId).andWhere('user_id', userId).first();
    if (!record) return null;
    logger.debug({ categoryId, updates }, 'Category updated');
    return toCategoryDomain(record);
  } catch (error) {
    logger.error({ error: (error as Error).message, categoryId, updates }, 'Failed to update category');
    throw error;
  }
}

/** Delete a category and move its todos to uncategorized. */
export async function deleteCategory(categoryId: string, userId: string): Promise<boolean> {
  try {
    const deleted = await db.transaction(async (trx): Promise<number> => {
      await trx<RepoTodoRecord>('repo_todos').where('category_id', categoryId).andWhere('user_id', userId).update({ category_id: null, updated_at: db.fn.now() });
      return await trx<RepoTodoCategoryRecord>('repo_todo_categories').where('category_id', categoryId).andWhere('user_id', userId).del();
    });
    logger.debug({ categoryId, deleted }, 'Category deleted');
    return deleted > 0;
  } catch (error) {
    logger.error({ error: (error as Error).message, categoryId }, 'Failed to delete category');
    throw error;
  }
}

/** Batch reorder categories. */
export async function batchReorderCategories(userId: string, repository: string, items: BatchReorderItem[]): Promise<void> {
  validateReorderItems(items);
  try {
    await db.transaction(async (trx) => {
      for (const item of items) {
        await trx<RepoTodoCategoryRecord>('repo_todo_categories').where('category_id', item.id).andWhere('user_id', userId).andWhereRaw('repository = ? COLLATE NOCASE', [repository]).update({ order_index: item.orderIndex, updated_at: db.fn.now() });
      }
    });
    logger.debug({ userId, repository, itemCount: items.length }, 'Categories reordered');
  } catch (error) {
    logger.error({ error: (error as Error).message, userId, repository }, 'Failed to reorder categories');
    throw error;
  }
}

/** Get all todos for a user and repository, grouped by category and ordered. */
export async function getTodosForRepository(userId: string, repository: string): Promise<RepoTodo[]> {
  try {
    const records = await db<RepoTodoRecord>('repo_todos').where('user_id', userId).andWhereRaw('repository = ? COLLATE NOCASE', [repository]).orderBy('category_id', 'asc').orderBy('order_index', 'asc');
    return records.map(toTodoDomain);
  } catch (error) {
    logger.error({ error: (error as Error).message, userId, repository }, 'Failed to get todos');
    throw error;
  }
}

/** Get a single todo by ID. */
export async function getTodo(todoId: string, userId: string): Promise<RepoTodo | null> {
  try {
    const record = await db<RepoTodoRecord>('repo_todos').where('todo_id', todoId).andWhere('user_id', userId).first();
    return record ? toTodoDomain(record) : null;
  } catch (error) {
    logger.error({ error: (error as Error).message, todoId }, 'Failed to get todo');
    throw error;
  }
}

/** Create a new todo. */
export async function createTodo(params: CreateTodoParams): Promise<RepoTodo> {
  validateCreateTodo(params);
  try {
    return await db.transaction(async trx => {
      await assertOwnedCategory(trx, params.userId, params.repository, { categoryId: params.categoryId });
      let orderIndex = params.orderIndex;
      if (orderIndex === undefined) {
        const query = trx<RepoTodoRecord>('repo_todos').where('user_id', params.userId).andWhereRaw('repository = ? COLLATE NOCASE', [params.repository]);
        if (params.categoryId) query.andWhere('category_id', params.categoryId);
        else query.whereNull('category_id');
        orderIndex = await nextOrderIndex(query);
      }
      await trx<RepoTodoRecord>('repo_todos').insert({ todo_id: params.todoId, user_id: params.userId, repository: params.repository, category_id: params.categoryId ?? null, content: params.content, order_index: orderIndex, is_completed: false, linked_draft_id: null });
      const record = await trx<RepoTodoRecord>('repo_todos').where('todo_id', params.todoId).first();
      logger.debug({ todoId: params.todoId, repository: params.repository }, 'Todo created');
      return toTodoDomain(record!);
    });
  } catch (error) {
    if (!(error instanceof RepoTodoValidationError)) logger.error({ error: (error as Error).message, todoId: params.todoId }, 'Failed to create todo');
    throw error;
  }
}

/** Update a todo. */
export async function updateTodo(todoId: string, userId: string, updates: UpdateTodoParams): Promise<RepoTodo | null> {
  validateUpdateTodo(updates);
  try {
    return await db.transaction(async trx => {
      const existing = await trx<RepoTodoRecord>('repo_todos').where('todo_id', todoId).andWhere('user_id', userId).first('repository');
      if (!existing) return null;
      await assertOwnedCategory(trx, userId, existing.repository, { categoryId: updates.categoryId });
      const updateData: Record<string, unknown> = { updated_at: db.fn.now() };
      if (updates.categoryId !== undefined) updateData.category_id = updates.categoryId;
      if (updates.content !== undefined) updateData.content = updates.content;
      if (updates.orderIndex !== undefined) updateData.order_index = updates.orderIndex;
      if (updates.isCompleted !== undefined) updateData.is_completed = updates.isCompleted;
      if (updates.linkedDraftId !== undefined) updateData.linked_draft_id = updates.linkedDraftId;
      await trx<RepoTodoRecord>('repo_todos').where('todo_id', todoId).andWhere('user_id', userId).update(updateData);
      const record = await trx<RepoTodoRecord>('repo_todos').where('todo_id', todoId).andWhere('user_id', userId).first();
      logger.debug({ todoId }, 'Todo updated');
      return record ? toTodoDomain(record) : null;
    });
  } catch (error) {
    if (!(error instanceof RepoTodoValidationError)) logger.error({ error: (error as Error).message, todoId }, 'Failed to update todo');
    throw error;
  }
}

/** Delete a todo. */
export async function deleteTodo(todoId: string, userId: string): Promise<boolean> {
  try {
    const deleted = await db<RepoTodoRecord>('repo_todos').where('todo_id', todoId).andWhere('user_id', userId).del();
    logger.debug({ todoId, deleted }, 'Todo deleted');
    return deleted > 0;
  } catch (error) {
    logger.error({ error: (error as Error).message, todoId }, 'Failed to delete todo');
    throw error;
  }
}

/** Batch reorder todos (supports moving between categories). */
export async function batchReorderTodos(userId: string, repository: string, items: BatchReorderItem[]): Promise<void> {
  validateReorderItems(items);
  try {
    await db.transaction(async (trx) => {
      const verified = new Set<string>();
      for (const [index, item] of items.entries()) {
        if (item.categoryId && !verified.has(item.categoryId)) {
          await assertOwnedCategory(trx, userId, repository, { categoryId: item.categoryId, field: `items[${index}].categoryId` });
          verified.add(item.categoryId);
        }
      }
      for (const item of items) {
        const updateData: Record<string, unknown> = { order_index: item.orderIndex, updated_at: db.fn.now() };
        if (item.categoryId !== undefined) updateData.category_id = item.categoryId;
        await trx<RepoTodoRecord>('repo_todos').where('todo_id', item.id).andWhere('user_id', userId).andWhereRaw('repository = ? COLLATE NOCASE', [repository]).update(updateData);
      }
    });
    logger.debug({ userId, repository, itemCount: items.length }, 'Todos reordered');
  } catch (error) {
    if (!(error instanceof RepoTodoValidationError)) logger.error({ error: (error as Error).message, userId, repository }, 'Failed to reorder todos');
    throw error;
  }
}

/** Link multiple todos to a draft when creating a plan from todos. */
export async function linkTodosToDraft(todoIds: string[], draftId: string, userId: string): Promise<number> {
  try {
    const updated = await db<RepoTodoRecord>('repo_todos').whereIn('todo_id', todoIds).andWhere('user_id', userId).update({ linked_draft_id: draftId, updated_at: db.fn.now() });
    logger.info({ todoIds, draftId, updated }, 'Linked todos to draft');
    return updated;
  } catch (error) {
    logger.error({ error: (error as Error).message, todoIds, draftId }, 'Failed to link todos to draft');
    throw error;
  }
}

/** Mark all todos linked to a draft as completed. Called when a draft/plan is merged. */
export async function completeTodosForDraft(draftId: string): Promise<number> {
  try {
    const updated = await db<RepoTodoRecord>('repo_todos').where('linked_draft_id', draftId).update({ is_completed: true, updated_at: db.fn.now() });
    logger.info({ draftId, updated }, 'Completed todos linked to merged draft');
    return updated;
  } catch (error) {
    logger.error({ error: (error as Error).message, draftId }, 'Failed to complete todos for draft');
    throw error;
  }
}

/**
 * Mark the to-dos a task was launched from as completed and record the issue
 * they produced. Scoped to the submitting user and the issue's repository so
 * stale or forged ids match nothing. Re-running with the same issue is a no-op
 * in effect, which keeps submission retries idempotent. A to-do already linked
 * to a later issue in the same repository (issue numbers only grow) belongs to
 * a newer launch, so a delayed older submission leaves it alone.
 */
export async function completeTodosForIssue(params: CompleteTodosForIssueParams, database: Knex = db): Promise<number> {
  const { todoIds, userId, repository, issueNumber, taskId = null } = params;
  if (!todoIds.length) return 0;
  try {
    const updated = await database<RepoTodoRecord>('repo_todos').whereIn('todo_id', todoIds).andWhere('user_id', userId)
      .andWhereRaw('lower(repository) = ?', [repository.toLowerCase()])
      .andWhere(fresh => fresh.whereNull('linked_issue_number').orWhere('linked_issue_number', '<=', issueNumber)
        .orWhereRaw('lower(linked_issue_repository) <> ?', [repository.toLowerCase()]))
      .update({ is_completed: true, linked_issue_repository: repository, linked_issue_number: issueNumber, linked_task_id: taskId, updated_at: database.fn.now() });
    logger.info({ todoIds, repository, issueNumber, updated }, 'Completed todos linked to launched issue');
    return updated;
  } catch (error) {
    logger.error({ error: (error as Error).message, todoIds, repository, issueNumber }, 'Failed to complete todos for issue');
    throw error;
  }
}

/** Get todos linked to a specific draft. */
export async function getTodosForDraft(draftId: string): Promise<RepoTodo[]> {
  try {
    const records = await db<RepoTodoRecord>('repo_todos').where('linked_draft_id', draftId).orderBy('created_at', 'asc');
    return records.map(toTodoDomain);
  } catch (error) {
    logger.error({ error: (error as Error).message, draftId }, 'Failed to get todos for draft');
    throw error;
  }
}
