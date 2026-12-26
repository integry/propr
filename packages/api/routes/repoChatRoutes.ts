import type { Request, Response } from 'express';
import type { FlatRequest } from '../requestTypes.js';
import {
  buildSummaryContext,
  runLightweightLLMAnalysis,
  getGitHubInstallationToken,
  ensureRepoCloned,
  generateCorrelationId,
  loadSettings,
  getEffectiveTokenLimit,
  estimateLlmDuration,
  estimateTokens,
  getMessagesForRepository,
  saveMessagesForRepository,
  ChatMessageConflictError,
  type SaveMessageParams,
  deleteMessage as deleteMessageFromDb,
  clearMessagesForRepository,
  resolveConfiguredModel
} from '@propr/core';

interface ChatMessage {
  role: 'user' | 'assistant';
  content: string;
}

interface RepoChatRequest {
  repository: string;
  branch?: string;
  prompt: string;
  history?: ChatMessage[];
  model?: string;
  contextLevel?: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isDuration(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

type ValidatedMessage = Omit<SaveMessageParams, 'repository'>;

type ValidatedMetadata = Pick<SaveMessageParams, 'estimatedDurationMs' | 'actualDurationMs' | 'isHistoricalEstimate'>;

function validateMetadata(metadata: unknown, field: string): ValidatedMetadata | string {
  if (metadata === undefined) return {};
  if (!isRecord(metadata)) return `${field} must be an object`;
  if (metadata.estimatedDurationMs !== undefined && !isDuration(metadata.estimatedDurationMs)) {
    return `${field}.estimatedDurationMs must be a non-negative integer`;
  }
  if (metadata.actualDurationMs !== undefined && !isDuration(metadata.actualDurationMs)) {
    return `${field}.actualDurationMs must be a non-negative integer`;
  }
  if (metadata.isHistoricalEstimate !== undefined && typeof metadata.isHistoricalEstimate !== 'boolean') {
    return `${field}.isHistoricalEstimate must be a boolean`;
  }
  return {
    estimatedDurationMs: metadata.estimatedDurationMs,
    actualDurationMs: metadata.actualDurationMs,
    isHistoricalEstimate: metadata.isHistoricalEstimate,
  };
}

function validateMessage(value: unknown, index: number): ValidatedMessage | string {
  const field = `messages[${index}]`;
  if (!isRecord(value)) return `${field} must be an object`;
  if (typeof value.id !== 'string' || value.id.trim().length === 0) return `${field}.id must be a non-empty string`;
  if (value.role !== 'user' && value.role !== 'assistant') return `${field}.role must be user or assistant`;
  if (typeof value.content !== 'string') return `${field}.content must be a string`;
  if (typeof value.timestamp !== 'number' || !Number.isSafeInteger(value.timestamp) ||
      !Number.isFinite(new Date(value.timestamp).getTime())) {
    return `${field}.timestamp must be a valid epoch timestamp in milliseconds`;
  }

  const metadata = validateMetadata(value.metadata, `${field}.metadata`);
  if (typeof metadata === 'string') return metadata;
  return {
    messageId: value.id,
    role: value.role,
    content: value.content,
    timestamp: value.timestamp,
    ...metadata,
  };
}

export function createRepoChatRoutes() {
  /**
   * GET /api/repos/chat/messages?repository=owner/repo
   * Get all persisted chat messages for a repository
   */
  async function getMessages(req: Request, res: Response): Promise<void> {
    try {
      const repository = req.query.repository as string;

      if (!repository || typeof repository !== 'string') {
        res.status(400).json({ error: 'repository query parameter is required' });
        return;
      }

      const messages = await getMessagesForRepository(repository);
      res.json({ messages });
    } catch (error) {
      console.error('Error getting chat messages:', error);
      res.status(500).json({ error: error instanceof Error ? error.message : 'Internal server error' });
    }
  }

  /**
   * POST /api/repos/chat/messages
   * Save chat messages for a repository
   */
  async function saveMessages(req: Request, res: Response): Promise<void> {
    try {
      const { repository, messages } = isRecord(req.body) ? req.body : {};

      if (!repository || typeof repository !== 'string') {
        res.status(400).json({ error: 'repository is required' });
        return;
      }

      if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository) || repository.length > 255) {
        res.status(400).json({ error: 'repository must be in owner/repo format' });
        return;
      }

      if (!Array.isArray(messages)) {
        res.status(400).json({ error: 'messages must be an array' });
        return;
      }

      const validated: ValidatedMessage[] = [];
      for (let index = 0; index < messages.length; index++) {
        const message = validateMessage(messages[index], index);
        if (typeof message === 'string') {
          res.status(400).json({ error: message });
          return;
        }
        validated.push(message);
      }

      await saveMessagesForRepository(repository, validated);
      res.json({ success: true, savedCount: validated.length });
    } catch (error) {
      if (error instanceof ChatMessageConflictError) {
        res.status(409).json({ error: error.message });
        return;
      }
      // Never return a SQL error (or log the SQL and its chat content).
      console.error('Error saving chat messages');
      res.status(500).json({ error: 'Failed to save chat messages' });
    }
  }

  /**
   * DELETE /api/repos/chat/messages/:messageId
   * Delete a single chat message
   */
  async function deleteMessage(req: FlatRequest, res: Response): Promise<void> {
    try {
      const { messageId } = req.params;

      if (!messageId) {
        res.status(400).json({ error: 'messageId is required' });
        return;
      }

      const deleted = await deleteMessageFromDb(messageId);
      res.json({ success: deleted });
    } catch (error) {
      console.error('Error deleting chat message:', error);
      res.status(500).json({ error: error instanceof Error ? error.message : 'Internal server error' });
    }
  }

  /**
   * DELETE /api/repos/chat/messages?repository=owner/repo
   * Clear all chat messages for a repository
   */
  async function clearMessages(req: Request, res: Response): Promise<void> {
    try {
      const repository = req.query.repository as string;

      if (!repository || typeof repository !== 'string') {
        res.status(400).json({ error: 'repository query parameter is required' });
        return;
      }

      const deletedCount = await clearMessagesForRepository(repository);
      res.json({ success: true, deletedCount });
    } catch (error) {
      console.error('Error clearing chat messages:', error);
      res.status(500).json({ error: error instanceof Error ? error.message : 'Internal server error' });
    }
  }

  async function postChat(req: Request, res: Response): Promise<void> {
    const correlationId = generateCorrelationId();

    try {
      const { repository, branch, prompt, history = [], model: requestedModel, contextLevel } = (req.body ?? {}) as RepoChatRequest;

      // Validate required fields
      if (!repository || typeof repository !== 'string') {
        res.status(400).json({ error: 'repository is required and must be a string' });
        return;
      }

      if (!prompt || typeof prompt !== 'string') {
        res.status(400).json({ error: 'prompt is required and must be a string' });
        return;
      }

      // Parse repository into owner and name
      const [owner, repoName] = repository.split('/');
      if (!owner || !repoName) {
        res.status(400).json({ error: 'Invalid repository format. Expected "owner/repo"' });
        return;
      }

      // Get GitHub authentication token
      let authToken: string;
      try {
        authToken = await getGitHubInstallationToken();
      } catch {
        res.status(500).json({ error: 'Failed to obtain GitHub authentication' });
        return;
      }

      // Ensure the repository is cloned/accessible
      const repoUrl = `https://github.com/${owner}/${repoName}.git`;
      let worktreePath: string;
      try {
        worktreePath = await ensureRepoCloned({ repoUrl, owner, repoName, authToken, baseBranch: branch });
      } catch (cloneError) {
        res.status(500).json({ error: `Failed to access repository: ${(cloneError as Error).message}` });
        return;
      }

      // Build codebase context using summaries
      // Use contextLevel to determine token budget (default 50% = expanded)
      const contextPercentage = contextLevel ?? 50;
      const tokenBudget = getEffectiveTokenLimit(requestedModel, contextPercentage);
      const summaryResult = await buildSummaryContext({
        repoName: repository,
        branch,
        correlationId,
        tokenBudget
      });

      // Build conversation history string
      const historyContext = history.length > 0
        ? history.map(msg => `${msg.role === 'user' ? 'User' : 'Assistant'}: ${msg.content}`).join('\n\n')
        : '';

      // Construct the system prompt with codebase context
      const systemPrompt = `You are a helpful assistant that answers questions about the ${repository} codebase.

## Codebase Context
The following summaries describe the structure and contents of the repository:

${summaryResult.context || 'No codebase summaries available. The repository may not be indexed yet.'}

## Instructions
- Answer the user's question based on the codebase context provided above.
- If the question cannot be answered from the available context, say so clearly.
- Be concise and helpful in your responses.
- When referencing specific files or directories, use the exact paths from the context.`;

      // Build the full prompt including history
      const fullPrompt = historyContext
        ? `${systemPrompt}\n\n## Conversation History\n${historyContext}\n\n## Current Question\n${prompt}`
        : `${systemPrompt}\n\n## Question\n${prompt}`;

      // Get model settings - use requested model or fall back to settings
      const settings = await loadSettings();
      const model = await resolveConfiguredModel(requestedModel || settings.planner_context_model);

      // Estimate input tokens and duration for the request
      const estimatedInputTokens = estimateTokens(fullPrompt);
      const estimation = await estimateLlmDuration({
        executionType: 'repo-chat',
        modelName: model,
        inputTokenCount: estimatedInputTokens,
        correlationId
      });

      // Call the LLM
      const issueRef = { number: 0, repoOwner: owner, repoName };
      const startTime = Date.now();
      const reply = await runLightweightLLMAnalysis({
        prompt: fullPrompt,
        model,
        correlationId,
        worktreePath,
        githubToken: authToken,
        issueRef,
        executionType: 'repo-chat',
        metadata: {
          type: 'repo-chat',
          repository,
          branch,
          historyLength: history.length
        }
      });
      const actualDurationMs = Date.now() - startTime;

      res.json({
        reply,
        estimatedDurationMs: estimation.estimatedDurationMs,
        actualDurationMs,
        isHistoricalEstimate: estimation.isHistoricalEstimate
      });
    } catch (error) {
      console.error('Error in /api/repos/chat:', error);
      res.status(500).json({ error: error instanceof Error ? error.message : 'Internal server error' });
    }
  }

  return {
    postChat,
    getMessages,
    saveMessages,
    deleteMessage,
    clearMessages
  };
}
