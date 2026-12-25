import type { BatchReorderItem, CreateCategoryParams, CreateTodoParams, UpdateCategoryParams, UpdateTodoParams } from './repoTodosTypes.js';

/** A field-specific request problem, safe to return to the authenticated caller. */
export class RepoTodoValidationError extends Error {
    constructor(field: string, detail: string) {
        super(`${field} ${detail}`);
        this.name = 'RepoTodoValidationError';
    }
}

function requireRecord(value: unknown): void {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new RepoTodoValidationError('body', 'must be an object');
}

function requireString(value: unknown, field: string): void {
    if (typeof value !== 'string' || value.length === 0) throw new RepoTodoValidationError(field, 'must be a non-empty string');
}

function optionalString(value: unknown, field: string): void {
    if (value !== undefined && typeof value !== 'string') throw new RepoTodoValidationError(field, 'must be a string');
}

function optionalCategoryId(value: unknown, field = 'categoryId'): void {
    if (value !== undefined && value !== null && (typeof value !== 'string' || !value.trim())) {
        throw new RepoTodoValidationError(field, 'must be a non-empty string or null');
    }
}

export function validateOrderIndex(value: unknown, field = 'orderIndex', required = false): void {
    if (!required && value === undefined) return;
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
        throw new RepoTodoValidationError(field, 'must be a non-negative safe integer');
    }
}

export function validateCreateCategory(params: CreateCategoryParams): void {
    requireRecord(params);
    requireString(params.categoryId, 'categoryId');
    requireString(params.userId, 'userId');
    requireString(params.repository, 'repository');
    requireString(params.name, 'name');
    validateOrderIndex(params.orderIndex);
}

export function validateUpdateCategory(updates: UpdateCategoryParams): void {
    requireRecord(updates);
    optionalString(updates.name, 'name');
    validateOrderIndex(updates.orderIndex);
}

export function validateCreateTodo(params: CreateTodoParams): void {
    requireRecord(params);
    requireString(params.todoId, 'todoId');
    requireString(params.userId, 'userId');
    requireString(params.repository, 'repository');
    requireString(params.content, 'content');
    optionalCategoryId(params.categoryId);
    validateOrderIndex(params.orderIndex);
}

export function validateUpdateTodo(updates: UpdateTodoParams): void {
    requireRecord(updates);
    optionalCategoryId(updates.categoryId);
    optionalString(updates.content, 'content');
    validateOrderIndex(updates.orderIndex);
    if (updates.isCompleted !== undefined && typeof updates.isCompleted !== 'boolean') {
        throw new RepoTodoValidationError('isCompleted', 'must be a boolean');
    }
    if (updates.linkedDraftId !== null) optionalString(updates.linkedDraftId, 'linkedDraftId');
}

/** Validate every batch item before entering a write transaction. */
export function validateReorderItems(items: BatchReorderItem[]): void {
    if (!Array.isArray(items)) throw new RepoTodoValidationError('items', 'must be an array');
    for (const [index, item] of items.entries()) {
        const field = `items[${index}]`;
        if (!item || typeof item !== 'object' || Array.isArray(item)) throw new RepoTodoValidationError(field, 'must be an object');
        requireString(item.id, `${field}.id`);
        validateOrderIndex(item.orderIndex, `${field}.orderIndex`, true);
        optionalCategoryId(item.categoryId, `${field}.categoryId`);
    }
}
