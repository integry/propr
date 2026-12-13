/* eslint-disable max-lines */
import type { ConversationEvent, TodoItem, TokenUsageInfo } from '@propr/shared';
import {
  grokStreamEvent,
  isOpenCodeJsonlEvent,
  normalizeOpenCodeTimestamp,
  normalizeOpenCodeUsage,
  openCodeCodeModeToolDisplay,
} from '@propr/core';
import { extractOpenCodeAssistantSegments } from '../routes/liveDetailsOpenCodeParser.js';
import { parseVibeTranscriptOutput, processVibe3Entry, processVibeRoleRecord } from './redisOutputParserVibe.js';
import { createPiStreamState, isPiJsonLine, processPiRecord, type PiStreamState } from './redisOutputParserPi.js';
import { createAntigravityStreamProjectionState, isAntigravityStreamEnvelope, processAntigravityStreamEnvelope, type AntigravityStreamProjectionState } from './redisOutputParserAntigravity.js';

/** Result from parsing Redis output */
export interface ParsedRedisOutput {
  events: ConversationEvent[]; todos: TodoItem[]; currentTask: string | null; tokenUsage: TokenUsageInfo | null; totalEventCount: number;
  nativeGoal: NativeGoalProjection | null;
}

export interface NativeGoalProjection {
  objective: string;
  status: string;
  tokenBudget: number | null;
  tokensUsed: number;
  timeUsedSeconds: number;
}

export interface RedisOutputParseOptions {
  executionStartTimestamp?: string | null;
}

/** State accumulated while parsing lines */
interface ParseState {
  events: ConversationEvent[];
  todos: TodoItem[];
  tokenUsage: { input_tokens: number; output_tokens: number; cache_creation_input_tokens: number; cache_read_input_tokens: number };
  codexTurnCompletedUsage: ParseState['tokenUsage'] | null;
  codexResultUsage: ParseState['tokenUsage'] | null;
  lastOpenCodeCumulativeTopLevelUsage: { input_tokens: number; output_tokens: number; cache_creation_input_tokens: number; cache_read_input_tokens: number } | null;
  pendingAssistantMessage: string; pendingAssistantTimestamp: string | null; pendingAssistantInternalReasoning: boolean;
  antigravityStreamActive: boolean;
  /** agy stream-json (`event:` envelope) projection state. */
  antigravityStream: AntigravityStreamProjectionState;
  syntheticTimestampBaseMs: number | null;
  syntheticTimestampIndex: number;
  seenEventFingerprints: Set<string>;
  emittedAntigravityToolUseIds: Set<string>;
  emittedOpenCodeToolUseIds: Set<string>;
  emittedOpenCodeToolResultIds: Set<string>;
  nativeGoal: NativeGoalProjection | null;
  /** Live projection only: the record that started the buffered assistant message. */
  pendingAssistantKey: string | null;
  eventKeys: WeakMap<object, string>;
  /**
   * Live projection only: `events.length` wherever the current record skipped an
   * event already emitted by an earlier record. The skipped event keeps its slot,
   * so later events of the record keep their IDs once that earlier record is trimmed.
   */
  skippedSlots: number[];
  pi: PiStreamState;
}

interface OpenCodeRedisEventUsage {
  topLevel: ParseState['tokenUsage']; nested: ParseState['tokenUsage']; cumulative: boolean;
}

interface OpenCodeRedisEvent {
  type?: string; timestamp?: string | number; sessionID?: string; sessionId?: string; session_id?: string;
  part?: OpenCodeRedisPart; parts?: OpenCodeRedisPart[];
  message?: { role?: string; content?: unknown; text?: string; delta?: string; parts?: OpenCodeRedisPart[]; usage?: Record<string, unknown> };
  response?: { content?: unknown; text?: string; delta?: string; usage?: Record<string, unknown> };
  tool?: string; tool_name?: string; name?: string; input?: Record<string, unknown>; parameters?: Record<string, unknown>; args?: Record<string, unknown>;
  output?: string; result?: string; status?: string; id?: string; callID?: string; tool_id?: string; error?: string | { message?: string; name?: string; data?: { message?: string } };
  usage?: Record<string, unknown>; stats?: Record<string, unknown>; tokens?: Record<string, unknown>;
}

interface CodexEvent {
  type?: string;
  role?: string;
  content?: unknown;
  tool?: string;
  params?: unknown;
  message?: string;
  result?: unknown;
  is_error?: boolean;
  status?: string;
  item?: CodexItem;
  usage?: { input_tokens?: number; output_tokens?: number; cached_input_tokens?: number };
}

interface CodexItem {
  type?: string;
  text?: string;
  command?: string;
  aggregated_output?: string;
  exit_code?: number;
  changes?: Array<{ kind: string; path: string }>;
  items?: Array<{ text: string; completed: boolean }>;
}

interface CodexAppServerEvent {
  id?: number;
  method?: string;
  emittedAtMs?: number;
  error?: { message?: string };
  params?: {
    item?: Record<string, unknown>;
    plan?: Array<{ step?: string; status?: string }>;
    tokenUsage?: Record<string, unknown>;
    usage?: Record<string, unknown>;
    message?: string;
    goal?: Record<string, unknown>;
  };
}

/** Max content length for truncation */
const MAX_CONTENT_LENGTH = 2000;
const OPEN_CODE_TOOL_USE_TYPES = ['tool_use', 'tool', 'tool_call'];
const OPEN_CODE_TOOL_RESULT_TYPES = ['tool_result', 'tool_response'];
const ANTIGRAVITY_TRANSCRIPT_SOURCES = new Set(['MODEL', 'USER_EXPLICIT', 'SYSTEM']);

/**
 * Truncate long content strings
 */
function truncateContent(content: string | undefined): string {
  if (!content) return '';
  if (content.length <= MAX_CONTENT_LENGTH) return content;
  return content.substring(0, MAX_CONTENT_LENGTH) + '... [truncated]';
}

/**
 * Parse todo items array to TodoItem[]
 */
function parseTodoItems(items: Array<{ text: string; completed: boolean }>): TodoItem[] {
  return items.map((t, i) => ({ id: `todo-${i}`, content: t.text, status: t.completed ? 'completed' as const : 'pending' as const }));
}

/**
 * Process Codex item.completed event
 */
function processCodexItem(
  item: CodexItem,
  timestamp: string,
  events: ConversationEvent[]
): TodoItem[] | null {
  switch (item.type) {
    case 'reasoning':
      if (item.text) {
        events.push({ type: 'thought' as const, content: item.text, internalReasoning: true, timestamp });
      }
      break;
    case 'command_execution':
      events.push({ type: 'tool_use' as const, toolName: 'Bash', input: { command: item.command }, timestamp });
      if (item.aggregated_output) {
        events.push({ type: 'tool_result' as const, result: truncateContent(item.aggregated_output), isError: item.exit_code !== 0, timestamp });
      }
      break;
    case 'file_change':
      if (item.changes) {
        const changesList = item.changes.map(c => `${c.kind}: ${c.path}`).join('\n');
        events.push({ type: 'tool_use' as const, toolName: 'FileChange', input: { changes: item.changes }, timestamp });
        events.push({ type: 'tool_result' as const, result: changesList, isError: false, timestamp });
      }
      break;
    case 'agent_message':
      if (item.text) {
        events.push({ type: 'thought' as const, content: `**Result:** ${item.text}`, timestamp });
      }
      break;
    case 'todo_list':
      if (item.items) {
        return parseTodoItems(item.items);
      }
      break;
  }
  return null;
}

/**
 * Process Codex events (item.completed, item.updated, turn.completed)
 */
function processCodexMessage(event: CodexEvent, timestamp: string, state: ParseState): boolean {
  if (event.role !== 'assistant') return false;
  const content = textFromValue(event.content);
  if (content) state.events.push({ type: 'thought' as const, content: truncateContent(content), timestamp });
  return true;
}

function processCodexToolUse(event: CodexEvent, timestamp: string, state: ParseState): boolean {
  if (!event.tool) return false;
  state.events.push({
    type: 'tool_use' as const,
    toolName: event.tool,
    input: event.params as Record<string, unknown> | undefined,
    timestamp
  });
  return true;
}

function processCodexToolResult(event: CodexEvent, timestamp: string, state: ParseState): boolean {
  state.events.push({
    type: 'tool_result' as const,
    result: truncateContent(textFromValue(event.message) || textFromValue(event.result) || textFromValue(event.content) || 'Execution error'),
    isError: event.type === 'error' || Boolean(event.is_error) || event.status === 'error',
    timestamp
  });
  return true;
}

function processCodexItemCompleted(event: CodexEvent, timestamp: string, state: ParseState): boolean {
  if (!event.item) return false;
  const updatedTodos = processCodexItem(event.item, timestamp, state.events);
  if (updatedTodos) state.todos = updatedTodos;
  return true;
}

function processCodexItemUpdated(event: CodexEvent, _timestamp: string, state: ParseState): boolean {
  if (event.item?.type !== 'todo_list' || !event.item.items) return false;
  state.todos = parseTodoItems(event.item.items);
  return true;
}

function processCodexTurnCompleted(event: CodexEvent, _timestamp: string, state: ParseState): boolean {
  if (!event.usage) return false;
  const usage = {
    input_tokens: event.usage.input_tokens ?? 0,
    output_tokens: event.usage.output_tokens ?? 0,
    cache_creation_input_tokens: 0,
    cache_read_input_tokens: event.usage.cached_input_tokens ?? 0,
  };
  if (event.type === 'result') {
    // Legacy result usage is a cumulative fallback. A transcript containing
    // turn.completed events uses those per-turn records as the authority.
    state.codexResultUsage = usage;
    return true;
  }
  state.codexTurnCompletedUsage ??= emptyRedisTokenUsage();
  addRedisTokenUsage(state.codexTurnCompletedUsage, usage);
  return true;
}

function processCodexEvent(event: CodexEvent, timestamp: string, state: ParseState): boolean {
  switch (event.type) {
    case 'message':
      return processCodexMessage(event, timestamp, state);
    case 'tool_use':
      return processCodexToolUse(event, timestamp, state);
    case 'error':
    case 'tool_result':
      return processCodexToolResult(event, timestamp, state);
    case 'result':
      return event.usage ? processCodexTurnCompleted(event, timestamp, state) : true;
    case 'item.completed':
      return processCodexItemCompleted(event, timestamp, state);
    case 'item.updated':
      return processCodexItemUpdated(event, timestamp, state);
    case 'turn.completed':
      return processCodexTurnCompleted(event, timestamp, state);
    default:
      return false;
  }
}

function appServerUsage(event: CodexAppServerEvent): ParseState['tokenUsage'] | null {
  const params = event.params ?? {};
  const outer = (params.tokenUsage ?? params.usage ?? {}) as Record<string, unknown>;
  const usage = (outer.total ?? outer) as Record<string, unknown>;
  const normalized = {
    input_tokens: Number(usage.inputTokens ?? usage.input_tokens ?? 0),
    output_tokens: Number(usage.outputTokens ?? usage.output_tokens ?? 0),
    cache_creation_input_tokens: Number(usage.cacheCreationInputTokens ?? usage.cache_creation_input_tokens ?? 0),
    cache_read_input_tokens: Number(usage.cachedInputTokens ?? usage.cache_read_input_tokens ?? 0),
  };
  return hasRedisTokenUsage(normalized) ? normalized : null;
}

function processAppServerItem(item: Record<string, unknown>, timestamp: string, state: ParseState): void {
  const type = item.type;
  if (type === 'agentMessage' && typeof item.text === 'string') {
    state.events.push({ type: 'thought', content: truncateContent(item.text), timestamp });
    return;
  }
  if (type === 'reasoning') {
    const summary = Array.isArray(item.summary) ? item.summary.join('\n') : textFromValue(item.summary);
    if (summary) state.events.push({ type: 'thought', content: truncateContent(summary), internalReasoning: true, reasoningSummary: true, timestamp });
    return;
  }
  if (type === 'commandExecution') {
    state.events.push({ type: 'tool_use', toolName: 'Bash', input: { command: item.command }, timestamp });
    if (typeof item.aggregatedOutput === 'string') {
      state.events.push({ type: 'tool_result', result: truncateContent(item.aggregatedOutput), isError: Number(item.exitCode ?? 0) !== 0, timestamp });
    }
    return;
  }
  if (type === 'fileChange' && Array.isArray(item.changes)) {
    state.events.push({ type: 'tool_use', toolName: 'FileChange', input: { changes: item.changes }, timestamp });
    return;
  }
  if (type === 'mcpToolCall' || type === 'dynamicToolCall' || type === 'collabToolCall') {
    const toolName = String(item.tool ?? item.server ?? type);
    state.events.push({ type: 'tool_use', toolName, input: (item.arguments ?? {}) as Record<string, unknown>, timestamp });
    if (item.result || item.error) state.events.push({ type: 'tool_result', result: item.result ?? item.error, isError: Boolean(item.error), timestamp });
  }
}

function processAppServerPlan(event: CodexAppServerEvent, state: ParseState): void {
  state.todos = (event.params?.plan ?? []).map((entry, index) => ({
      id: `plan-${index}`,
      content: entry.step || `Step ${index + 1}`,
      status: entry.status === 'completed' ? 'completed' : entry.status === 'inProgress' ? 'in_progress' : 'pending',
  }));
}

function processAppServerGoal(event: CodexAppServerEvent, state: ParseState): void {
  const goal = event.params?.goal;
  if (typeof goal?.objective !== 'string' || typeof goal.status !== 'string') return;
  state.nativeGoal = {
    objective: goal.objective,
    status: goal.status,
    tokenBudget: typeof goal.tokenBudget === 'number' ? goal.tokenBudget : null,
    tokensUsed: Number(goal.tokensUsed ?? 0),
    timeUsedSeconds: Number(goal.timeUsedSeconds ?? 0),
  };
}

function processAppServerDiagnostic(event: CodexAppServerEvent, timestamp: string, state: ParseState): void {
  const content = event.error?.message || event.params?.message;
  if (content) {
    state.events.push({ type: 'tool_result', result: content, isError: event.method === 'error', timestamp });
  }
}

function processCodexAppServerEvent(event: CodexAppServerEvent, timestamp: string, state: ParseState): boolean {
  if (!event.method) return typeof event.id === 'number';
  if (event.method === 'turn/plan/updated') processAppServerPlan(event, state);
  else if (event.method === 'item/completed' && event.params?.item) processAppServerItem(event.params.item, timestamp, state);
  else if (event.method === 'thread/tokenUsage/updated') {
    const usage = appServerUsage(event);
    if (usage) mergeRedisTokenUsageByMax(state.tokenUsage, usage);
  } else if (event.method === 'thread/goal/updated') processAppServerGoal(event, state);
  else if (event.method === 'error' || event.method === 'warning') processAppServerDiagnostic(event, timestamp, state);
  return event.method === 'error' || event.method === 'warning'
    || event.method.startsWith('thread/') || event.method.startsWith('turn/')
    || event.method.startsWith('item/') || event.method.startsWith('model/');
}

/**
 * Process Antigravity events (message, tool_use, tool_result, result)
 */
function processAntigravityToolUse(
  event: { tool_name?: string; parameters?: unknown; tool_id?: string },
  timestamp: string,
  state: ParseState
): void {
  flushPendingMessage(state, timestamp);
  const id = event.tool_id;
  if (id && state.emittedAntigravityToolUseIds.has(id)) {
    state.skippedSlots.push(state.events.length);
    return;
  }
  if (id) state.emittedAntigravityToolUseIds.add(id);
  state.events.push({
    type: 'tool_use' as const,
    toolName: event.tool_name,
    input: event.parameters as Record<string, unknown> | undefined,
    id,
    timestamp
  });
}

function processAntigravityEvent(
  event: { type?: string; source?: string; role?: string; delta?: boolean; content?: string; tool_name?: string; parameters?: unknown; tool_id?: string; output?: string; result?: unknown; status?: string; stats?: { input_tokens?: number; output_tokens?: number; inputTokens?: number; outputTokens?: number } },
  timestamp: string,
  state: ParseState
): void {
  if (event.source === 'MODEL') {
    flushPendingMessage(state, timestamp);
    if (event.type === 'PLANNER_RESPONSE' && event.content) {
      state.events.push({ type: 'thought' as const, content: event.content, timestamp });
    }
    return;
  }
  if (event.type === 'message' && event.role === 'assistant') {
    if (event.delta) {
      state.pendingAssistantMessage += event.content || '';
      if (event.content) state.pendingAssistantTimestamp ??= timestamp;
    } else {
      flushPendingMessage(state, timestamp);
      if (event.content) {
        state.events.push({ type: 'thought' as const, content: event.content, timestamp });
      }
    }
    return;
  }
  if (event.type === 'tool_use') {
    processAntigravityToolUse(event, timestamp, state);
    return;
  }
  if (event.type === 'tool_result') {
    return;
  }
  if (event.type === 'result' && event.stats) {
    flushPendingMessage(state, timestamp);
    state.tokenUsage.input_tokens += event.stats.input_tokens ?? event.stats.inputTokens ?? 0;
    state.tokenUsage.output_tokens += event.stats.output_tokens ?? event.stats.outputTokens ?? 0;
  }
}

/**
 * Process OpenCode JSON stream events.
 */
function processOpenCodeEvent(
  event: OpenCodeRedisEvent,
  timestamp: string,
  state: ParseState
): boolean {
  if (!isOpenCodeEvent(event)) return false;
  const type = event.type?.toLowerCase();
  for (const { content: assistantText, internalReasoning } of extractOpenCodeAssistantSegments(event, extractOpenCodeAssistantText)) {
    if (type === 'delta' || event.part || event.parts?.length) {
      if (state.pendingAssistantInternalReasoning !== internalReasoning) flushPendingMessage(state, timestamp);
      state.pendingAssistantMessage += assistantText;
      state.pendingAssistantTimestamp ??= timestamp;
      state.pendingAssistantInternalReasoning = internalReasoning;
    } else {
      flushPendingMessage(state, timestamp);
      state.events.push({
        type: 'thought' as const,
        content: assistantText,
        ...(internalReasoning ? { internalReasoning: true } : {}),
        timestamp,
      });
    }
  }

  if (type === 'error' || event.error) {
    flushPendingMessage(state, timestamp);
    state.events.push({
      type: 'tool_result' as const,
      result: extractOpenCodeError(event.error),
      isError: true,
      timestamp
    });
  }
  const toolEvents = extractOpenCodeToolEvents(event, timestamp, state);
  if (toolEvents.some(toolEvent => toolEvent !== SKIPPED_TOOL_EVENT)) flushPendingMessage(state, timestamp);
  for (const toolEvent of toolEvents) {
    if (toolEvent === SKIPPED_TOOL_EVENT) state.skippedSlots.push(state.events.length);
    else state.events.push(toolEvent);
  }

  const eventUsage = buildOpenCodeRedisEventUsage(event);
  if (eventUsage) addOpenCodeRedisUsage(state, eventUsage);
  return true;
}

interface OpenCodeRedisPart {
  type?: string; text?: string; content?: unknown; delta?: string; callID?: string; tokens?: Record<string, unknown>;
  state?: { status?: string; input?: Record<string, unknown>; output?: string; error?: unknown; metadata?: { output?: string; exit?: number; metadata?: unknown } };
  tool?: string; tool_name?: string; name?: string;
  input?: Record<string, unknown>; parameters?: Record<string, unknown>; args?: Record<string, unknown>;
  output?: string; result?: string; status?: string; id?: string; tool_id?: string;
}

type OpenCodeRedisToolSource = OpenCodeRedisEvent & Pick<OpenCodeRedisPart, 'callID' | 'state'>;

function isOpenCodeEvent(event: OpenCodeRedisEvent): boolean {
  return isOpenCodeJsonlEvent(event) || hasOpenCodeToolShape(event);
}

function hasOpenCodeToolShape(event: OpenCodeRedisEvent): boolean {
  if (hasOpenCodeToolSourceShape(event)) return true;
  if (hasOpenCodeToolSourceShape(event.part)) return true;
  return (event.parts ?? []).some(hasOpenCodeToolSourceShape);
}

function hasOpenCodeToolSourceShape(source: (OpenCodeRedisEvent | OpenCodeRedisPart) | undefined): boolean {
  if (!source) return false;
  const type = source?.type?.toLowerCase();
  if (!type || (!isOpenCodeToolUseType(type) && !isOpenCodeToolResultType(type))) return false;
  const toolSource = source as OpenCodeRedisToolSource;
  return Boolean(
    toolSource.callID
    || toolSource.tool_id
    || toolSource.id
    || toolSource.tool
    || toolSource.tool_name
    || toolSource.name
    || toolSource.state
  );
}

function extractOpenCodeAssistantText(event: OpenCodeRedisEvent): string {
  if (event.message?.role && event.message.role !== 'assistant') return '';
  const topLevelParts: string[] = [];
  addOpenCodeTextPart(topLevelParts, event.part);
  for (const part of event.parts || []) addOpenCodeTextPart(topLevelParts, part);
  const messageParts: string[] = [];
  if (event.message?.role === 'assistant') {
    if (event.message.parts?.length) {
      for (const part of event.message.parts) addOpenCodeTextPart(messageParts, part);
    } else {
      addOpenCodeTextContainer(messageParts, event.message);
    }
  }
  if (!topLevelParts.length && !messageParts.length && event.type && ['text', 'assistant', 'message', 'delta', 'completion'].includes(event.type.toLowerCase())) {
    addOpenCodeTextContainer(topLevelParts, event as { text?: string; content?: unknown; delta?: string });
  }
  if (event.type && ['text', 'assistant', 'message', 'delta', 'completion'].includes(event.type.toLowerCase())) addOpenCodeTextContainer(topLevelParts, event.response);
  return joinOpenCodeTextGroups(topLevelParts, messageParts);
}

function addOpenCodeTextPart(parts: string[], part?: { type?: string; text?: string; content?: unknown; delta?: string }): void {
  if (!part) return;
  const partType = part.type?.toLowerCase();
  if (partType && !['text', 'assistant_text', 'message', 'completion', 'reasoning'].includes(partType)) return;
  addOpenCodeTextContainer(parts, part);
}

function addOpenCodeTextContainer(parts: string[], container?: { text?: string; content?: unknown; delta?: string }): void {
  if (!container) return;
  for (const value of [container.text, container.delta, container.content]) {
    if (typeof value === 'string' && value && !parts.includes(value)) {
      parts.push(value);
    }
  }
}

function extractOpenCodeError(error: OpenCodeRedisEvent['error']): string {
  if (typeof error === 'string') return error;
  return error?.data?.message || error?.message || error?.name || 'OpenCode execution failed';
}

function buildOpenCodeRedisEventUsage(event: OpenCodeRedisEvent): OpenCodeRedisEventUsage | null {
  const topLevelUsage = emptyRedisTokenUsage();
  const nestedUsage = emptyRedisTokenUsage();
  mergeOpenCodeRedisUsageByMax(topLevelUsage, event.usage);
  mergeOpenCodeRedisUsageByMax(topLevelUsage, event.stats);
  mergeOpenCodeRedisUsageByMax(topLevelUsage, event.tokens);
  mergeOpenCodeRedisUsageByMax(topLevelUsage, event.part?.tokens);
  mergeOpenCodeRedisUsageByMax(nestedUsage, event.message?.usage);
  mergeOpenCodeRedisUsageByMax(nestedUsage, event.response?.usage);
  return hasRedisTokenUsage(topLevelUsage) || hasRedisTokenUsage(nestedUsage)
    ? { topLevel: topLevelUsage, nested: nestedUsage, cumulative: event.type?.toLowerCase() === 'result' }
    : null;
}

function emptyRedisTokenUsage(): ParseState['tokenUsage'] {
  return { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 };
}

function mergeOpenCodeRedisUsageByMax(target: ParseState['tokenUsage'], usage?: Record<string, unknown>): void {
  const normalized = normalizeOpenCodeUsage(usage);
  if (!normalized) return;
  target.input_tokens = Math.max(target.input_tokens, normalized.input_tokens ?? 0);
  target.output_tokens = Math.max(target.output_tokens, normalized.output_tokens ?? 0);
  target.cache_creation_input_tokens = Math.max(target.cache_creation_input_tokens, normalized.cache_creation_input_tokens ?? 0);
  target.cache_read_input_tokens = Math.max(target.cache_read_input_tokens, normalized.cache_read_input_tokens ?? 0);
}

function addOpenCodeRedisUsage(state: ParseState, usage: OpenCodeRedisEventUsage): void {
  if (hasRedisTokenUsage(usage.nested)) addRedisTokenUsage(state.tokenUsage, usage.nested);
  if (hasRedisTokenUsage(usage.topLevel)) {
    const previousUsage = state.lastOpenCodeCumulativeTopLevelUsage;
    if (usage.cumulative || isCumulativeRedisUsageSnapshot(usage.topLevel, previousUsage)) {
      mergeRedisTokenUsageByMax(state.tokenUsage, usage.topLevel);
      state.lastOpenCodeCumulativeTopLevelUsage = usage.topLevel;
    } else {
      addRedisTokenUsage(state.tokenUsage, usage.topLevel);
    }
  }
}

function hasOpenCodeSessionId(event: OpenCodeRedisEvent): boolean {
  return Boolean(event.sessionID || event.sessionId || event.session_id);
}

interface OpenCodeRedisToolTracker {
  emittedToolUseIds: Set<string>;
  emittedToolResultIds: Set<string>;
}

/** Stands in for a tool event already emitted by an earlier (cumulative) record. */
const SKIPPED_TOOL_EVENT: ConversationEvent = Object.freeze({ type: 'tool_result' as const, timestamp: '' });

function extractOpenCodeToolEvents(event: OpenCodeRedisEvent, timestamp: string, state: ParseState): ConversationEvent[] {
  const events: ConversationEvent[] = [];
  const tracker: OpenCodeRedisToolTracker = {
    emittedToolUseIds: state.emittedOpenCodeToolUseIds,
    emittedToolResultIds: state.emittedOpenCodeToolResultIds
  };
  if (!event.part) appendOpenCodeToolEvent(events, event, timestamp, tracker);
  appendOpenCodeToolEvent(events, event.part, timestamp, tracker);
  for (const part of event.parts ?? []) appendOpenCodeToolEvent(events, part, timestamp, tracker);
  return events;
}

function appendOpenCodeToolEvent(events: ConversationEvent[], source: (OpenCodeRedisEvent | OpenCodeRedisPart) | undefined, timestamp: string, tracker: OpenCodeRedisToolTracker): void {
  if (!source?.type) return;
  const type = source.type.toLowerCase();
  const sourceWithState = source as OpenCodeRedisToolSource;
  if (isOpenCodeToolResultType(type)) {
    appendOpenCodeToolResultEvent(events, sourceWithState, timestamp, tracker.emittedToolResultIds);
    return;
  }
  if (!isOpenCodeToolUseType(type)) return;
  const toolId = getOpenCodeToolId(sourceWithState);
  if (toolId && tracker.emittedToolUseIds.has(toolId)) {
    events.push(SKIPPED_TOOL_EVENT);
    if (type === 'tool' && hasOpenCodeCompletedState(sourceWithState)) events.push(SKIPPED_TOOL_EVENT);
    return;
  }
  if (toolId) tracker.emittedToolUseIds.add(toolId);
  events.push(buildOpenCodeToolUseEvent(sourceWithState, timestamp));
  if (type === 'tool') appendOpenCodeCompletedToolResult(events, sourceWithState, timestamp, tracker.emittedToolResultIds);
}

function isOpenCodeToolUseType(type: string): boolean { return OPEN_CODE_TOOL_USE_TYPES.includes(type); }

function isOpenCodeToolResultType(type: string): boolean { return OPEN_CODE_TOOL_RESULT_TYPES.includes(type); }

function buildOpenCodeToolUseEvent(source: OpenCodeRedisToolSource, timestamp: string): ConversationEvent {
  // OpenCode 2 Code Mode: show an `execute` step under the MCP tools it called.
  const codeMode = openCodeCodeModeToolDisplay(source);
  if (codeMode) return { type: 'tool_use' as const, toolName: codeMode.toolName, input: codeMode.input, id: getOpenCodeToolId(source), timestamp };
  return { type: 'tool_use' as const, toolName: source.tool_name || source.tool || source.name, input: source.parameters || source.input || source.args || source.state?.input, id: getOpenCodeToolId(source), timestamp };
}

function hasOpenCodeCompletedState(source: OpenCodeRedisToolSource): boolean {
  return Boolean(source.state && ['completed', 'error'].includes(source.state.status ?? ''));
}

function appendOpenCodeCompletedToolResult(events: ConversationEvent[], source: OpenCodeRedisToolSource, timestamp: string, emittedToolResultIds: Set<string>): void {
  if (!hasOpenCodeCompletedState(source)) return;
  const toolId = getOpenCodeToolId(source);
  if (toolId && emittedToolResultIds.has(toolId)) {
    events.push(SKIPPED_TOOL_EVENT);
    return;
  }
  if (toolId) emittedToolResultIds.add(toolId);
  events.push({ type: 'tool_result' as const, toolUseId: getOpenCodeToolId(source), result: truncateContent(extractOpenCodeToolResult(source)), isError: isOpenCodeToolStateError(source), timestamp });
}

function appendOpenCodeToolResultEvent(events: ConversationEvent[], source: OpenCodeRedisToolSource, timestamp: string, emittedToolResultIds: Set<string>): void {
  const toolId = getOpenCodeToolId(source);
  if (toolId && emittedToolResultIds.has(toolId)) {
    events.push(SKIPPED_TOOL_EVENT);
    return;
  }
  if (toolId) emittedToolResultIds.add(toolId);
  events.push({ type: 'tool_result' as const, toolUseId: toolId, result: truncateContent(source.output || source.result), isError: source.status === 'error', timestamp });
}

function getOpenCodeToolId(source: OpenCodeRedisToolSource): string | undefined { return source.tool_id || source.callID || source.id; }

function extractOpenCodeToolResult(source: OpenCodeRedisToolSource): string {
  const state = source.state;
  if (!state) return source.output || source.result || '';
  if (typeof state.output === 'string') return state.output;
  if (typeof state.metadata?.output === 'string') return state.metadata.output;
  if (typeof state.error === 'string') return state.error;
  if (state.error && typeof state.error === 'object' && 'message' in state.error && typeof state.error.message === 'string') {
    return state.error.message;
  }
  return source.output || source.result || '';
}

function isOpenCodeToolStateError(source: OpenCodeRedisToolSource): boolean {
  if (source.state?.status === 'error' || source.status === 'error') return true;
  return typeof source.state?.metadata?.exit === 'number' && source.state.metadata.exit !== 0;
}

function joinOpenCodeTextGroups(first: string[], second: string[]): string {
  const firstText = first.join('');
  const secondText = second.join('');
  if (!firstText) return secondText;
  if (!secondText || firstText === secondText) return firstText;
  return `${firstText}${secondText}`;
}

function addRedisTokenUsage(target: ParseState['tokenUsage'], usage: ParseState['tokenUsage']): ParseState['tokenUsage'] {
  target.input_tokens += usage.input_tokens;
  target.output_tokens += usage.output_tokens;
  target.cache_creation_input_tokens += usage.cache_creation_input_tokens;
  target.cache_read_input_tokens += usage.cache_read_input_tokens;
  return target;
}

function mergeRedisTokenUsageByMax(target: ParseState['tokenUsage'], usage: ParseState['tokenUsage']): void {
  target.input_tokens = Math.max(target.input_tokens, usage.input_tokens);
  target.output_tokens = Math.max(target.output_tokens, usage.output_tokens);
  target.cache_creation_input_tokens = Math.max(target.cache_creation_input_tokens, usage.cache_creation_input_tokens);
  target.cache_read_input_tokens = Math.max(target.cache_read_input_tokens, usage.cache_read_input_tokens);
}

function isCumulativeRedisUsageSnapshot(current: ParseState['tokenUsage'], previous: ParseState['tokenUsage'] | null): boolean {
  if (!previous || !hasRedisTokenUsage(previous)) return false;
  const fields: Array<keyof ParseState['tokenUsage']> = ['input_tokens', 'output_tokens', 'cache_creation_input_tokens', 'cache_read_input_tokens'];
  let hasIncrease = false;
  for (const field of fields) {
    if (current[field] < previous[field]) return false;
    if (current[field] > previous[field]) hasIncrease = true;
  }
  return hasIncrease;
}

function hasRedisTokenUsage(usage: ParseState['tokenUsage']): boolean {
  return usage.input_tokens > 0
    || usage.output_tokens > 0
    || usage.cache_creation_input_tokens > 0
    || usage.cache_read_input_tokens > 0;
}

/**
 * Flush pending assistant message to events
 */
function pendingMessageEvent(state: ParseState, timestamp: string): ConversationEvent {
  return {
    type: 'thought' as const,
    content: state.pendingAssistantMessage,
    ...(state.pendingAssistantInternalReasoning ? { internalReasoning: true } : {}),
    timestamp: state.pendingAssistantTimestamp ?? timestamp,
  };
}

function flushPendingMessage(state: ParseState, timestamp: string): void {
  if (state.pendingAssistantMessage) {
    const event = pendingMessageEvent(state, timestamp);
    if (state.pendingAssistantKey) state.eventKeys.set(event, state.pendingAssistantKey);
    state.events.push(event);
    state.pendingAssistantKey = null;
    state.pendingAssistantMessage = '';
    state.pendingAssistantTimestamp = null;
    state.pendingAssistantInternalReasoning = false;
  }
}

function textFromValue(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) {
    const parts = value.map(textFromValue).filter((part): part is string => Boolean(part));
    return parts.length ? parts.join('\n') : undefined;
  }
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return textFromValue(record.text)
      || textFromValue(record.content)
      || textFromValue(record.message)
      || textFromValue(record.result)
      || textFromValue(record.output);
  }
  return undefined;
}

function getNextSyntheticTimestamp(state: ParseState): string {
  if (state.syntheticTimestampBaseMs === null) return new Date().toISOString();
  const timestamp = new Date(state.syntheticTimestampBaseMs + state.syntheticTimestampIndex * 1000).toISOString();
  state.syntheticTimestampIndex += 1;
  return timestamp;
}

function hasAntigravityModelMetadata(event: { model?: unknown }): boolean {
  return typeof event.model === 'string' && event.model.trim().length > 0;
}

function isAntigravityStreamEvent(
  event: {
    type?: string;
    model?: unknown;
    tool_name?: unknown;
    parameters?: unknown;
    tool_id?: unknown;
    output?: unknown;
    source?: unknown;
    content?: unknown;
  },
  state: ParseState
): boolean {
  if (typeof event.source === 'string' && ANTIGRAVITY_TRANSCRIPT_SOURCES.has(event.source) && typeof event.type === 'string') {
    return true;
  }
  if (event.type === 'init') {
    return hasAntigravityModelMetadata(event);
  }
  if (state.antigravityStreamActive) {
    return event.type === 'message'
      || event.type === 'tool_use'
      || event.type === 'tool_result'
      || event.type === 'result';
  }
  if ((event.type === 'message' || event.type === 'result') && hasAntigravityModelMetadata(event)) {
    return true;
  }
  if (event.type === 'tool_use') {
    return typeof event.tool_name === 'string'
      || event.parameters !== undefined
      || typeof event.tool_id === 'string';
  }
  if (event.type === 'tool_result') {
    return typeof event.tool_id === 'string' || event.output !== undefined;
  }
  return false;
}

function getEventTimestamp(
  event: { proprReceivedAt?: string; created_at?: string | number; timestamp?: string | number; emittedAtMs?: number },
  state: ParseState
): string {
  const timestamp = event.proprReceivedAt || event.created_at || event.timestamp || event.emittedAtMs;
  return typeof timestamp === 'number'
    ? normalizeOpenCodeTimestamp(timestamp)
    : timestamp || getNextSyntheticTimestamp(state);
}

function processGrokRecord(record: unknown, timestamp: string, state: ParseState): boolean {
  const event = grokStreamEvent(record);
  if (!event) return false;
  if (event.type === 'chunk') {
    if (state.pendingAssistantInternalReasoning !== event.thinking) flushPendingMessage(state, timestamp);
    state.pendingAssistantMessage += event.text;
    state.pendingAssistantTimestamp ??= timestamp;
    state.pendingAssistantInternalReasoning = event.thinking;
    return true;
  }
  flushPendingMessage(state, timestamp);
  if (event.type === 'tool_use') {
    state.events.push({ type: 'tool_use', id: event.id, toolName: event.name, input: event.input, timestamp });
  } else if (event.type === 'tool_result') {
    state.events.push({ type: 'tool_result', id: event.id, result: event.result, isError: event.failed, timestamp });
  } else if (event.usage) {
    Object.assign(state.tokenUsage, event.usage);
  }
  return true;
}

/**
 * Parse a single line of Redis output
 */
function parseLine(line: string, state: ParseState): void {
  try {
    const event = JSON.parse(line);
    const timestamp = getEventTimestamp(event, state);

    // agy 1.1.12+ stream-json envelopes (task runs and native goals).
    if (isAntigravityStreamEnvelope(event)) {
      processAntigravityStreamEnvelope(event, timestamp, state, flushTimestamp => flushPendingMessage(state, flushTimestamp));
      return;
    }

    // Vibe 3 entries key on type/turnId, not role; effects carry no role at all.
    if (processVibe3Entry(event, timestamp, state)) return;

    // Pi records key on `type` alone, and its assistant `message_end` would
    // otherwise pass for an OpenCode message.
    if (processGrokRecord(event, timestamp, state)) return;
    if (processPiRecord(event, timestamp, state)) return;

    if (processCodexAppServerEvent(event, timestamp, state)) return;

    // Session-qualified OpenCode events overlap with Antigravity's tool
    // envelopes, so preserve their stronger identity before generic routing.
    if (shouldProcessOpenCodeBeforeCodex(event) && processOpenCodeEvent(event, timestamp, state)) return;

    if (event.type === 'message' && event.role === 'assistant' && event.delta === true && !hasOpenCodeSessionId(event)) {
      state.antigravityStreamActive = true;
      processAntigravityEvent(event, timestamp, state);
      return;
    }

    if (isAntigravityStreamEvent(event, state)) {
      processAntigravityEvent(event, timestamp, state);
      state.antigravityStreamActive = true;
      return;
    }

    // Try OpenCode before Codex when session ID is present (their envelopes overlap)
    // Try Codex event processing
    if (!processCodexEvent(event, timestamp, state)) {
      // Try OpenCode
      if (processOpenCodeEvent(event, timestamp, state)) return;
      // Try Vibe transcript events
      if (processVibeRoleRecord(event, timestamp, state)) return;
      // Fall back to Antigravity stream event processing
      processAntigravityEvent(event, timestamp, state);
    }
  } catch {
    // Skip non-JSON lines
  }
}
function shouldProcessOpenCodeBeforeCodex(event: OpenCodeRedisEvent): boolean {
  return hasOpenCodeSessionId(event) && isOpenCodeEvent(event);
}

/**
 * Parse Redis output (Codex, Antigravity, OpenCode, Vibe, or Pi JSONL format)
 */
function createParseState(options: RedisOutputParseOptions): ParseState {
  const executionStartMs = options.executionStartTimestamp ? new Date(options.executionStartTimestamp).getTime() : NaN;
  return {
    events: [],
    todos: [],
    tokenUsage: emptyRedisTokenUsage(),
    codexTurnCompletedUsage: null,
    codexResultUsage: null,
    lastOpenCodeCumulativeTopLevelUsage: null,
    pendingAssistantMessage: '',
    pendingAssistantTimestamp: null,
    pendingAssistantInternalReasoning: false,
    antigravityStreamActive: false,
    antigravityStream: createAntigravityStreamProjectionState(),
    syntheticTimestampBaseMs: Number.isNaN(executionStartMs) ? null : executionStartMs,
    syntheticTimestampIndex: 0,
    seenEventFingerprints: new Set(),
    emittedAntigravityToolUseIds: new Set(),
    emittedOpenCodeToolUseIds: new Set(),
    emittedOpenCodeToolResultIds: new Set(),
    nativeGoal: null,
    pendingAssistantKey: null,
    eventKeys: new WeakMap(),
    skippedSlots: [],
    pi: createPiStreamState(),
  };
}

/**
 * One record's contribution to a live projection: the events it completed, each
 * with its source key. Events of the fed record also carry their slot within it,
 * which counts events skipped as already emitted by earlier records.
 */
export interface ProjectedLineEvents {
  events: Array<{ event: ConversationEvent; key: string; slot?: number }>;
}

/**
 * Record-by-record projection of provider output, for readers that only fetch
 * new output. Feeding every record and then calling result() gives exactly what
 * parseRedisOutput() returns for the same records.
 */
export interface RedisOutputProjection {
  seedOpenCodeTools(tools: { uses?: Record<string, boolean>; results?: Record<string, boolean> }): void;
  /**
   * Consumes one record; `key` identifies it (its absolute offset in the live log).
   * An `ordinal` (the record's position among the execution's JSON records, which
   * survives trimming) replaces the running count behind synthetic timestamps.
   */
  feed(line: string, key: string, ordinal?: number): ProjectedLineEvents;
  /** The buffered assistant message not yet completed by a later record, if any. */
  pendingEvent(): { event: ConversationEvent; key: string } | null;
  /** Everything but the events, without touching them. */
  metadata(): Omit<ParsedRedisOutput, 'events' | 'totalEventCount'>;
  /** Every event fed so far, plus the buffered one; only the buffered one unless the projection retains events. */
  result(): ParsedRedisOutput;
}

/**
 * `retainEvents: false` releases each event once feed() returns it, keeping only
 * parser state later records depend on (including a buffered message), so a
 * live reader's memory does not grow with the length of the run.
 */
export function createRedisOutputProjection(
  { retainEvents = true, ...options }: RedisOutputParseOptions & { retainEvents?: boolean } = {},
): RedisOutputProjection {
  const state = createParseState(options);
  const metadata = () => {
    const tokenUsage = { ...state.tokenUsage };
    const usage = state.codexTurnCompletedUsage ?? state.codexResultUsage;
    if (usage) addRedisTokenUsage(tokenUsage, usage);
    const inProgressTask = state.todos.find(t => t.status === 'in_progress');
    return {
      todos: state.todos,
      currentTask: inProgressTask ? inProgressTask.content : null,
      tokenUsage: hasRedisTokenUsage(tokenUsage) ? tokenUsage : null,
      nativeGoal: state.nativeGoal,
    };
  };
  return {
    seedOpenCodeTools(tools) {
      for (const id of Object.keys(tools.uses ?? {})) state.emittedOpenCodeToolUseIds.add(id);
      for (const id of Object.keys(tools.results ?? {})) state.emittedOpenCodeToolResultIds.add(id);
    },
    feed(line, key, ordinal) {
      const before = state.events.length;
      state.skippedSlots = [];
      if (ordinal !== undefined) state.syntheticTimestampIndex = ordinal;
      parseLine(line, state);
      if (state.pendingAssistantMessage && !state.pendingAssistantKey) state.pendingAssistantKey = key;
      let slot = 0;
      const events = state.events.slice(before).map((event, index) => {
        const eventKey = state.eventKeys.get(event) ?? key;
        if (eventKey !== key) return { event, key: eventKey };
        const skipped = state.skippedSlots.filter(at => at <= before + index).length;
        return { event, key, slot: slot++ + skipped };
      });
      if (!retainEvents) state.events.length = 0;
      return { events };
    },
    pendingEvent() {
      if (!state.pendingAssistantMessage) return null;
      return { event: pendingMessageEvent(state, new Date().toISOString()), key: state.pendingAssistantKey ?? 'pending' };
    },
    metadata,
    result() {
      const pending = state.pendingAssistantMessage ? [pendingMessageEvent(state, new Date().toISOString())] : [];
      const events = [...state.events, ...pending];
      return { events, ...metadata(), totalEventCount: events.length };
    },
  };
}

/** Whole-output Vibe transcripts cannot be projected record by record. */
export function parseVibeTranscript(output: string, options: RedisOutputParseOptions = {}): ParsedRedisOutput | null {
  const state = createParseState(options);
  if (!parseVibeTranscriptOutput(output, state)) return null;
  const hasTokens = state.tokenUsage.input_tokens > 0 || state.tokenUsage.output_tokens > 0;
  return {
    events: state.events,
    todos: state.todos,
    currentTask: null,
    tokenUsage: hasTokens ? state.tokenUsage : null,
    totalEventCount: state.events.length,
    nativeGoal: state.nativeGoal,
  };
}

export function parseRedisOutput(lines: string[], options: RedisOutputParseOptions = {}): ParsedRedisOutput {
  // Pi's `agent_end.messages` holds role-keyed messages a Vibe transcript scan would claim.
  const vibe = lines.some(isPiJsonLine) ? null : parseVibeTranscript(lines.join('\n'), options);
  if (vibe) return vibe;
  const projection = createRedisOutputProjection(options);
  lines.forEach((line, index) => projection.feed(line, String(index)));
  return projection.result();
}
