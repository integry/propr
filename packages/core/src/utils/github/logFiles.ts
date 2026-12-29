import { Redis } from 'ioredis';
import fs from 'fs';
import path from 'path';
import logger from '../logger.js';
import { getModelPricing } from '../../services/pricingService.js';
import { getOpenRouterId, getModelName } from '../../config/modelAliases.js';
import { getDetailedUsageStats, calculateCostWithCachePricing } from '../tokenCalculation.js';
import type { DetailedUsageStats, ClaudeResult as TokenCalcClaudeResult } from '../tokenCalculation.js';
import { formatSubscriptionUsage } from './formatSubscriptionUsage.js';
import type { SubscriptionUsageMetrics } from './formatSubscriptionUsage.js';
import { describeAgentTermination, resolveAgentTerminationReason } from '../../agents/termination.js';
import { committedFilesList, githubTaskNavigation, withGithubTaskBadge, isUnfinishedRun, rewriteWorkspaceLinks, unfinishedRunWarning } from '@propr/shared';
import { sanitizeAgentReport } from '../../agents/agentReportSanitizer.js';
import { redactVisualPreviewPaths } from '../../services/visualPreviewPaths.js';
import { redactSecrets } from '../secretRedaction.js';
import type { RepositoryValidationResult } from '../../workflow/repositoryValidationResult.js';
import { buildReviewDigest, type ReviewConfig, type ReviewDigest, type ReviewDigestChange } from '../../workflow/reviewDigest.js';
import { renderReviewDigest } from '../../workflow/reviewDigestMarkdown.js';
import type { AcceptanceCriterion } from '@propr/shared';

export { redactSecrets };

/** The launcher mounts logs/ at the same path in the worker and API. */
export function getExecutionLogDirectory(): string {
    return path.resolve('logs', 'executions');
}

interface IssueRef {
    number: number;
    repoOwner: string;
    repoName: string;
}

interface CompletionCommentOptions {
    publishedAs?: 'pull_request' | 'issue_comment';
    /** The task page; linked in place of log locations, which are internal to the worker. */
    taskUrl?: string;
    /** The run's diff; with changes, the parts include a review digest. */
    review?: {
        changes: readonly ReviewDigestChange[];
        config?: ReviewConfig;
        acceptanceCriteria?: readonly AcceptanceCriterion[];
        acceptanceCriteriaIncomplete?: boolean;
    };
    /** The run committed nothing; the report must not refer to committed work. */
    noCodeChanges?: boolean;
    headSha?: string;
    workspacePath?: string;
}

interface ConversationMessage {
    type?: string;
    message?: {
        content?: Array<{ text?: string }>;
    };
}

interface FinalResult {
    cost_usd?: number;
    num_turns?: number;
    subtype?: string;
}

interface ClaudeResult {
    /** Container-observed workflow validation report, independent of agent prose. */
    repositoryValidation?: string;
    /** Auto-applied Extension Library items the agent runtime could not apply. */
    extensionNotice?: string;
    repositoryValidationResult?: RepositoryValidationResult;
    success?: boolean;
    sessionId?: string | null;
    conversationId?: string | null;
    model?: string | null;
    executionTime?: number;
    conversationLog?: ConversationMessage[];
    rawOutput?: string;
    finalResult?: FinalResult;
    summary?: string;
    error?: string;
    terminationReason?: 'timeout' | 'max_turns' | 'cost_cap' | 'stalled' | 'degenerate_output' | 'runtime_crash';
    modifiedFiles?: string[];
    /** Set when the summary-selection call judged the agent's last message to say work was still in progress. */
    unfinishedReason?: string;
    tokenUsage?: { input_tokens?: number; output_tokens?: number; cache_creation_input_tokens?: number; cache_read_input_tokens?: number };
    usageMetrics?: SubscriptionUsageMetrics | null;
}

interface LogFiles {
    conversation?: string;
    output?: string;
}

/**
 * Recursively walk a JSON-serializable value and redact any secrets found in
 * string leaves.  Preserves JSON serialization semantics: objects with a
 * `toJSON(key)` method (e.g. `Date`, `URL`) are invoked with the same key
 * argument that `JSON.stringify` would supply, then the result is redacted
 * recursively.
 *
 * @param obj  - The value to redact.
 * @param key  - The property name under which `obj` appears in its parent
 *               (empty string `""` for the root), mirroring the `key` argument
 *               that `JSON.stringify` passes to `toJSON`.
 */
export function redactSerializableValue(obj: unknown, key: string = '', seen?: WeakSet<object>): unknown {
    if (typeof obj === 'string') {
        return redactSecrets(obj);
    }
    if (Array.isArray(obj)) {
        const guard = seen ?? new WeakSet();
        if (guard.has(obj)) return '[Circular]';
        guard.add(obj);
        return obj.map((item, index) => redactSerializableValue(item, String(index), guard));
    }
    if (obj !== null && typeof obj === 'object') {
        const guard = seen ?? new WeakSet();
        if (guard.has(obj)) return '[Circular]';
        guard.add(obj);
        // Honour toJSON(key) so Date, URL, etc. serialize the same as JSON.stringify
        if (typeof (obj as Record<string, unknown>).toJSON === 'function') {
            return redactSerializableValue(
                (obj as { toJSON(key: string): unknown }).toJSON(key),
                key,
                guard
            );
        }
        return Object.fromEntries(Object.entries(obj).map(([k, value]) => [
            redactVisualPreviewPaths(k),
            redactSerializableValue(value, k, guard)
        ]));
    }
    return obj;
}

async function calculateExecutionCost(
    claudeResult: ClaudeResult,
    detailedStats: DetailedUsageStats
): Promise<number> {
    const baseCost = claudeResult?.finalResult?.cost_usd || 0;
    if (baseCost > 0 || detailedStats.totalTokens === 0 || !claudeResult?.model) {
        return baseCost;
    }

    try {
        const openRouterId = getOpenRouterId(claudeResult.model);
        const pricing = await getModelPricing(openRouterId);
        if (pricing) {
            return calculateCostWithCachePricing(claudeResult.model, detailedStats, pricing);
        }
    } catch {
        // Fall back to base cost if pricing lookup fails
    }
    return baseCost;
}

export async function createLogFiles(claudeResultInput: unknown, issueRef: IssueRef): Promise<LogFiles> {
    const claudeResult = claudeResultInput as ClaudeResult;
    const logDir = getExecutionLogDirectory();
    await fs.promises.mkdir(logDir, { recursive: true });

    const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
    const filePrefix = `issue-${issueRef.number}-${timestamp}`;

    const files: LogFiles = {};

    if (claudeResult?.conversationLog && claudeResult.conversationLog.length > 0) {
        const conversationPath = path.join(logDir, `${filePrefix}-conversation.json`);
        const conversationData = {
            sessionId: claudeResult.sessionId,
            conversationId: claudeResult.conversationId,
            model: claudeResult.model,
            timestamp: new Date().toISOString(),
            issueNumber: issueRef.number,
            repository: `${issueRef.repoOwner}/${issueRef.repoName}`,
            messages: redactSerializableValue(claudeResult.conversationLog)
        };
        await fs.promises.writeFile(conversationPath, JSON.stringify(conversationData, null, 2));
        files.conversation = conversationPath;
        logger.info({ conversationPath, messageCount: claudeResult.conversationLog.length }, 'Created conversation log file');
    }

    if (claudeResult?.rawOutput) {
        const outputPath = path.join(logDir, `${filePrefix}-output.txt`);
        await fs.promises.writeFile(outputPath, redactSecrets(claudeResult.rawOutput));
        files.output = outputPath;
        logger.info({ outputPath, size: claudeResult.rawOutput.length }, 'Created raw output log file');
    }

    if (Object.keys(files).length > 0 && (claudeResult.sessionId || claudeResult.conversationId)) {
        try {
            const redis = new Redis({
                host: process.env.REDIS_HOST || 'redis',
                port: parseInt(process.env.REDIS_PORT || '6379', 10)
            });

            const logData = {
                files: files,
                issueNumber: issueRef.number,
                repository: `${issueRef.repoOwner}/${issueRef.repoName}`,
                timestamp: timestamp,
                sessionId: claudeResult.sessionId,
                conversationId: claudeResult.conversationId
            };

            if (claudeResult.sessionId) {
                const sessionKey = `execution:logs:session:${claudeResult.sessionId}`;
                await redis.set(sessionKey, JSON.stringify(logData), 'EX', 86400 * 30);
            }

            if (claudeResult.conversationId) {
                const conversationKey = `execution:logs:conversation:${claudeResult.conversationId}`;
                await redis.set(conversationKey, JSON.stringify(logData), 'EX', 86400 * 30);
            }

            const issueKey = `execution:logs:issue:${issueRef.repoOwner}:${issueRef.repoName}:${issueRef.number}:${timestamp}`;
            await redis.set(issueKey, JSON.stringify(logData), 'EX', 86400 * 30);

            logger.info({
                issueNumber: issueRef.number,
                sessionId: claudeResult.sessionId,
                conversationId: claudeResult.conversationId,
                logFiles: Object.keys(files)
            }, 'Stored log file paths in Redis');

            await redis.quit();
        } catch (redisError) {
            const err = redisError as Error;
            logger.warn({
                issueNumber: issueRef.number,
                error: err.message
            }, 'Failed to store log file paths in Redis');
        }
    }

    return files;
}

function buildStatusText(claudeResult: ClaudeResult): { header: string; status: string } {
    const terminationReason = resolveAgentTerminationReason({
        success: claudeResult.success,
        terminationReason: claudeResult.terminationReason,
        subtype: claudeResult.finalResult?.subtype,
        error: claudeResult.error
    });
    if (!claudeResult.success && terminationReason) {
        return { header: 'Incomplete', status: 'Partial work published for review' };
    }
    if (claudeResult.success && isUnfinishedRun(claudeResult)) {
        return { header: 'Ended Unconfirmed', status: 'Ended before the agent confirmed completion' };
    }
    const isSuccess = claudeResult?.success || false;
    return {
        header: isSuccess ? 'Completed' : 'Failed',
        status: isSuccess ? 'Success' : 'Failed'
    };
}

function formatDuration(ms: number): string {
    const seconds = Math.floor(ms / 1000);
    const m = Math.floor(seconds / 60);
    const s = seconds % 60;
    if (m === 0) return `${s}s`;
    return `${m}m ${s}s`;
}

function formatTokens(count: number): string {
    if (count >= 1000000) {
        return parseFloat((count / 1000000).toFixed(2)) + 'M';
    }
    if (count >= 1000) {
        return parseFloat((count / 1000).toFixed(2)) + 'K';
    }
    return count.toString();
}

function buildOptionalDetails(claudeResult: ClaudeResult): string[] {
    const lines: string[] = [];
    if (claudeResult?.conversationId) {
        lines.push(`- Conversation ID: \`${claudeResult.conversationId}\``);
    }
    // Placeholders such as `<synthetic>` name no model a reader could act on.
    if (claudeResult?.model && !/^<[^>]*>$/.test(claudeResult.model.trim())) {
        const modelDisplayName = getModelName(claudeResult.model);
        lines.push(`- LLM Model: ${modelDisplayName}`);
    }
    return lines;
}

export interface CompletionRunStats {
    executionTime: string;
    totalTokens: number;
    cost: number;
}

async function buildExecutionDetails(claudeResult: ClaudeResult, issueRef: IssueRef, timestamp: string): Promise<{ text: string; stats: CompletionRunStats }> {
    const executionTimeStr = formatDuration(claudeResult?.executionTime || 0);
    const detailedStats = getDetailedUsageStats(claudeResult as unknown as TokenCalcClaudeResult);
    const { totalInputWithCache: inputTokens, outputTokens, totalTokens } = detailedStats;
    const cost = await calculateExecutionCost(claudeResult, detailedStats);
    const { header, status } = buildStatusText(claudeResult);

    const date = new Date(timestamp);
    const formattedTimestamp = date.toLocaleString('en-US', {
        year: 'numeric',
        month: 'short',
        day: 'numeric',
        hour: 'numeric',
        minute: 'numeric',
        timeZoneName: 'short'
    });

    const subscriptionLine = formatSubscriptionUsage(claudeResult?.usageMetrics);

    const lines = [
        `**AI Processing ${header}**\n`,
        `**Execution Details:**`,
        `- Issue: #${issueRef.number}`,
        `- Repository: ${issueRef.repoOwner}/${issueRef.repoName}`,
        `- Status: ${status}`,
        `- Execution Time: ${executionTimeStr}`,
        // A run that never called a model has no usage to report.
        ...(totalTokens > 0 || cost > 0 ? [
            `- Tokens used: ${formatTokens(totalTokens)} tokens [${formatTokens(inputTokens)} input + ${formatTokens(outputTokens)} output]`,
            `- API cost: $${cost.toFixed(2)}`,
        ] : []),
        `- Timestamp: ${formattedTimestamp}`,
        ...buildOptionalDetails(claudeResult)
    ];

    if (subscriptionLine) lines.push(`- Subscription usage: ${subscriptionLine}`);

    return { text: lines.join('\n') + '\n\n', stats: { executionTime: executionTimeStr, totalTokens, cost } };
}

function buildSummarySection(claudeResult: ClaudeResult, noCodeChanges = false): string {
    const terminationReason = resolveAgentTerminationReason({
        success: claudeResult.success,
        terminationReason: claudeResult.terminationReason,
        subtype: claudeResult.finalResult?.subtype,
        error: claudeResult.error
    });
    if (terminationReason) {
        const changedFiles = claudeResult.modifiedFiles || [];
        let section = `> [!WARNING]\n> **This implementation may be incomplete.** ${describeAgentTermination(terminationReason)} Partial changes were preserved instead of discarded.\n\n`;
        section += '**Work completed before interruption:**\n';
        const publishableSummary = sanitizeAgentReport(claudeResult.summary);
        if (publishableSummary) {
            section += `${redactSecrets(publishableSummary).slice(0, 6000)}\n\n`;
        } else if (changedFiles.length > 0) {
            section += `Changes were committed in ${changedFiles.length} file${changedFiles.length === 1 ? '' : 's'}:\n`;
            section += changedFiles.slice(0, 20).map(file => `- \`${file}\``).join('\n');
            if (changedFiles.length > 20) section += `\n- …and ${changedFiles.length - 20} more`;
            section += '\n\n';
        } else {
            section += 'See the committed diff for the changes completed before execution stopped.\n\n';
        }
        section += '**Remaining work:**\n';
        section += 'The agent stopped before validating every requirement. Review the partial diff against the original request and complete any unaddressed implementation, tests, or documentation before merging.\n\n';
        return section;
    }

    if (claudeResult.success && isUnfinishedRun(claudeResult)) return buildUnfinishedSummarySection(claudeResult, noCodeChanges);

    let section = '';
    const publishableSummary = sanitizeAgentReport(claudeResult.summary);
    if (publishableSummary) section += `**Summary:**\n${redactSecrets(publishableSummary)}\n\n`;
    if (claudeResult?.finalResult?.subtype === 'error_max_turns') {
        section += `**Max Turns Reached**: Claude reached the maximum number of conversation turns (${claudeResult.finalResult.num_turns}) before completing all tasks. Consider increasing the turn limit or breaking down the task into smaller parts.\n\n`;
    }
    return section;
}

/** A run whose agent exited while its last message said it was still working or waiting. */
function buildUnfinishedSummarySection(claudeResult: ClaudeResult, noCodeChanges: boolean): string {
    let section = unfinishedRunWarning(redactSecrets(claudeResult.unfinishedReason ?? ''), { committed: !noCodeChanges });
    const publishableSummary = sanitizeAgentReport(claudeResult.summary);
    if (publishableSummary) section += `**Last agent update:**\n${redactSecrets(publishableSummary).slice(0, 6000)}\n\n`;
    if (noCodeChanges) return section;
    const files = committedFilesList(claudeResult.modifiedFiles);
    section += files ? `**Committed changes:**\n${files}\n\n` : '**Committed changes:** see the committed diff.\n\n';
    return section;
}

/**
 * Where to read the run in detail. Log file paths, session ids and conversation
 * excerpts are internal to the worker and stay on the task page.
 */
function buildTaskLinkSection(taskUrl: string | undefined): string {
    const navigation = githubTaskNavigation(taskUrl, 'View task');
    return navigation ? `${navigation.text} for the run's logs and conversation.\n\n` : '';
}

export interface CompletionCommentParts {
    /** Status, repository, time, tokens and cost. */
    run: string;
    /** Agent summary, or the incomplete-execution warning. */
    summary: string;
    /** Review digest markdown; empty when there is no diff. */
    digest: string;
    /** The structured digest `digest` is rendered from; null when there is no diff. */
    reviewDigest: ReviewDigest | null;
    /** Container-observed repository validation report. */
    validation: string;
    /** Link to the task page, which holds the run's logs; empty without a task URL. */
    logs: string;
    /** Attribution line; generateCompletionComment puts a horizontal rule above it. */
    trailer: string;
    stats: CompletionRunStats;
}

/** The completion report split into its parts; generateCompletionComment joins them in order. */
export async function generateCompletionCommentParts(
    claudeResultInput: unknown,
    issueRef: IssueRef,
    options: CompletionCommentOptions = {},
): Promise<CompletionCommentParts> {
    const timestamp = new Date().toISOString();
    const result: ClaudeResult = (claudeResultInput as ClaudeResult) || { success: false };
    const execution = await buildExecutionDetails(result, issueRef, timestamp);
    const isComment = options.publishedAs === 'issue_comment';
    try {
        await createLogFiles(result, issueRef);
    } catch (logError) {
        const err = logError as Error;
        logger.warn({ issueNumber: issueRef.number, error: err.message }, 'Failed to create log files');
    }
    const reviewDigest = options.review
        ? buildReviewDigest(options.review.changes, result.repositoryValidationResult, options.review.config,
            options.review.acceptanceCriteria || options.review.acceptanceCriteriaIncomplete ? {
                criteria: options.review.acceptanceCriteria ?? [],
                checklistIncomplete: options.review.acceptanceCriteriaIncomplete,
                agentReport: result.summary,
            } : undefined)
        : null;
    const links = { repoOwner: issueRef.repoOwner, repoName: issueRef.repoName, headSha: options.headSha, workspacePath: options.workspacePath };
    return {
        run: isComment ? withGithubTaskBadge(execution.text, options.taskUrl) : execution.text,
        summary: rewriteWorkspaceLinks(buildSummarySection(result, options.noCodeChanges === true), links),
        digest: renderReviewDigest(reviewDigest, links),
        reviewDigest,
        validation: (result.extensionNotice ? `${result.extensionNotice}\n\n` : '')
            + (result.repositoryValidation ? `${redactSecrets(result.repositoryValidation)}\n\n` : ''),
        logs: isComment ? '' : buildTaskLinkSection(options.taskUrl),
        trailer: options.publishedAs === 'issue_comment'
            ? `*This processing report was generated automatically by [ProPR](https://propr.dev) for issue #${issueRef.number}.*`
            : `*This PR was created automatically by [ProPR](https://propr.dev) after processing issue #${issueRef.number}.*`,
        stats: execution.stats,
    };
}

export async function generateCompletionComment(
    claudeResultInput: unknown,
    issueRef: IssueRef,
    options: CompletionCommentOptions = {},
): Promise<string> {
    const parts = await generateCompletionCommentParts(claudeResultInput, issueRef, options);
    return `${parts.run}${parts.summary}${parts.digest}${parts.validation}${parts.logs}---\n${parts.trailer}`;
}
