import { isScalar, parseDocument } from 'yaml';
import { buildWorkflowWrapper, WORKFLOW_MARKER_TEMPLATE } from './workflowExecution.js';
import { RepositoryWorkflowPolicyError } from './workflowPolicyError.js';
import type { VisualPreviewSettings, VisualPreviewType } from '../config/configManager.js';
import { VISUAL_PREVIEW_TYPES } from '../services/visualPreviewPaths.js';
import { validateAutoMergeConfig, validatePathGlobList, type AutoMergeConfig } from './autoMergePolicy.js';
import type { ReviewConfig } from './reviewDigest.js';
import { parseCostCapUsd } from '../budget/runCostCap.js';
import { validateEgressAllowlist } from '../network/egressAllowlist.js';
import { AGENT_NETWORK_MODES, type RepositoryNetworkConfig } from '../network/networkPolicy.js';
import { blockerReportPrompt } from './blockerReport.js';

export { RepositoryWorkflowPolicyError };

export const WORKFLOW_PATH = '.propr/workflow.yml';
export const WORKFLOW_MAX_BYTES = 128 * 1024;
export const WORKFLOW_TIMEOUT_MS = 600_000;
export type WorkflowHook = 'after_create' | 'before_run' | 'after_run' | 'before_remove';
/** `report`: a run that cannot complete its task stops and reports the blocker; `continue` (default) keeps today's behaviour. */
export const ON_BLOCKER_MODES = ['continue', 'report'] as const;
export type OnBlockerMode = typeof ON_BLOCKER_MODES[number];
export interface RepositoryWorkflow {
    hooks?: Partial<Record<WorkflowHook, string>> & { timeout_ms?: number };
    instructions?: string;
    validation?: string[];
    previews?: { types?: VisualPreviewType[]; instructions?: string };
    /** `max_cost_usd` is read leniently: a malformed value is logged and means no cap, never a $0 cap. */
    limits?: { max_parallel_tasks?: number; max_cost_usd?: unknown };
    auto_merge?: AutoMergeConfig;
    /** Agent container network policy; the instance may enforce restricted mode. */
    network?: RepositoryNetworkConfig;
    /** What a run does when it cannot complete its task as specified. */
    on_blocker?: OnBlockerMode;
    /** Review digest settings: `risk_paths` marks more changed paths high risk. */
    review?: ReviewConfig;
}
/** Most `review.risk_paths` globs a policy may list, like `auto_merge.protected_paths`. */
export const REVIEW_MAX_RISK_PATHS = 200;
export interface ResolvedRepositoryWorkflow {
    revision: string;
    baseBranch: string;
    fileRevision: string;
    config: RepositoryWorkflow;
    instructionText?: string;
    timeoutMs: number;
    maxParallelTasks: number;
    /** Per-run spend cap in USD from `limits.max_cost_usd`; absent when the file sets none (or an invalid one). */
    maxCostUsd?: number;
}

function invalid(message: string): never {
    throw new RepositoryWorkflowPolicyError(`Invalid ${WORKFLOW_PATH}: ${message}`);
}
function object(value: unknown, keys: string[], field: string): Record<string, unknown> {
    if (!value || typeof value !== 'object' || Array.isArray(value)) invalid(`${field} must be a mapping`);
    const record = value as Record<string, unknown>;
    for (const key of Object.keys(record)) if (!keys.includes(key)) invalid(`unknown field ${field}.${key}`);
    return record;
}
function string(value: unknown, field: string): void {
    if (typeof value !== 'string' || !value.trim() || value.includes('\0')) invalid(`${field} must be a nonempty string without NUL bytes`);
}
function positiveInteger(value: unknown, field: string): void {
    if (!Number.isSafeInteger(value) || (value as number) < 1) invalid(`${field} must be a positive integer`);
}

function validatePreviews(value: unknown): void {
    const previews = object(value, ['types', 'instructions'], 'previews');
    if (previews.instructions !== undefined) string(previews.instructions, 'previews.instructions');
    if (previews.types !== undefined && (!Array.isArray(previews.types) || previews.types.some(type => !['image', 'video'].includes(type)) || new Set(previews.types).size !== previews.types.length)) {
        invalid('previews.types must contain unique image/video values');
    }
}

function validateNetwork(value: unknown): void {
    const network = object(value, ['mode', 'allow'], 'network');
    if (network.mode !== undefined && !(AGENT_NETWORK_MODES as readonly unknown[]).includes(network.mode)) invalid('network.mode must be "open" or "restricted"');
    if (network.allow !== undefined) {
        const error = validateEgressAllowlist(network.allow, 'network.allow');
        if (error) invalid(error);
    }
}

function validateHooks(value: unknown): void {
    const hooks = object(value, ['after_create', 'before_run', 'after_run', 'before_remove', 'timeout_ms'], 'hooks');
    for (const [key, entry] of Object.entries(hooks)) {
        if (key === 'timeout_ms') positiveInteger(entry, 'hooks.timeout_ms');
        else string(entry, `hooks.${key}`);
    }
}

function validateReview(value: unknown): void {
    const review = object(value, ['risk_paths'], 'review');
    const error = review.risk_paths === undefined ? null : validatePathGlobList(review.risk_paths, 'review.risk_paths', REVIEW_MAX_RISK_PATHS);
    if (error) invalid(error);
}

function parseWorkflowDocument(source: string): unknown {
    try {
        const document = parseDocument(source, { uniqueKeys: true });
        if (document.errors.length || document.warnings.length) throw document.errors[0] || document.warnings[0];
        // An empty or comment-only document (e.g. a scaffold with every section
        // commented out) is the empty policy; an explicit `null` value is not.
        const { contents } = document;
        const empty = contents === null || (isScalar(contents) && contents.value === null && !contents.source);
        return empty ? {} : document.toJS({ maxAliasCount: 0 });
    } catch (error) { invalid((error as Error).message); }
}

export function parseRepositoryWorkflow(source: string): RepositoryWorkflow {
    if (Buffer.byteLength(source) > WORKFLOW_MAX_BYTES) invalid('file exceeds 128 KiB');
    const value = parseWorkflowDocument(source);
    const config = object(value, ['hooks', 'instructions', 'validation', 'previews', 'limits', 'auto_merge', 'network', 'on_blocker', 'review'], 'workflow');
    if (config.hooks !== undefined) validateHooks(config.hooks);
    if (config.instructions !== undefined) {
        string(config.instructions, 'instructions');
        const path = config.instructions as string;
        if (path.startsWith('/') || path.includes('\\') || path.split('/').some(part => !part || part === '.' || part === '..')) {
            invalid('instructions must be a repository-relative file path without traversal');
        }
    }
    if (config.validation !== undefined) {
        if (!Array.isArray(config.validation) || config.validation.length > 100) invalid('validation must be an array of at most 100 commands');
        config.validation.forEach((command, index) => string(command, `validation[${index}]`));
    }
    if (config.previews !== undefined) validatePreviews(config.previews);
    if (config.limits !== undefined) {
        const limits = object(config.limits, ['max_parallel_tasks', 'max_cost_usd'], 'limits');
        if (limits.max_parallel_tasks !== undefined) positiveInteger(limits.max_parallel_tasks, 'limits.max_parallel_tasks');
    }
    if (config.network !== undefined) validateNetwork(config.network);
    if (config.on_blocker !== undefined && !(ON_BLOCKER_MODES as readonly unknown[]).includes(config.on_blocker)) invalid('on_blocker must be "continue" or "report"');
    if (config.auto_merge !== undefined) {
        const error = validateAutoMergeConfig(config.auto_merge);
        if (error) invalid(error);
    }
    if (config.review !== undefined) validateReview(config.review);
    return config as RepositoryWorkflow;
}

/**
 * A spend cap is a safety limit, not a privilege: rejecting the whole policy
 * over a typo would also drop its hooks and validation, and a malformed
 * amount must never cap runs at $0. It is clamped like the other limits.
 */
function workflowCostCap(config: RepositoryWorkflow): { maxCostUsd?: number } {
    const maxCostUsd = parseCostCapUsd(config.limits?.max_cost_usd, `${WORKFLOW_PATH} limits.max_cost_usd`);
    return maxCostUsd === undefined ? {} : { maxCostUsd };
}

export interface WorkflowSource {
    resolveRevision(branch: string): Promise<string>;
    readFile(path: string, revision: string): Promise<{ content: string; sha: string } | null>;
}

/** Read both files from one immutable base commit; never from the editable task checkout. */
export async function loadRepositoryWorkflow(source: WorkflowSource, baseBranch: string, defaults: {
    maxParallelTasks: number;
    timeoutMs?: number;
}): Promise<ResolvedRepositoryWorkflow | undefined> {
    // Instance settings are not repository policy; never attribute them to the workflow file.
    for (const [value, field] of [[defaults.maxParallelTasks, 'worker_concurrency'], [defaults.timeoutMs ?? WORKFLOW_TIMEOUT_MS, 'hook timeout']] as const) {
        if (!Number.isSafeInteger(value) || value < 1) throw new Error(`Invalid instance setting: ${field} must be a positive integer`);
    }
    const revision = await source.resolveRevision(baseBranch);
    const file = await source.readFile(WORKFLOW_PATH, revision);
    if (!file) return undefined;
    const config = parseRepositoryWorkflow(file.content);
    const instructions = config.instructions ? await source.readFile(config.instructions, revision) : undefined;
    if (config.instructions && !instructions) invalid(`instructions file '${config.instructions}' does not exist on ${baseBranch}`);
    if (instructions && Buffer.byteLength(instructions.content) > WORKFLOW_MAX_BYTES) invalid('instructions file exceeds 128 KiB');
    const workflow = {
        revision, baseBranch, fileRevision: file.sha, config, instructionText: instructions?.content,
        timeoutMs: Math.min(config.hooks?.timeout_ms ?? WORKFLOW_TIMEOUT_MS, defaults.timeoutMs ?? WORKFLOW_TIMEOUT_MS),
        maxParallelTasks: config.limits?.max_parallel_tasks === undefined ? 0 : Math.min(config.limits.max_parallel_tasks, defaults.maxParallelTasks),
        ...workflowCostCap(config),
    };
    // Validate the actual quoted argv, including all hooks, validation and wrapper overhead.
    buildWorkflowWrapper(workflow, WORKFLOW_MARKER_TEMPLATE);
    return workflow;
}

export function refineWorkflowPreviews(settings: VisualPreviewSettings, workflow?: ResolvedRepositoryWorkflow): VisualPreviewSettings {
    if (!workflow?.config.previews) return settings;
    const previews = workflow.config.previews;
    const types = previews.types ? settings.types.filter(type => previews.types!.includes(type)) : settings.types;
    // The workflow's list is a hard limit: it also bounds what a user may request explicitly.
    const requestableTypes = previews.types
        ? (settings.requestableTypes ?? [...VISUAL_PREVIEW_TYPES]).filter(type => previews.types!.includes(type))
        : settings.requestableTypes;
    return { ...settings, enabled: settings.enabled && types.length > 0, types,
        ...(requestableTypes ? { requestableTypes } : {}),
        instructions: [settings.instructions, previews.instructions].filter(Boolean).join('\n\n') || undefined };
}

/** Whether the run's workflow asks agents to stop and report a blocker (`on_blocker: report`). */
export function reportsBlockers(workflow?: Pick<ResolvedRepositoryWorkflow, 'config'> | null): boolean {
    return workflow?.config.on_blocker === 'report';
}

export function repositoryWorkflowPrompt(workflow?: ResolvedRepositoryWorkflow): string {
    if (!workflow) return '';
    const commands = workflow.config.validation ?? [];
    return [
        `Repository workflow: ${WORKFLOW_PATH} on ${workflow.baseBranch} at ${workflow.revision}.`,
        workflow.instructionText,
        commands.length ? `Before finishing, run these repository validation commands and report each command's result (passed, failed, or unable to run, with reason) in your completion summary:\n${commands.map(command => `- ${command}`).join('\n')}` : '',
        reportsBlockers(workflow) ? blockerReportPrompt() : '',
    ].filter(Boolean).join('\n\n');
}
