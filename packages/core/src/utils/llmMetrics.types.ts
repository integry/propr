import type { SubscriptionUsageMetrics } from './github/formatSubscriptionUsage.js';
import type { AgentRunComputeUsage } from '../agents/runtime/computeUsage.js';

export interface Usage {
    input_tokens?: number;
    output_tokens?: number;
    cache_creation_input_tokens?: number;
    cache_read_input_tokens?: number;
}

export interface TokenUsage {
    input_tokens?: number;
    output_tokens?: number;
    cache_creation_input_tokens?: number;
    cache_read_input_tokens?: number;
    /**
     * Set when the cache counts above cover only some of the prompts: the known
     * cached subtotal is kept so pricing applies its discount, but it is not a
     * measurement of the whole prompt and must stay out of any hit rate.
     */
    cache_usage_incomplete?: boolean;
    /** Informational subset of output_tokens; never bill separately. */
    reasoning_output_tokens?: number;
}

export interface Message {
    usage?: Usage;
    content?: MessageContent[];
}

export interface MessageContent {
    type: string;
    name?: string;
    input?: unknown;
    id?: string;
}

export interface ConversationStep {
    message?: Message;
    timestamp?: string;
    type?: string;
    isError?: boolean;
    metadata?: Record<string, unknown>;
}

export interface FinalResult {
    num_turns?: number;
    cost_usd?: number;
    total_cost_usd?: number;
}

export interface ClaudeResult {
    /**
     * Identifies this one agent execution for metrics: `recordLLMMetrics` records
     * an execution id at most once, so a failure path that records the same
     * result again does not count it twice.
     */
    executionId?: string;
    model?: string;
    success?: boolean;
    executionTime?: number;
    sessionId?: string | null;
    conversationId?: string | null;
    finalResult?: FinalResult | null;
    conversationLog?: ConversationStep[];
    error?: string;
    tokenUsage?: TokenUsage;
    /** What the agent's sandbox consumed; stored on the execution row beside the token cost. */
    computeUsage?: AgentRunComputeUsage | null;
    /** Provider-reported cost in USD (Pi `totalFromProvider`, OpenCode); preferred over a catalog estimate, and 0 is a reported cost. */
    providerCostUsd?: number;
    usageMetrics?: SubscriptionUsageMetrics | null;
}

export interface IssueRef {
    number: number;
    repoOwner: string;
    repoName: string;
}

export type ExecutionType =
    | 'implementation'
    | 'plan-generation'
    | 'plan-refinement'
    | 'title-generation'
    | 'summarization'
    | 'summary-selection'
    | 'context-analysis'
    | 'repo-chat'
    | 'repo-improvements'
    | 'pr-review'
    | 'other';

export interface RecordMetricsOptions {
    jobType?: string;
    correlationId?: string;
    taskId?: string | null;
    executionType?: ExecutionType;
    /**
     * Effective reasoning level the agent ran with, after precedence resolution
     * (job override, per-model agent config, instance setting). Omit or null
     * when the agent does not take one or it is unknown; it is never guessed.
     */
    reasoningLevel?: string | null;
}

export interface ModelPricing {
    prompt: number;
    completion: number;
    cacheRead?: number;
    cacheCreation?: number;
}

export interface ExtractedMetrics {
    model: string;
    success: boolean;
    executionTimeMs: number;
    executionTimeSec: number;
    numTurns: number;
    sessionId: string;
    conversationId: string | null;
}

export interface AggregatedMetrics {
    model: string;
    success: boolean;
    costUsd: number;
    numTurns: number;
    executionTimeMs: number;
    dateKey: string;
}

export interface PersistMetrics {
    sessionId: string;
    conversationId: string | null;
    executionTimeMs: number;
    model: string;
    success: boolean;
    numTurns: number;
    costUsd: number;
    tokenUsage?: TokenUsage;
    /** Whether `tokenUsage`'s cache counts were reported by the agent for every prompt, as opposed to defaulted or partial. */
    cacheUsageReported?: boolean;
    correlationId?: string;
    executionType?: ExecutionType;
    /** Effective reasoning level of the execution; null when none or unknown. */
    reasoningLevel?: string | null;
}

export interface ConversationDetailParams {
    step: ConversationStep;
    index: number;
    executionId: string;
    conversationLog: ConversationStep[];
    totalTokens: number;
    costUsd: number;
}

export interface ConversationDetail {
    execution_id: string;
    sequence_number: number;
    event_timestamp: string;
    event_type: string;
    content: string | null;
    duration_ms: number | null;
    token_count_input: number | null;
    token_count_output: number | null;
    cost_usd: number | null;
    is_error: boolean;
    tool_name: string | null;
    tool_input: string | null;
    tool_use_id: string | null;
    metadata: string | null;
}

export interface LLMMetricsSummary {
    totalRequests: number;
    totalSuccessful: number;
    totalFailed: number;
    successRate: number;
    totalCostUsd: number;
    avgCostPerRequest: number;
    totalTurns: number;
    avgTurnsPerRequest: number;
    avgExecutionTimeSec: number;
}

export interface ModelMetrics {
    totalRequests: number;
    successful: number;
    failed: number;
    successRate: number;
    totalCostUsd: number;
    avgCostPerRequest: number;
    totalTurns: number;
    avgTurnsPerRequest: number;
    avgExecutionTimeSec: number;
}

export interface DailyMetric {
    date: string;
    successful: number;
    failed: number;
    total: number;
    costUsd: number;
}

export interface LLMMetricsSummaryResult {
    summary: LLMMetricsSummary;
    modelBreakdown: Record<string, ModelMetrics>;
    dailyMetrics: DailyMetric[];
    /** Agent runs stopped by the stall/degenerate-output watchdog, per rule. */
    watchdogTrips: Record<string, number>;
    lastUpdated: string;
}

export interface LLMMetricsData {
    correlationId?: string;
    timestamp: string;
    issueNumber: number;
    repository: string;
    jobType: string;
    model: string;
    success: boolean;
    executionTimeMs: number;
    executionTimeSec: number;
    numTurns: number;
    costUsd: number;
    sessionId: string;
    conversationId: string | null;
    error: string | null;
    failureReason: string | null;
}

export interface RedisConnectionOptions {
    host: string;
    port: number;
    maxRetriesPerRequest: null;
    enableReadyCheck: boolean;
}
