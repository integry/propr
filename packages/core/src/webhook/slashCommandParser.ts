import { ULTRAFIX_MODEL_TOKEN, type UltrafixPins, type UltrafixRoles } from '@propr/shared';
/**
 * Slash command parser for PR comment intake.
 *
 * Recognizes the built-in PR commands reserved by the shared command registry.
 * Splits the comment into command name, arguments, and trailing multiline instructions.
 */

import {
    BUILT_IN_COMMAND_NAMES, isUltrafixValidationMode, parseUltrafixReviewPanelSize,
    ultrafixReviewPanelSizeError, ultrafixValidationModeError,
    type BuiltInCommandName, type UltrafixValidationMode,
} from '@propr/shared';

/** The built-in commands, from the one list in `@propr/shared` that plugin commands may never shadow. */
export type SlashCommandName = BuiltInCommandName;

export interface ParsedSlashCommand {
    /** The recognized command */
    command: SlashCommandName;
    /** Raw arguments on the command line (e.g. model labels for /review) */
    args: string[];
    /** Trailing multiline text after the command line, used as extra instructions */
    instructions: string;
}

export interface ReviewCommandMeta {
    mode: 'review';
    /** Requested model labels, normalized (llm- prefix stripped if present) */
    models: string[];
    /** Extra review instructions from lines below the command */
    instructions: string;
}

export interface FixCommandMeta {
    mode: 'fix';
    /**
     * Verbatim `/fix` command-line arguments, kept apart from the lines below
     * the command. `F#`/`S#` selectors may only ever be read from here: the
     * joined `instructions` below cannot express that boundary, so a `/fix`
     * whose first instruction line happens to start with `S3` would otherwise
     * have its prose read as a selection and reverse the requested scope.
     *
     * Optional because a job queued by an older deploy carries no such field;
     * consumers fall back to treating the first instruction line as the command
     * line, which is what they did before.
     */
    commandLine?: string;
    /** Lines below the command line, verbatim. Instruction prose by construction. */
    bodyInstructions?: string;
    /** Extra fix instructions from the command line and body */
    instructions: string;
}

/**
 * `/validate [F#…]` runs an agent that tries to demonstrate open merge-blocker
 * findings in a checkout of the pull request head. It never commits or pushes.
 */
export interface ValidateCommandMeta {
    mode: 'validate';
    /** Verbatim command-line arguments; the only place `F#` selectors are read from. */
    commandLine: string;
    /** Lines below the command line, passed to the run as extra instructions. */
    instructions: string;
}

export interface MergeCommandMeta {
    mode: 'merge';
}

export interface SwitchCommandMeta {
    mode: 'switch';
    /** Target model labels to switch to permanently */
    models: string[];
    /** Extra instructions from lines below the command */
    instructions: string;
    /** Warning message if extra arguments were ignored */
    warning?: string;
}

export interface UseCommandMeta {
    mode: 'use';
    /** Target model labels for single-run override */
    models: string[];
    /** Extra instructions from lines below the command */
    instructions: string;
    /** Warning message if extra arguments were ignored */
    warning?: string;
}

export interface UltrafixCommandMeta extends UltrafixRoles {
    pins?: UltrafixPins;
    /** Original command identity, retained by internal continuations for admission proof validation. */
    sourceCommentId?: number;
    sourceCommentType?: 'issue' | 'review';
    mode: 'ultrafix';
    /** Epoch binding this automatic action to the latest manual takeover. */
    workEpoch?: number;
    /** Internal durable automatic-open lineage and logical step ID, never slash-command arguments. */
    autoOpenReceiptId?: string;
    autoOpenStepId?: string;
    /** Target number of passing review cycles (undefined = not provided, use DB default) */
    goal?: number;
    /** Maximum fix cycles before giving up (undefined = not provided, use DB default) */
    maxCycles?: number;
    /** Seconds to pause between cycles (undefined = not provided, use DB default) */
    pauseSeconds?: number;
    /** Model to use for review cycles (undefined = not provided, use DB default) */
    reviewModel?: string;
    /** Number of reviewers to pick per Ultrafix review cycle (`reviewers=`; undefined = use DB default) */
    reviewPanelSize?: number;
    /** Validation before fix runs (`validate=`; undefined = not provided, use the plan or instance value) */
    validation?: UltrafixValidationMode;
    /** Extra instructions from lines below the command */
    instructions: string;
    /** Warning message if unknown keys were encountered */
    warning?: string;
    /** A value the command cannot run with (e.g. an unknown `validate=` mode): the loop is not started. */
    error?: string;
}

/**
 * `/scope <text>` records an owner's scope decision for later reviews and
 * fixes. It never starts an agent run: ProPR only acknowledges it.
 */
export interface ScopeCommandMeta {
    mode: 'scope';
    /** The decision: the text after `/scope` on the command line, then the lines below it. Empty when none was given. */
    text: string;
}

export interface PreviewCommandMeta {
    mode: 'preview';
    mediaType?: 'image' | 'video';
    instructions: string;
    error?: string;
}

export type CommandMeta = PreviewCommandMeta | ScopeCommandMeta | ReviewCommandMeta | FixCommandMeta | ValidateCommandMeta | MergeCommandMeta | SwitchCommandMeta | UseCommandMeta | UltrafixCommandMeta;

const SLASH_COMMANDS = new Set<SlashCommandName>(BUILT_IN_COMMAND_NAMES);

/**
 * Parse a PR comment body for a slash command.
 *
 * Returns null if the comment does not start with a recognized slash command.
 * The first line is parsed for command + arguments; remaining lines become instructions.
 */
export function parseSlashCommand(body: string | undefined | null): ParsedSlashCommand | null {
    if (!body) return null;

    // Check the raw first line — comments with leading blank lines should not count as slash commands
    const firstNewline = body.indexOf('\n');
    const rawFirstLine = firstNewline === -1 ? body : body.substring(0, firstNewline);
    const firstLineTrimmed = rawFirstLine.trim();

    if (!firstLineTrimmed.startsWith('/')) return null;

    const separatorOffset = firstLineTrimmed.slice(1).search(/\s/);
    const separatorIndex = separatorOffset === -1 ? -1 : separatorOffset + 1;
    const commandText = firstLineTrimmed.slice(1, separatorIndex === -1 ? undefined : separatorIndex);
    if (!SLASH_COMMANDS.has(commandText as SlashCommandName)) return null;

    const command = commandText as SlashCommandName;
    const argsStr = separatorIndex === -1 ? '' : firstLineTrimmed.slice(separatorIndex).trim();
    if (/[\r\u2028\u2029]/.test(argsStr)) return null;
    const args = argsStr ? argsStr.split(/\s+/) : [];
    const rest = firstNewline === -1 ? '' : body.substring(firstNewline + 1).trim();

    return { command, args, instructions: rest };
}

/**
 * Normalize a model label by stripping the `llm-` prefix if present.
 */
function normalizeModelLabel(label: string): string {
    return label.startsWith('llm-') ? label.substring(4) : label;
}

/**
 * Build structured command metadata from a parsed slash command.
 *
 * For `/review`: normalizes model labels and captures instructions.
 * For `/fix`: captures everything after `/fix` as instructions.
 * For `/validate`: keeps the command line (finding selectors) apart from the lines below it.
 * For `/merge`: returns a simple merge marker.
 * For `/switch`: extracts single model target and optional instructions.
 * For `/use`: extracts single model for one-time override and optional instructions.
 * For `/ultrafix`: parses positional goal or named key=value arguments.
 * For `/scope`: the decision text, from the command line and the lines below it.
 */
export function buildCommandMeta(parsed: ParsedSlashCommand): CommandMeta {
    switch (parsed.command) {
        case 'review':
            return {
                mode: 'review',
                models: parsed.args.map(normalizeModelLabel),
                instructions: parsed.instructions,
            };
        case 'fix': {
            // For /fix, args on the command line are also instructions, so the
            // joined form is kept for display and prompting. The two halves are
            // carried separately as well, because joining them discards the
            // command-line boundary that decides which text may select records.
            const commandLine = parsed.args.join(' ');
            const parts = [commandLine, parsed.instructions].filter(Boolean);
            return {
                mode: 'fix',
                commandLine,
                bodyInstructions: parsed.instructions,
                instructions: parts.join('\n').trim(),
            };
        }
        case 'validate':
            return { mode: 'validate', commandLine: parsed.args.join(' '), instructions: parsed.instructions };
        case 'merge':
            return { mode: 'merge' };
        case 'switch': {
            const switchModel = parsed.args.length > 0 ? [normalizeModelLabel(parsed.args[0])] : [];
            const switchMeta: SwitchCommandMeta = {
                mode: 'switch',
                models: switchModel,
                instructions: parsed.instructions,
            };
            if (parsed.args.length > 1) {
                switchMeta.warning = `/switch accepts only one model argument; extra arguments were ignored: ${parsed.args.slice(1).join(', ')}`;
            }
            return switchMeta;
        }
        case 'use': {
            const useModel = parsed.args.length > 0 ? [normalizeModelLabel(parsed.args[0])] : [];
            const useMeta: UseCommandMeta = {
                mode: 'use',
                models: useModel,
                instructions: parsed.instructions,
            };
            if (parsed.args.length > 1) {
                useMeta.warning = `/use accepts only one model argument; extra arguments were ignored: ${parsed.args.slice(1).join(', ')}`;
            }
            return useMeta;
        }
        case 'ultrafix': {
            return parseUltrafixArgs(parsed);
        }
        case 'preview': {
            const [mediaType, ...extra] = parsed.args;
            if (mediaType !== undefined && mediaType !== 'image' && mediaType !== 'video') {
                return { mode: 'preview', instructions: '', error: 'Use `/preview` for repository defaults, or `/preview image` or `/preview video` followed by optional capture instructions.' };
            }
            return { mode: 'preview', ...(mediaType ? { mediaType } : {}), instructions: [extra.join(' '), parsed.instructions].filter(Boolean).join('\n') };
        }
        case 'scope':
            return { mode: 'scope', text: [parsed.args.join(' '), parsed.instructions].filter(Boolean).join('\n').trim() };
    }
}

const ULTRAFIX_KNOWN_KEYS = new Set(['goal', 'max', 'pause', 'model', 'fixmodel', 'independent', 'reviewers', 'panel', 'validate']);

/** Parse a string as a positive integer, or return undefined. Rejects scientific notation and decimals. */
function parsePositiveInt(value: string, allowZero = false): number | undefined {
    if (!/^-?\d+$/.test(value)) return undefined;
    const n = Number(value);
    if (!Number.isSafeInteger(n)) return undefined;
    return allowZero ? (n >= 0 ? n : undefined) : (n > 0 ? n : undefined);
}

function applyUltrafixModel(meta: UltrafixCommandMeta, key: 'model' | 'fixmodel', value: string): string | undefined {
    if (!ULTRAFIX_MODEL_TOKEN.test(value)) return meta.error = 'Expected a model identifier';
    meta[key === 'model' ? 'reviewModel' : 'fixModel'] = normalizeModelLabel(value);
    return undefined;
}

/** Apply a single key=value pair to the ultrafix meta object. Returns an error string if invalid, or undefined on success. */
function applyUltrafixKeyValue(meta: UltrafixCommandMeta, key: string, value: string): string | undefined {
    switch (key) {
        case 'goal': {
            const n = parsePositiveInt(value);
            if (n === undefined || n < 1 || n > 10) return `goal must be an integer between 1 and 10, got '${value}'`;
            meta.goal = n;
            return undefined;
        }
        case 'max': {
            const n = parsePositiveInt(value);
            if (n === undefined || n < 1) return `max must be a positive integer, got '${value}'`;
            meta.maxCycles = n;
            return undefined;
        }
        case 'pause': {
            const n = parsePositiveInt(value, true);
            if (n === undefined) return `pause must be a non-negative integer, got '${value}'`;
            meta.pauseSeconds = n;
            return undefined;
        }
        case 'independent':
            if (value !== 'false' && value !== 'true') return meta.error = 'independent must be true or false';
            meta.independent = value === 'true';
            return undefined;
        case 'fixmodel':
        case 'model':
            return applyUltrafixModel(meta, key, value);
        case 'reviewers':
        case 'panel': {
            const size = parseUltrafixReviewPanelSize(value);
            if (size === null) {
                meta.error = ultrafixReviewPanelSizeError(key, value);
                return meta.error;
            }
            meta.reviewPanelSize = size;
            return undefined;
        }
        case 'validate': {
            const mode = value.toLowerCase();
            if (!isUltrafixValidationMode(mode)) {
                // Rejected, not ignored: running the loop with another mode than asked could cost validation runs.
                meta.error = ultrafixValidationModeError('validate', value);
                return meta.error;
            }
            meta.validation = mode;
            return undefined;
        }
        default:
            return undefined;
    }
}

/**
 * Parse `/ultrafix` arguments supporting positional and key=value forms.
 *
 * - `/ultrafix` → all defaults
 * - `/ultrafix 8` → goal=8
 * - `/ultrafix goal=8 max=10 pause=60 model=claude-sonnet-4-6 validate=static`
 */
function parseUltrafixArgs(parsed: ParsedSlashCommand): UltrafixCommandMeta {
    const meta: UltrafixCommandMeta = {
        mode: 'ultrafix',
        instructions: parsed.instructions,
    };

    const warnings: string[] = [];
    let positionalGoalSet = false;

    for (let i = 0; i < parsed.args.length; i++) {
        const arg = parsed.args[i];
        if (arg === 'strict') { meta.independent = true; continue; }
        const eqIdx = arg.indexOf('=');
        if (eqIdx !== -1) {
            const key = arg.substring(0, eqIdx).toLowerCase();
            const value = arg.substring(eqIdx + 1);

            if (ULTRAFIX_KNOWN_KEYS.has(key)) {
                const err = applyUltrafixKeyValue(meta, key, value);
                if (err) warnings.push(err);
            } else {
                warnings.push(`Unknown key '${key}' ignored`);
            }
        } else if (!positionalGoalSet && /^\d+$/.test(arg)) {
            // Treat the first bare number as the goal, regardless of position
            // relative to named args. A named goal= later will override this.
            positionalGoalSet = true;
            const n = parsePositiveInt(arg);
            if (n === undefined || n < 1 || n > 10) {
                warnings.push(`Invalid positional goal '${arg}'; must be an integer between 1 and 10`);
            } else if (meta.goal === undefined) {
                // Only set if no named goal= was already provided
                meta.goal = n;
            }
        } else {
            warnings.push(`Extra argument '${arg}' ignored`);
        }
    }

    if (warnings.length > 0) {
        meta.warning = warnings.join('; ');
    }

    return meta;
}
