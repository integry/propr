import {
  appendClaudeAssistantMessageEvents,
  appendClaudeUserMessageEvents,
  deriveCurrentTask,
  mapTodoItems,
  type ClaudeMessageContent,
  type ClaudeMessageContext,
  type ConversationResult,
  type PendingSubagent,
  type TodoItem
} from './liveDetailsCodexParser.js';
import { isAntigravityStreamEnvelope } from '../services/redisOutputParserAntigravity.js';

export interface ExecutionDetailRow { event_type: string; event_timestamp: string; content: string | null; is_error: number | boolean | null; tool_name: string | null; tool_input: string | null; metadata: string | null; }
interface RawExecutionEvent {
  type?: string; role?: string; content?: unknown; tool?: string; params?: { file_path?: string; command?: string }; message?: string; result?: string;
  source?: string;
  item?: { id?: string; type?: string; text?: string; command?: string; aggregated_output?: string; exit_code?: number | null; items?: Array<{ text?: string; completed?: boolean; status?: string }> };
  is_error?: boolean;
  status?: string;
}

type PendingCommandStarts = Map<string, string[]>;
const CODEX_LIFECYCLE_EVENT_TYPES = new Set([
  'thread.started',
  'turn.started',
  'turn.completed',
  'item.started',
  'item.updated',
  'item.completed'
]);

export function parseExecutionDetailsRows(details: ExecutionDetailRow[]): Omit<ConversationResult, 'tokenUsage'> {
  const events: Array<Record<string, unknown>> = [];
  let todos: TodoItem[] = [];
  const pendingSubagents = new Map<string, PendingSubagent>();
  const pendingCommandStarts: PendingCommandStarts = new Map();
  for (const row of details) {
    const timestamp = row.event_timestamp;
    const metadataHandled = appendEventFromMetadata(
      row,
      { timestamp, events, pendingSubagents, setTodos: nextTodos => { todos = nextTodos; } },
      pendingCommandStarts
    );
    if (metadataHandled) continue;
    // A Codex protocol row is not user-visible content. In the normal case its
    // metadata above contains the full event; this guard also prevents a
    // malformed or partially copied envelope from leaking as a JSON thought.
    if (CODEX_LIFECYCLE_EVENT_TYPES.has(row.event_type)) continue;
    if (appendStoredMessageEvent(row, { timestamp, events, pendingSubagents, setTodos: nextTodos => { todos = nextTodos; } })) continue;
    if (appendToolUseEvent(row, timestamp, events)) continue;
    if (appendErrorEvent(row, timestamp, events)) continue;
    appendFallbackContentEvent(row, timestamp, events);
  }
  const currentTask = deriveCurrentTask(todos);
  return { events, todos, currentTask };
}

function appendModelSourceEvent(rawEvent: RawExecutionEvent, context: ClaudeMessageContext): boolean {
  if (rawEvent.source !== 'MODEL') return false;
  if (rawEvent.type === 'PLANNER_RESPONSE' && typeof rawEvent.content === 'string' && rawEvent.content.trim()) {
    context.events.push({ type: 'thought', content: rawEvent.content, timestamp: context.timestamp });
  }
  return true;
}

function appendCompletedCodexItem(rawEvent: RawExecutionEvent, context: ClaudeMessageContext, pendingCommandStarts: PendingCommandStarts): void {
  if (rawEvent.item?.type === 'reasoning' && rawEvent.item.text) {
    context.events.push({ type: 'thought', content: rawEvent.item.text, internalReasoning: true, timestamp: context.timestamp });
    return;
  }
  if (rawEvent.item?.type === 'agent_message' && rawEvent.item.text) {
    context.events.push({ type: 'thought', content: rawEvent.item.text, timestamp: context.timestamp });
    return;
  }
  if (rawEvent.item?.type === 'todo_list' && rawEvent.item.items) {
    context.setTodos(mapTodoItems(rawEvent.item.items));
    return;
  }
  if (rawEvent.item?.type === 'command_execution') {
    appendCompletedCommand(rawEvent, context, pendingCommandStarts);
  }
}

function appendRawEventByType(rawEvent: RawExecutionEvent, row: ExecutionDetailRow, context: ClaudeMessageContext): boolean {
  if (rawEvent.type === 'tool_use') {
    if (rawEvent.tool) {
      context.events.push({ type: 'tool_use', toolName: rawEvent.tool, input: rawEvent.params, timestamp: context.timestamp });
    }
    return true;
  }
  if (rawEvent.type === 'error') {
    context.events.push({ type: 'tool_result', result: rawEvent.message || rawEvent.result || rawEvent.content || row.content || 'Execution error', isError: true, timestamp: context.timestamp });
    return true;
  }
  if (rawEvent.type === 'tool_result') {
    context.events.push({
      type: 'tool_result',
      result: rawEvent.message || rawEvent.result || rawEvent.content || row.content || 'Execution error',
      isError: Boolean(rawEvent.is_error) || rawEvent.status === 'error' || Boolean(row.is_error),
      timestamp: context.timestamp
    });
    return true;
  }
  return false;
}

function appendEventFromMetadata(row: ExecutionDetailRow, context: ClaudeMessageContext, pendingCommandStarts: PendingCommandStarts): boolean {
  if (!row.metadata) return false;
  try {
    const rawEvent = JSON.parse(row.metadata) as RawExecutionEvent;
    if (appendModelSourceEvent(rawEvent, context)) return true;
    if (rawEvent.source === 'USER_EXPLICIT' || rawEvent.source === 'SYSTEM') return true;
    if (appendAntigravityStreamEnvelope(rawEvent, context)) return true;
    if (appendMetadataMessageEvent(rawEvent, context)) return true;
    if (appendRawEventByType(rawEvent, row, context)) return true;
    if (appendCodexLifecycleEvent(rawEvent, context, pendingCommandStarts)) return true;
  } catch (error) {
    console.error('[live-details] Failed to parse execution detail metadata:', error);
  }
  return false;
}

/**
 * A raw agy stream-json envelope, as Antigravity goal attempts persisted their
 * trace before it was stored Claude-shaped: the narration of an `agent_response`
 * step and a result's response are text; every other envelope shows nothing.
 */
function appendAntigravityStreamEnvelope(rawEvent: unknown, context: ClaudeMessageContext): boolean {
  if (!isAntigravityStreamEnvelope(rawEvent)) return false;
  const update = rawEvent.event === 'step_update' ? rawEvent.step_update : undefined;
  const text = update
    ? (String(update.step_type).toUpperCase() === 'AGENT_RESPONSE' ? update.text_delta : undefined)
    : rawEvent.event === 'result' ? rawEvent.result?.response : undefined;
  if (typeof text === 'string' && text.trim()) context.events.push({ type: 'thought', content: text, timestamp: context.timestamp });
  return true;
}

function appendMetadataMessageEvent(rawEvent: RawExecutionEvent, context: ClaudeMessageContext): boolean {
  if (rawEvent.type !== 'message') return false;
  if (!rawEvent.content) return true;
  if (rawEvent.role === 'assistant') {
    if (typeof rawEvent.content === 'string') {
      context.events.push({ type: 'thought', content: rawEvent.content, timestamp: context.timestamp });
      return true;
    }
    const assistantContent = extractMessageContentBlocks(rawEvent.content);
    if (assistantContent) appendClaudeAssistantMessageEvents(assistantContent, context);
    return true;
  }
  if (rawEvent.role === 'user') {
    const userContent = extractMessageContentBlocks(rawEvent.content);
    if (userContent) appendClaudeUserMessageEvents(userContent, context);
  }
  return true;
}

function extractMessageContentBlocks(content: unknown): ClaudeMessageContent[] | null {
  if (Array.isArray(content)) return content as ClaudeMessageContent[];
  if (content && typeof content === 'object' && Array.isArray((content as { content?: unknown }).content)) {
    return (content as { content: ClaudeMessageContent[] }).content;
  }
  return null;
}

// The metrics writer stores the *message* as JSON. Antigravity emits an empty
// system init and an empty result when the terminal answer repeats streamed
// narration. Interpret those by row type, never by the shape of authored text.
function appendLifecycleMessage(row: ExecutionDetailRow, message: Record<string, unknown>, context: ClaudeMessageContext): boolean {
  const blocks = message.content;
  if (row.tool_name || Object.keys(message).length !== 1 || !Array.isArray(blocks)) return false;
  if (blocks.length) return false; // Nonempty results keep their existing content-block projection.
  if (row.is_error) {
    context.events.push({ type: 'tool_result', result: 'Execution error', isError: true, timestamp: context.timestamp });
  }
  return true;
}

function appendStoredMessageEvent(row: ExecutionDetailRow, context: ClaudeMessageContext): boolean {
  if (!['user', 'assistant', 'system', 'result'].includes(row.event_type) || !row.content) return false;
  let message: unknown;
  try {
    message = JSON.parse(row.content);
  } catch {
    return false;
  }
  if (!message || typeof message !== 'object' || Array.isArray(message)) return false;
  if (row.event_type === 'system' || row.event_type === 'result') {
    return appendLifecycleMessage(row, message as Record<string, unknown>, context);
  }
  // A Claude message row is consumed whole, as the live Claude parser consumes
  // it: user text (including the prepended prompt) and empty messages show nothing.
  const contentBlocks = (message as { content?: unknown }).content;
  if (typeof contentBlocks === 'string' && row.event_type === 'assistant' && contentBlocks.trim()) {
    context.events.push({ type: 'thought', content: contentBlocks, timestamp: context.timestamp });
  }
  if (!Array.isArray(contentBlocks)) return true;
  if (row.event_type === 'assistant') appendClaudeAssistantMessageEvents(contentBlocks as ClaudeMessageContent[], context);
  else appendClaudeUserMessageEvents(contentBlocks as ClaudeMessageContent[], context);
  return true;
}

function appendCodexLifecycleEvent(rawEvent: RawExecutionEvent, context: ClaudeMessageContext, pendingCommandStarts: PendingCommandStarts): boolean {
  if (!rawEvent.type || !CODEX_LIFECYCLE_EVENT_TYPES.has(rawEvent.type)) return false;
  if (rawEvent.type === 'item.started') appendStartedCommand(rawEvent, context, pendingCommandStarts);
  if (rawEvent.type === 'item.updated' && rawEvent.item?.type === 'todo_list' && rawEvent.item.items) {
    context.setTodos(mapTodoItems(rawEvent.item.items));
  }
  if (rawEvent.type === 'item.completed') appendCompletedCodexItem(rawEvent, context, pendingCommandStarts);
  return true;
}

function appendStartedCommand(rawEvent: RawExecutionEvent, context: ClaudeMessageContext, pendingCommandStarts: PendingCommandStarts): void {
  const command = rawEvent.item?.type === 'command_execution' ? rawEvent.item.command : undefined;
  if (!command) return;
  context.events.push({ type: 'tool_use', toolName: 'command_execution', input: { command }, timestamp: context.timestamp });
  const key = commandExecutionKey(rawEvent);
  if (!key) return;
  const pending = pendingCommandStarts.get(key) ?? [];
  pending.push(command);
  pendingCommandStarts.set(key, pending);
}

function appendCompletedCommand(rawEvent: RawExecutionEvent, context: ClaudeMessageContext, pendingCommandStarts: PendingCommandStarts): void {
  const command = rawEvent.item?.command;
  if (command && !consumePendingCommandStart(rawEvent, command, pendingCommandStarts)) {
    context.events.push({ type: 'tool_use', toolName: 'command_execution', input: { command }, timestamp: context.timestamp });
  }
  context.events.push({
    type: 'tool_result',
    result: rawEvent.item?.aggregated_output ?? '',
    isError: rawEvent.item?.exit_code != null && rawEvent.item.exit_code !== 0,
    timestamp: context.timestamp
  });
}

function commandExecutionKey(rawEvent: RawExecutionEvent): string | null {
  if (rawEvent.item?.type !== 'command_execution' || !rawEvent.item.command) return null;
  return rawEvent.item.id ? `id:${rawEvent.item.id}` : `command:${rawEvent.item.command}`;
}

function consumePendingCommandStart(rawEvent: RawExecutionEvent, command: string, pendingCommandStarts: PendingCommandStarts): boolean {
  const key = commandExecutionKey(rawEvent);
  if (!key) return false;
  const pending = pendingCommandStarts.get(key);
  if (!pending) return false;
  const index = pending.indexOf(command);
  if (index === -1) return false;
  pending.splice(index, 1);
  if (pending.length === 0) pendingCommandStarts.delete(key);
  return true;
}

function parseToolInput(toolInput: string | null): { file_path?: string; command?: string } | undefined {
  if (!toolInput) return undefined;
  try { return JSON.parse(toolInput) as { file_path?: string; command?: string }; } catch { return undefined; }
}

function appendToolUseEvent(row: ExecutionDetailRow, timestamp: string, events: Array<Record<string, unknown>>): boolean {
  if (row.event_type !== 'tool_use' || !row.tool_name) return false;
  events.push({ type: 'tool_use', toolName: row.tool_name, input: parseToolInput(row.tool_input), timestamp });
  return true;
}

function appendErrorEvent(row: ExecutionDetailRow, timestamp: string, events: Array<Record<string, unknown>>): boolean {
  if (row.event_type !== 'error') return false;
  events.push({ type: 'tool_result', result: row.content || 'Execution error', isError: true, timestamp });
  return true;
}

function appendFallbackContentEvent(row: ExecutionDetailRow, timestamp: string, events: Array<Record<string, unknown>>): void {
  if (!row.content) return;
  events.push({
    type: row.tool_name ? 'tool_result' : 'thought',
    content: row.tool_name ? undefined : row.content,
    result: row.tool_name ? row.content : undefined,
    isError: Boolean(row.is_error),
    ...(!row.tool_name && row.event_type.toLowerCase().includes('reasoning') ? { internalReasoning: true } : {}),
    timestamp,
  });
}
