import type { TokenUsage } from '../../types.js';

export function grokArgs(model: string): string[] {
    const cliModel = model.slice(model.lastIndexOf(':') + 1);
    return ['grok', '--output-format', 'streaming-json', '--permission-mode', 'bypassPermissions', '-m', cliModel, '-p'];
}

function object(value: unknown): value is Record<string, unknown> {
    return !!value && typeof value === 'object' && !Array.isArray(value);
}

function grokUsage(value: unknown): TokenUsage | undefined {
    if (!object(value)) return undefined;
    const usage: TokenUsage = {};
    for (const field of ['input_tokens', 'output_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens'] as const) {
        const n = value[field];
        if (typeof n === 'number' && Number.isSafeInteger(n) && n >= 0) usage[field] = n;
    }
    return usage;
}

/** Recognize native Grok envelopes by their payload as well as their type. */
export function grokStreamEvent(value: unknown) {
    if (!object(value)) return undefined;
    switch (value.type) {
        case 'text':
        case 'thought':
            if (typeof value.data === 'string') return { type: 'chunk' as const, text: value.data, thinking: value.type === 'thought' };
            break;
        case 'tool_call':
            if (typeof value.toolCallId === 'string' && typeof value.toolName === 'string')
                return { type: 'tool_use' as const, id: value.toolCallId, name: value.toolName, input: object(value.rawInput) ? value.rawInput : {} };
            break;
        case 'tool_call_update':
            if (typeof value.toolCallId === 'string' && (value.status === 'completed' || value.status === 'failed'))
                return { type: 'tool_result' as const, id: value.toolCallId, result: value.rawOutput ?? value.content, failed: value.status === 'failed' };
            break;
        case 'end':
            if (typeof value.stopReason === 'string') return {
                type: 'end' as const, reason: value.stopReason, usage: grokUsage(value.usage),
                cost: typeof value.total_cost_usd === 'number' && Number.isFinite(value.total_cost_usd) && value.total_cost_usd >= 0 ? value.total_cost_usd : undefined,
                sessionId: typeof value.sessionId === 'string' ? value.sessionId : undefined,
            };
            break;
    }
    return undefined;
}

function grokRecordError(record: Record<string, unknown>, event: ReturnType<typeof grokStreamEvent>, previousError: string | undefined) {
    if (record.type === 'error') return String(record.message || 'Grok reported an error');
    if (record.type === 'text' && !event) return previousError ?? 'Malformed Grok text chunk';
    return previousError;
}

export function parseGrokOutput(output: string) {
    const chunks: string[] = [];
    let ended = false;
    let sessionId: string | undefined;
    let providerCostUsd: number | undefined;
    let tokenUsage: TokenUsage | undefined;
    let error: string | undefined;
    for (const line of output.split('\n')) {
        if (!line.trim()) continue;
        try {
            const record: unknown = JSON.parse(line);
            if (!object(record) || typeof record.type !== 'string' || ended) {
                error ??= 'Unexpected Grok streaming record';
                continue;
            }
            const event = grokStreamEvent(record);
            error = grokRecordError(record, event, error);
            if (event?.type === 'chunk' && !event.thinking) chunks.push(event.text);
            if (event?.type === 'end') {
                ended = true;
                sessionId = event.sessionId;
                tokenUsage = event.usage;
                providerCostUsd = event.cost;
                if (event.reason !== 'end_turn') error ??= `Grok stopped before completing the turn (${event.reason})`;
            }
        } catch {
            error ??= 'Malformed Grok streaming output';
        }
    }
    return { summary: chunks.join(''), tokenUsage, providerCostUsd, sessionId, error: error ?? (ended ? undefined : 'Incomplete Grok streaming output') };
}
