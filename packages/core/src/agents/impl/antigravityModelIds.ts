import { catalogModels } from '../../config/modelCatalogView.js';
import { ANTIGRAVITY_MODELS, ANTIGRAVITY_RETAINED_MODELS, REASONING_LEVELS, getReasoningLevelsForAgentType, getAntigravityCompatibilityRoute, type ModelInfo, type ModelReasoningLevel } from '@propr/shared';

// Retired identities stay recognizable in reports after their saved selections
// route to a served model; only ANTIGRAVITY_MODELS are ever launched.
const ANTIGRAVITY_RUNTIME_MODELS = [...ANTIGRAVITY_MODELS, ...ANTIGRAVITY_RETAINED_MODELS];

export const ANTIGRAVITY_MODEL_LABELS: Record<string, string> = Object.fromEntries(
    ANTIGRAVITY_RUNTIME_MODELS.map(model => [model.id, model.shortName])
);

export { ANTIGRAVITY_COMPATIBILITY_ROUTES, ANTIGRAVITY_COMPATIBILITY_ALIASES, getAntigravityCompatibilityRoute, antigravitySupportedModel, agentSupportsSavedModel, currentAntigravityModel } from '@propr/shared';


// `agy models` IDs: Gemini keeps its version dot, Claude uses dashes (claude-opus-5-5-high).
// Gemini 3.6 Flash predates these IDs and keeps the display-name form.
function antigravityCliModelBase(model: { id: string; shortAlias: string }): string | undefined {
    if (model.shortAlias === 'flash36') return undefined;
    const base = model.id.slice('antigravity-'.length);
    return base.startsWith('claude-') ? base.replace(/\./g, '-') : base;
}

function antigravityDisplayModelId(model: { shortName: string }, level: ModelReasoningLevel): string {
    // `agy models` spells the extra-high level "XHigh" (Gemini 4 Hydrogen (XHigh)).
    const label = level === 'xhigh' ? 'XHigh' : `${level[0].toUpperCase()}${level.slice(1)}`;
    return `${model.shortName} (${label})`;
}

// The account's model list in Antigravity CLI 1.6.1 names the element models
// without the generation ("Gemini Neon (High)"), while the names built into
// the binary keep it ("Gemini 4 Neon (High)"). Reports may use either, so each
// of the four served elements accepts both spellings. Do not invent aliases for
// retained models: an Argon report is not evidence that Hydrogen ran.
function antigravityDisplayNames(model: { shortName: string }): string[] {
    const element = /^Gemini (?:4 )?(Neon|Hydrogen|Carbon|Helium)$/.exec(model.shortName)?.[1];
    return element ? [`Gemini 4 ${element}`, `Gemini ${element}`] : [model.shortName];
}

type AntigravityCliSelection =
    | { custom: true; modelId: string }
    | { custom: false; model: ModelInfo; level: ModelReasoningLevel; levels: readonly ModelReasoningLevel[] };

function resolveAntigravityCliSelection(modelName: string, reasoningLevel?: ModelReasoningLevel, catalog: readonly ModelInfo[] = catalogModels('antigravity')): AntigravityCliSelection {
    const route = getAntigravityCompatibilityRoute(modelName);
    const modelId = route?.model ?? modelName.replace(/^antigravity:/, '');
    reasoningLevel ??= route?.effort;
    const model = catalog.find(candidate => candidate.id === modelId);
    // Explicitly configured custom IDs are passed through without catalog effort encoding.
    if (!model) return { custom: true, modelId: modelId.replace(/^antigravity-/, '') };

    const levels = getReasoningLevelsForAgentType('antigravity', model.id);
    // Start at the requested effort and go down to the closest supported level.
    const defaultLevel = model.id === 'antigravity-gemini-helium' ? 'high' : 'medium';
    const preferred = !reasoningLevel || reasoningLevel === 'auto' ? defaultLevel : reasoningLevel;
    const preferredIndex = REASONING_LEVELS.indexOf(preferred);
    // Use the lowest supported effort when none is at or below the request (GPT-OSS).
    const level = [...levels].reverse().find(candidate =>
        REASONING_LEVELS.indexOf(candidate) <= preferredIndex
    ) ?? levels[0];
    return { custom: false, model, level, levels };
}

/**
 * The effort-qualified model identity (`gemini-3.8-flash-medium`) of a
 * catalog model at a reasoning level, in the form Antigravity reports it.
 * Launches use {@link antigravityCliModelArgs}, because `agy --model` does not
 * accept it; run identities are checked against {@link antigravityRequestedCliModel}.
 */
export function toAntigravityCliModelId(modelName: string, reasoningLevel?: ModelReasoningLevel): string {
    const selection = resolveAntigravityCliSelection(modelName, reasoningLevel);
    if (selection.custom) return selection.modelId;
    const base = antigravityCliModelBase(selection.model);
    return base ? `${base}-${selection.level}` : antigravityDisplayModelId(selection.model, selection.level);
}

/** The model and reasoning effort an Antigravity launch passes to `agy`. */
export interface AntigravityCliModel {
    /** `--model` value: the CLI's base model name, never effort-suffixed. */
    model?: string;
    /** `--effort` value, only for catalog models that declare `cliEffort`. */
    effort?: ModelReasoningLevel;
    /** The catalog level that was resolved but not passed, because the model takes no `--effort`. */
    omittedEffort?: ModelReasoningLevel;
}

/**
 * Resolves the `agy` model selection for a ProPR model at a reasoning level.
 * This is the single argument builder for every Antigravity launch.
 *
 * Antigravity CLI 1.5.x takes the base model in `--model`; an effort-suffixed
 * ID such as `gemini-3.8-flash-medium` fails as an unknown model. `--effort`
 * is accepted only by some models, decided by the signed-in account's model
 * list: `--model gemini-3.8-flash --effort medium` fails with "--effort is not
 * supported for model". A base model without `--effort` always runs, at the
 * model's default level. So `--effort` is passed only when the catalog entry
 * declares `cliEffort`, and is never empty. `catalog` is for tests.
 */
export function resolveAntigravityCliModel(modelName: string, reasoningLevel?: ModelReasoningLevel, catalog: readonly ModelInfo[] = catalogModels('antigravity')): AntigravityCliModel {
    const selection = resolveAntigravityCliSelection(modelName, reasoningLevel, catalog);
    if (selection.custom) return selection.modelId ? { model: selection.modelId } : {};
    const model = antigravityCliModelBase(selection.model) ?? selection.model.shortName;
    if (!selection.level) return { model };
    return selection.model.cliEffort ? { model, effort: selection.level } : { model, omittedEffort: selection.level };
}

/** `--model <base>`, plus `--effort <level>` only when one was resolved; never an empty value. */
export function formatAntigravityCliModelArgs({ model, effort }: AntigravityCliModel): string[] {
    if (!model) return [];
    return effort ? ['--model', model, '--effort', effort] : ['--model', model];
}

/** The `agy` launch arguments (`--model <base>` and, when supported, `--effort <level>`). */
export function antigravityCliModelArgs(modelName: string, reasoningLevel?: ModelReasoningLevel, catalog?: readonly ModelInfo[]): string[] {
    return formatAntigravityCliModelArgs(resolveAntigravityCliModel(modelName, reasoningLevel, catalog));
}

/**
 * The model identity a launch asked agy for, to check against the identity
 * the run reports: `<base>-<effort>` when `--effort` was passed, otherwise the
 * bare base, which matches whatever default level agy picked.
 */
export function antigravityRequestedCliModel(modelName: string, reasoningLevel?: ModelReasoningLevel, catalog?: readonly ModelInfo[]): string | undefined {
    const { model, effort } = resolveAntigravityCliModel(modelName, reasoningLevel, catalog);
    return model && effort ? `${model}-${effort}` : model;
}

/** Preserve the effort reported by the provider independently of catalog identity. */
export function antigravityReportedIdentity(reported: string): { model: string; effort?: ModelReasoningLevel } {
    const route = getAntigravityCompatibilityRoute(reported);
    if (route) return { model: route.model, effort: route.effort };
    for (const model of [...catalogModels('antigravity'), ...ANTIGRAVITY_RETAINED_MODELS]) {
        const base = antigravityCliModelBase(model);
        // Launches pass the base model (`--model gemini-3.8-flash --effort high`).
        if (reported === model.id || (base && reported === base)) return { model: model.id };
        for (const effort of getReasoningLevelsForAgentType('antigravity', model.id)) {
            // Streams may report either the CLI ID or the display name.
            if ((base && reported === `${base}-${effort}`)
                || reported === `${model.id.slice('antigravity-'.length)}-${effort}`
                || antigravityDisplayNames(model).some(shortName => reported === antigravityDisplayModelId({ shortName }, effort))) {
                return { model: model.id, effort };
            }
        }
    }
    return { model: reported };
}

export function antigravityModelIdsMatch(requestedModel: string, reportedModel: string): boolean {
    const requested = antigravityReportedIdentity(requestedModel.replace(/^antigravity:/, ''));
    const reported = antigravityReportedIdentity(reportedModel);
    if (!ANTIGRAVITY_RUNTIME_MODELS.some(model => model.id === requested.model)) {
        return toAntigravityCliModelId(requestedModel) === reportedModel;
    }
    // A retired identity matches the model its saved selections now run on.
    const successor = (model: string) => getAntigravityCompatibilityRoute(model)?.model ?? model;
    return successor(requested.model) === successor(reported.model) && (!requested.effort || !reported.effort || requested.effort === reported.effort);
}
