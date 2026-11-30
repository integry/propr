/**
 * Parser for `pi -p --mode json` output: a session header followed by
 * session events, one JSON object per LF-terminated line (see Pi's
 * docs/json.md). Produces the run outcome ProPR records and a Claude-shaped
 * conversation log for the persisted execution events.
 */
import type { TokenUsage } from '../../types.js';

type JsonRecord = Record<string, unknown>;

interface PiUsage {
    input?: number;
    output?: number;
    cacheRead?: number;
    cacheWrite?: number;
    reasoning?: number;
    cost?: { total?: number; totalFromProvider?: boolean };
}

interface PiContentBlock {
    type?: string;
    text?: string;
    thinking?: string;
    redacted?: boolean;
    id?: string;
    name?: string;
    arguments?: unknown;
}

interface PiMessage {
    role?: string;
    content?: string | PiContentBlock[];
    provider?: string;
    model?: string;
    responseModel?: string;
    responseId?: string;
    usage?: PiUsage;
    stopReason?: string;
    errorMessage?: string;
    toolCallId?: string;
    toolName?: string;
    isError?: boolean;
    timestamp?: number;
}

interface PiEvent {
    type?: string;
    id?: string;
    timestamp?: string;
    proprReceivedAt?: string;
    message?: PiMessage;
    aborted?: boolean;
    toolCallId?: string;
    toolName?: string;
    /** Set on the calls a `codemode` script makes, naming the script's call. */
    parentToolCallId?: string;
    args?: unknown;
    result?: { content?: PiContentBlock[] | string; isError?: boolean };
    isError?: boolean;
    success?: boolean;
    finalError?: string;
    errorMessage?: string;
    /** `turn_end` only: the toolResult messages of the turn, also reported by execution records and message_end. */
    toolResults?: unknown[];
    /** `agent_end` only: every message of the run, each also reported by its message_end. */
    messages?: unknown[];
    /** `message_update` only: one streaming step of the current assistant message. */
    assistantMessageEvent?: { type?: string; contentIndex?: number; content?: unknown };
}

export interface PiConversationContentItem {
    type: 'text' | 'thinking' | 'tool_use' | 'tool_result';
    text?: string;
    thinking?: string;
    id?: string;
    name?: string;
    input?: unknown;
    tool_use_id?: string;
    content?: string;
    is_error?: boolean;
}

export interface PiConversationLogEntry {
    type: 'assistant' | 'user';
    timestamp: string;
    /** Set on tool results, so the persisted event carries the failure. */
    isError?: boolean;
    message: {
        id?: string;
        role: 'assistant' | 'user';
        model?: string;
        content: PiConversationContentItem[];
        usage?: TokenUsage;
    };
}

export interface ParsedPiOutput {
    sessionId?: string;
    /** `provider/model` of the last assistant response. */
    providerModel?: string;
    /** Text of the last assistant message. */
    summary?: string;
    /** `stopReason` of the last assistant message. */
    stopReason?: string;
    /** `agent_settled.aborted`; undefined when Pi never settled. */
    aborted?: boolean;
    settled: boolean;
    error?: string;
    /** Summed over every assistant response: Pi reports usage per response. */
    tokenUsage?: TokenUsage;
    /** Provider-reported cost in USD; set only when every response carried one. */
    costUsd?: number;
    assistantMessages: number;
    conversationLog: PiConversationLogEntry[];
}

const FAILED_STOP_REASONS = new Set(['error', 'aborted']);
/** Pi names MCP tools `mcp__<server>__<tool>`. */
const PI_MCP_TOOL_PREFIX = 'mcp__';
const PI_MCP_SERVER_NAME = /^[A-Za-z0-9_]+$/;
const LINE_TERMINATOR = /[\n\r\u2028\u2029]/;

/**
 * The tool name shown in persisted events and the live view: an MCP tool reads
 * `<server>/<tool>`; built-in tools and `codemode` keep their own names.
 */
export function readablePiToolName(name: string | undefined): string | undefined {
    if (!name || !name.startsWith(PI_MCP_TOOL_PREFIX)) return name;
    // String scanning, not a backtracking regex: tool names come from the model.
    // The server is the shortest non-empty prefix before `__`, the tool the non-empty rest.
    const rest = name.slice(PI_MCP_TOOL_PREFIX.length);
    if (LINE_TERMINATOR.test(rest)) return name;
    const separator = rest.indexOf('__', 1);
    if (separator < 0 || separator + 2 >= rest.length) return name;
    const server = rest.slice(0, separator);
    return PI_MCP_SERVER_NAME.test(server) ? `${server}/${rest.slice(separator + 2)}` : name;
}

function isRecord(value: unknown): value is JsonRecord {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Splits on LF only: Unicode line separators inside JSON strings are not record boundaries. */
export function parsePiJsonLines(output: string): PiEvent[] {
    const events: PiEvent[] = [];
    for (const rawLine of output.split('\n')) {
        const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
        const trimmed = line.trim();
        if (!trimmed.startsWith('{')) continue;
        try {
            const value: unknown = JSON.parse(trimmed);
            if (isRecord(value)) events.push(value as PiEvent);
        } catch {
            // A partial or non-JSON line (diagnostics belong on stderr).
        }
    }
    return events;
}

function count(value: unknown): number {
    return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

function toTokenUsage(usage: PiUsage | undefined): TokenUsage | undefined {
    if (!usage) return undefined;
    const result: TokenUsage = {
        input_tokens: count(usage.input),
        output_tokens: count(usage.output),
        cache_read_input_tokens: count(usage.cacheRead),
        cache_creation_input_tokens: count(usage.cacheWrite),
    };
    if (count(usage.reasoning) > 0) result.reasoning_output_tokens = count(usage.reasoning);
    return result;
}

function blockText(content: PiMessage['content'] | PiContentBlock[] | undefined): string {
    if (typeof content === 'string') return content;
    if (!Array.isArray(content)) return '';
    return content
        .filter(block => isRecord(block) && block.type === 'text' && typeof block.text === 'string')
        .map(block => block.text as string)
        .join('');
}

function timestampOf(message: PiMessage | undefined, fallback: string): string {
    const ms = message?.timestamp;
    return typeof ms === 'number' && Number.isFinite(ms) ? new Date(ms).toISOString() : fallback;
}

/**
 * An assistant message's identity: the creation time each copy of it carries,
 * else its `responseId` (providers may reuse one across a run's messages).
 */
function assistantIdentity(message: PiMessage): string | undefined {
    const ms = message.timestamp;
    if (typeof ms === 'number' && Number.isFinite(ms)) return String(ms);
    return typeof message.responseId === 'string' && message.responseId ? `response:${message.responseId}` : undefined;
}

function toolUseItem(id: string | undefined, name: unknown, input: unknown): PiConversationContentItem {
    return { type: 'tool_use', id, name: readablePiToolName(typeof name === 'string' && name ? name : undefined), input: input ?? {} };
}

function assistantContent(content: PiMessage['content']): PiConversationContentItem[] {
    if (typeof content === 'string') return content ? [{ type: 'text', text: content }] : [];
    if (!Array.isArray(content)) return [];
    const items: PiConversationContentItem[] = [];
    for (const block of content) {
        if (!isRecord(block)) continue;
        if (block.type === 'text' && typeof block.text === 'string' && block.text) items.push({ type: 'text', text: block.text });
        else if (block.type === 'thinking' && typeof block.thinking === 'string' && block.thinking) items.push({ type: 'thinking', thinking: block.thinking });
        else if (block.type === 'toolCall') {
            items.push(toolUseItem(typeof block.id === 'string' ? block.id : undefined, block.name, block.arguments));
        }
    }
    return items;
}

function toolResultEntry(toolCallId: string, text: string, isError: boolean, timestamp: string): PiConversationLogEntry {
    return {
        type: 'user',
        timestamp,
        isError,
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolCallId, content: text, is_error: isError }] },
    };
}

function addUsage(total: TokenUsage, usage: TokenUsage): void {
    total.input_tokens = (total.input_tokens ?? 0) + (usage.input_tokens ?? 0);
    total.output_tokens = (total.output_tokens ?? 0) + (usage.output_tokens ?? 0);
    total.cache_read_input_tokens = (total.cache_read_input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0);
    total.cache_creation_input_tokens = (total.cache_creation_input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0);
    if (usage.reasoning_output_tokens) total.reasoning_output_tokens = (total.reasoning_output_tokens ?? 0) + usage.reasoning_output_tokens;
}

class PiOutputAccumulator {
    readonly result: ParsedPiOutput = { settled: false, assistantMessages: 0, conversationLog: [] };
    private readonly usage: TokenUsage = {};
    private cost = 0;
    private costComplete = true;
    private readonly toolResults = new Set<string>();
    /** Identities of the assistant messages already added, so a recovered copy is added only once. */
    private readonly assistantIds = new Set<string>();
    /** Calls already announced by a tool_use entry, from an assistant block or an execution record. */
    private readonly emittedCalls = new Set<string>();
    /** Name and arguments of each call, from the earliest execution record that carried them. */
    private readonly executedCalls = new Map<string, { name?: string; input?: unknown }>();
    /** Completed text/thinking blocks of the assistant message still streaming, by `contentIndex`. */
    private readonly streamedBlocks = new Map<number, PiConversationContentItem>();
    private streamedTimestamp?: string;
    private lastTimestamp = new Date(0).toISOString();
    private receivedAt?: string;
    private retryError?: string;

    add(event: PiEvent): void {
        this.receivedAt = event.proprReceivedAt;
        if (this.receivedAt) this.lastTimestamp = this.receivedAt;
        switch (event.type) {
            case 'session':
                this.addSession(event);
                return;
            case 'message_start':
                this.startMessage(event.message);
                return;
            case 'message_update':
                if (isRecord(event.assistantMessageEvent)) this.addStreamedBlock(event.assistantMessageEvent);
                return;
            case 'message_end':
                if (isRecord(event.message)) this.addMessage(event.message);
                return;
            case 'tool_execution_start':
            case 'tool_execution_update':
            case 'tool_execution_end':
                if (typeof event.toolCallId === 'string') this.addToolExecution(event, event.toolCallId);
                return;
            case 'turn_end':
                // The turn's assistant message first, so its tool calls are announced with their arguments.
                this.recoverAssistant(event.message);
                this.addTurnToolResults(event.toolResults);
                return;
            case 'agent_end':
                if (Array.isArray(event.messages)) this.recoverAssistant(event.messages.findLast(message => isRecord(message) && message.role === 'assistant'));
                return;
            case 'agent_settled':
                this.result.settled = true;
                this.result.aborted = event.aborted === true;
                return;
            case 'auto_retry_end':
                this.retryError = event.success === false ? (event.finalError || 'Pi retries were exhausted') : undefined;
                return;
            default:
        }
    }

    private addSession(event: PiEvent): void {
        if (!this.result.sessionId && typeof event.id === 'string') this.result.sessionId = event.id;
        if (!this.receivedAt && typeof event.timestamp === 'string') this.lastTimestamp = event.timestamp;
    }

    private startMessage(message: PiMessage | undefined): void {
        if (!isRecord(message) || message.role !== 'assistant') return;
        // A message that never ended keeps the blocks it completed.
        this.flushStreamedBlocks();
        this.streamedTimestamp = this.receivedAt ?? timestampOf(message, this.lastTimestamp);
    }

    private addMessage(message: PiMessage): void {
        const timestamp = this.receivedAt ?? timestampOf(message, this.lastTimestamp);
        this.lastTimestamp = timestamp;
        if (message.role === 'user') {
            const text = blockText(message.content);
            this.result.conversationLog.push({ type: 'user', timestamp, message: { role: 'user', content: text ? [{ type: 'text', text }] : [] } });
        } else if (message.role === 'toolResult' && typeof message.toolCallId === 'string') {
            this.rememberCall(message.toolCallId, message.toolName, undefined);
            this.addToolResult(message.toolCallId, blockText(message.content), message.isError === true, timestamp);
        } else if (message.role === 'assistant') {
            this.addAssistant(message, timestamp);
        }
    }

    /**
     * A retained stream may start after an assistant message's message_end,
     * at the turn_end or agent_end that also carries it. The copy is added only
     * when its message_end was not, which a message without an identity cannot show.
     */
    private recoverAssistant(message: unknown): void {
        if (!isRecord(message) || message.role !== 'assistant') return;
        const id = assistantIdentity(message as PiMessage);
        if (!id || this.assistantIds.has(id)) return;
        this.addMessage(message as PiMessage);
    }

    private addAssistant(message: PiMessage, timestamp: string): void {
        const id = assistantIdentity(message);
        if (id) this.assistantIds.add(id);
        // message_end carries the message's authoritative content.
        this.streamedBlocks.clear();
        this.result.assistantMessages += 1;
        const usage = toTokenUsage(message.usage);
        if (usage) addUsage(this.usage, usage);
        const cost = message.usage?.cost;
        if (cost?.totalFromProvider === true && typeof cost.total === 'number' && Number.isFinite(cost.total)) this.cost += cost.total;
        else this.costComplete = false;
        const model = message.provider && message.model ? `${message.provider}/${message.model}` : message.model;
        if (model) this.result.providerModel = model;
        this.result.stopReason = message.stopReason;
        this.result.summary = blockText(message.content).trim() || undefined;
        if (FAILED_STOP_REASONS.has(message.stopReason ?? '')) {
            this.result.error = message.errorMessage || `Pi stopped with reason "${message.stopReason}"`;
        } else {
            this.result.error = undefined;
        }
        this.result.conversationLog.push({
            type: 'assistant',
            timestamp,
            message: {
                ...(message.responseId && { id: message.responseId }),
                role: 'assistant',
                ...(model && { model }),
                content: this.announceCalls(assistantContent(message.content)),
                ...(usage && { usage }),
            },
        });
    }

    /** Drops the assistant toolCall blocks an execution record already announced; marks the rest announced. */
    private announceCalls(items: PiConversationContentItem[]): PiConversationContentItem[] {
        return items.filter(item => {
            if (item.type !== 'tool_use' || !item.id) return true;
            if (this.emittedCalls.has(item.id)) return false;
            this.emittedCalls.add(item.id);
            return true;
        });
    }

    private rememberCall(id: string, name: unknown, input: unknown): void {
        const known = this.executedCalls.get(id) ?? {};
        this.executedCalls.set(id, {
            name: known.name ?? (typeof name === 'string' && name ? name : undefined),
            input: known.input ?? (isRecord(input) ? input : undefined),
        });
    }

    /**
     * Execution records name every call. A call missing from the assistant
     * messages (one a `codemode` script made, or one whose assistant message the
     * output lacks) is announced from them: at its start, else before its result.
     */
    private addToolExecution(event: PiEvent, id: string): void {
        this.rememberCall(id, event.toolName, event.args);
        if (event.type === 'tool_execution_start') {
            this.announceExecutedCall(id);
        } else if (event.type === 'tool_execution_end') {
            const isError = event.isError === true || event.result?.isError === true;
            this.addToolResult(id, blockText(event.result?.content), isError, this.lastTimestamp);
        }
    }

    /**
     * A retained stream may start at a turn_end whose earlier execution and
     * message copies were trimmed; its toolResults still carry each call's
     * result. They pass the same one-entry-per-call deduplication.
     */
    private addTurnToolResults(results: unknown[] | undefined): void {
        if (!Array.isArray(results)) return;
        for (const result of results) {
            if (!isRecord(result) || typeof result.toolCallId !== 'string') continue;
            const message = result as PiMessage;
            this.rememberCall(result.toolCallId, message.toolName, undefined);
            this.addToolResult(result.toolCallId, blockText(message.content), message.isError === true, this.receivedAt ?? timestampOf(message, this.lastTimestamp));
        }
    }

    private announceExecutedCall(id: string): void {
        if (this.emittedCalls.has(id)) return;
        this.emittedCalls.add(id);
        const call = this.executedCalls.get(id);
        this.result.conversationLog.push({
            type: 'assistant',
            timestamp: this.lastTimestamp,
            message: { role: 'assistant', content: [toolUseItem(id, call?.name, call?.input)] },
        });
    }

    /** `text_end`/`thinking_end` complete a block before its message ends; message_end supersedes them. */
    private addStreamedBlock(update: NonNullable<PiEvent['assistantMessageEvent']>): void {
        const index = update.contentIndex;
        if (typeof index !== 'number' || typeof update.content !== 'string' || !update.content) return;
        if (update.type === 'text_end') this.streamedBlocks.set(index, { type: 'text', text: update.content });
        else if (update.type === 'thinking_end') this.streamedBlocks.set(index, { type: 'thinking', thinking: update.content });
    }

    private flushStreamedBlocks(): void {
        if (!this.streamedBlocks.size) return;
        const content = [...this.streamedBlocks.entries()].sort(([a], [b]) => a - b).map(([, block]) => block);
        this.streamedBlocks.clear();
        this.result.conversationLog.push({ type: 'assistant', timestamp: this.streamedTimestamp ?? this.lastTimestamp, message: { role: 'assistant', content } });
    }

    /** Pi reports a call's result as a tool_execution_end and as a toolResult message; one entry per call. */
    private addToolResult(toolCallId: string, text: string, isError: boolean, timestamp: string): void {
        if (this.toolResults.has(toolCallId)) return;
        this.toolResults.add(toolCallId);
        this.announceExecutedCall(toolCallId);
        this.result.conversationLog.push(toolResultEntry(toolCallId, text, isError, timestamp));
    }

    finish(): ParsedPiOutput {
        this.flushStreamedBlocks();
        if (this.result.assistantMessages > 0) {
            this.result.tokenUsage = this.usage;
            if (this.costComplete) this.result.costUsd = this.cost;
        }
        if (!this.result.error && this.retryError) this.result.error = this.retryError;
        if (!this.result.error && this.result.aborted) this.result.error = 'Pi run was aborted';
        return this.result;
    }
}

export function parsePiOutput(output: string): ParsedPiOutput {
    const accumulator = new PiOutputAccumulator();
    for (const event of parsePiJsonLines(output)) accumulator.add(event);
    return accumulator.finish();
}

export function parsePiConversationLog(output: string): PiConversationLogEntry[] {
    return parsePiOutput(output).conversationLog;
}

/**
 * A Pi run succeeded when the process exited 0, Pi settled without aborting,
 * the last assistant response did not stop on an error or abort, and no terminal
 * error (such as exhausted provider retries) was recorded after it.
 */
export function isSuccessfulPiResult(exitCode: number | null | undefined, parsed: ParsedPiOutput): boolean {
    return exitCode === 0
        && parsed.settled
        && parsed.aborted === false
        && parsed.assistantMessages > 0
        && !FAILED_STOP_REASONS.has(parsed.stopReason ?? '')
        && !parsed.error;
}

export function buildPiFailureMessage(result: { exitCode?: number | null; stderr?: string; timedOut?: boolean }, parsed: ParsedPiOutput): string {
    if (result.timedOut) return 'Pi execution timed out';
    if (parsed.error) return parsed.error;
    if (!parsed.settled) {
        const stderr = result.stderr?.trim();
        return stderr ? `Pi exited before settling: ${stderr.slice(-2000)}` : `Pi exited with code ${result.exitCode ?? 'unknown'} before settling`;
    }
    if (parsed.assistantMessages === 0) return 'Pi produced no assistant response';
    return `Pi exited with code ${result.exitCode ?? 'unknown'}`;
}
