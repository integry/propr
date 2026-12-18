interface JsonLineMessage {
    type?: string;
    subtype?: string;
    event?: string;
    message?: { id?: string; model?: string };
    session_id?: string;
    conversation_id?: string;
    thread_id?: string;
    init?: { conversation_id?: string };
}

export interface SessionLineInspectionContext {
    messageTimestamps: Map<string, string>;
    state: { sessionIdDetected: boolean };
    onClaudeInit?: () => void;
    onSessionId?: (sessionId: string, conversationId?: string) => void | Promise<void>;
    /** Replaces the `session_id` field lookup for providers that report their session differently. */
    sessionIdFromLine?: (line: string) => string | undefined;
    invokeExecutionCallback: (callback: () => void | Promise<void>) => void;
}

function resolveSessionId(message: JsonLineMessage): string | undefined {
    if (message.session_id) return message.session_id;
    if (message.thread_id) return message.thread_id;
    if (message.event !== 'init') return undefined;
    return message.conversation_id || message.init?.conversation_id;
}

/** Annotate a provider record without replacing its original timestamp or changing its identity. */
export function stampOutputReceipt(line: string): string {
    const end = line.trimEnd().length - 1;
    if (!/^\s*\{\s*"type"\s*:/.test(line) || line[end] !== '}') return line;
    return line.slice(0, end) + `,"proprReceivedAt":"${new Date().toISOString()}"` + line.slice(end);
}

export function inspectSessionMessageLine(
    line: string,
    timestamp: string,
    context: SessionLineInspectionContext,
): void {
    if (!line.trim()) return;
    try {
        const message: JsonLineMessage = JSON.parse(line);
        if (message.type === 'system' && message.subtype === 'init' && typeof message.session_id === 'string' && message.session_id) context.onClaudeInit?.();
        if (message.type === 'assistant' || message.type === 'user') {
            const messageId = message.message?.id
                || `${message.type}-${JSON.stringify(message).substring(0, 100)}`;
            if (!context.messageTimestamps.has(messageId)) context.messageTimestamps.set(messageId, timestamp);
        }
        const detectedSessionId = context.sessionIdFromLine ? context.sessionIdFromLine(line) : resolveSessionId(message);
        if (!context.state.sessionIdDetected && context.onSessionId && detectedSessionId) {
            context.state.sessionIdDetected = true;
            const conversationId = message.conversation_id || message.init?.conversation_id;
            context.invokeExecutionCallback(() => context.onSessionId!(detectedSessionId, conversationId));
        }
    } catch { /* non-JSON provider output */ }
}
