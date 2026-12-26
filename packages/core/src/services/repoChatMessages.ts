/**
 * Service for managing repository chat message persistence.
 */

import { db } from '../db/connection.js';
import logger from '../utils/logger.js';

export interface ChatMessageRecord {
  id: number;
  message_id: string;
  repository: string;
  role: 'user' | 'assistant';
  content: string;
  timestamp: string;
  estimated_duration_ms: number | null;
  actual_duration_ms: number | null;
  is_historical_estimate: boolean | null;
  created_at: string;
}

export interface ChatMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  timestamp: number;
  metadata?: {
    estimatedDurationMs?: number;
    actualDurationMs?: number;
    isHistoricalEstimate?: boolean;
  };
}

export interface SaveMessageParams {
  messageId: string;
  repository: string;
  role: 'user' | 'assistant';
  content: string;
  timestamp: number;
  estimatedDurationMs?: number;
  actualDurationMs?: number;
  isHistoricalEstimate?: boolean;
}

/**
 * Get all chat messages for a repository, ordered by timestamp.
 */
export async function getMessagesForRepository(repository: string): Promise<ChatMessage[]> {
  try {
    const records = await db<ChatMessageRecord>('repo_chat_messages')
      .where('repository', repository)
      .orderBy('timestamp', 'asc');

    return records.map((record) => ({
      id: record.message_id,
      role: record.role,
      content: record.content,
      timestamp: new Date(record.timestamp).getTime(),
      metadata: record.role === 'assistant' || record.estimated_duration_ms != null ||
        record.actual_duration_ms != null || record.is_historical_estimate != null ? {
        estimatedDurationMs: record.estimated_duration_ms ?? undefined,
        actualDurationMs: record.actual_duration_ms ?? undefined,
        isHistoricalEstimate: record.is_historical_estimate == null ? undefined : Boolean(record.is_historical_estimate),
      } : undefined,
    }));
  } catch (error) {
    logger.error({ error: (error as Error).message, repository }, 'Failed to get chat messages');
    throw error;
  }
}

/** An existing ID cannot be rebound to a different message or repository. */
export class ChatMessageConflictError extends Error {
  constructor() {
    super('Message ID already exists with different data');
    this.name = 'ChatMessageConflictError';
  }
}

/**
 * Save an entire batch or none of it. Exact retries are successful, but existing
 * rows are immutable. The unique constraint serializes competing inserts; only
 * inspect a conflicting row inside the requested repository's shared history.
 */
export async function saveMessagesForRepository(repository: string, messages: readonly Omit<SaveMessageParams, 'repository'>[]): Promise<void> {
  await db.transaction(async trx => {
    for (const params of messages) {
      const row = {
        message_id: params.messageId,
        repository,
        role: params.role,
        content: params.content,
        timestamp: new Date(params.timestamp).toISOString(),
        estimated_duration_ms: params.estimatedDurationMs ?? null,
        actual_duration_ms: params.actualDurationMs ?? null,
        is_historical_estimate: params.isHistoricalEstimate ?? null,
      };
      const inserted = await trx<ChatMessageRecord>('repo_chat_messages')
        .insert(row)
        .onConflict('message_id').ignore()
        .returning('message_id');
      if (inserted.length > 0) continue;

      const existing = await trx<ChatMessageRecord>('repo_chat_messages')
        .where({ repository, message_id: row.message_id })
        .first();
      // SQLite returns booleans as integers. Compare null separately from false.
      const existingHistorical = existing?.is_historical_estimate == null
        ? null : Boolean(existing.is_historical_estimate);
      if (!existing ||
          existing.role !== row.role ||
          existing.content !== row.content ||
          new Date(existing.timestamp).getTime() !== params.timestamp ||
          existing.estimated_duration_ms !== row.estimated_duration_ms ||
          existing.actual_duration_ms !== row.actual_duration_ms ||
          existingHistorical !== row.is_historical_estimate) {
        throw new ChatMessageConflictError();
      }
    }
  });
}

/** Save a single message using the same immutable insert semantics. */
export async function saveMessage({ repository, ...message }: SaveMessageParams): Promise<void> {
  await saveMessagesForRepository(repository, [message]);
}

/**
 * Delete a single chat message by its ID.
 */
export async function deleteMessage(messageId: string): Promise<boolean> {
  try {
    const deleted = await db<ChatMessageRecord>('repo_chat_messages')
      .where('message_id', messageId)
      .del();

    logger.debug({ messageId, deleted }, 'Chat message deleted');
    return deleted > 0;
  } catch (error) {
    logger.error({ error: (error as Error).message, messageId }, 'Failed to delete chat message');
    throw error;
  }
}

/**
 * Clear all chat messages for a repository.
 */
export async function clearMessagesForRepository(repository: string): Promise<number> {
  try {
    const deleted = await db<ChatMessageRecord>('repo_chat_messages')
      .where('repository', repository)
      .del();

    logger.info({ repository, deleted }, 'Chat messages cleared for repository');
    return deleted;
  } catch (error) {
    logger.error({ error: (error as Error).message, repository }, 'Failed to clear chat messages');
    throw error;
  }
}
