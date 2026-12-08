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

type AntigravityCliSelection =
    | { custom: true; modelId: string }
    | { custom: false; model: ModelInfo; level: ModelReasoningLevel; levels: readonly ModelReasoningLevel[] };

function resolveAntigravityCliSelection(modelName: string, reasoningLevel?: ModelReasoningLevel): AntigravityCliSelection {
    const route = getAntigravityCompatibilityRoute(modelName);
    const modelId = route?.model ?? modelName.replace(/^antigravity:/, '');
    reasoningLevel ??= route?.effort;
    const model = ANTIGRAVITY_MODELS.find(candidate => candidate.id === modelId);
    // Explicitly configured custom IDs are passed through without catalog effort encoding.
    if (!model) return { custom: true, modelId: modelId.replace(/^antigravity-/, '') };

    const levels = getReasoningLevelsForAgentType('antigravity', model.id);
    // Start at the requested effort and go down to the closest supported level.
    const preferred = !reasoningLevel || reasoningLevel === 'auto' ? 'medium' : reasoningLevel;
    const preferredIndex = REASONING_LEVELS.indexOf(preferred);
    // Use the lowest supported effort when none is at or below the request (GPT-OSS).
    const level = [...levels].reverse().find(candidate =>
        REASONING_LEVELS.indexOf(candidate) <= preferredIndex
    ) ?? levels[0];
    return { custom: false, model, level, levels };
}

/**
 * The effort-qualified model identity (`gemini-3.8-flash-medium`) that
 * Antigravity reports for a run. Used to match reported models; launches use
 * {@link antigravityCliModelArgs}, because `agy --model` does not accept it.
 */
export function toAntigravityCliModelId(modelName: string, reasoningLevel?: ModelReasoningLevel): string {
    const selection = resolveAntigravityCliSelection(modelName, reasoningLevel);
    if (selection.custom) return selection.modelId;
    const base = antigravityCliModelBase(selection.model);
    return base ? `${base}-${selection.level}` : antigravityDisplayModelId(selection.model, selection.level);
}

/**
 * The `agy` launch arguments that select a model and reasoning effort.
 *
 * Antigravity CLI 1.5.x takes the base model in `--model` and the reasoning
 * variant in `--effort` (`low|medium|high|xhigh|max`). An effort-suffixed ID
 * such as `gemini-3.8-flash-medium` fails with "model ... is not recognized as
 * a known model". `--effort` is omitted, never empty, when the model has a
 * single level or is a custom model the catalog does not describe; the CLI
 * then uses that model's default level.
 */
export function antigravityCliModelArgs(modelName: string, reasoningLevel?: ModelReasoningLevel): string[] {
    const selection = resolveAntigravityCliSelection(modelName, reasoningLevel);
    if (selection.custom) return selection.modelId ? ['--model', selection.modelId] : [];
    const base = antigravityCliModelBase(selection.model) ?? selection.model.shortName;
    return selection.levels.length > 1 && selection.level
        ? ['--model', base, '--effort', selection.level]
        : ['--model', base];
}

/** Preserve the effort reported by the provider independently of catalog identity. */
export function antigravityReportedIdentity(reported: string): { model: string; effort?: ModelReasoningLevel } {
    const route = getAntigravityCompatibilityRoute(reported);
    if (route) return { model: route.model, effort: route.effort };
    for (const model of ANTIGRAVITY_RUNTIME_MODELS) {
        const base = antigravityCliModelBase(model);
        // Launches pass the base model (`--model gemini-3.8-flash --effort high`).
        if (reported === model.id || (base && reported === base)) return { model: model.id };
        for (const effort of getReasoningLevelsForAgentType('antigravity', model.id)) {
            // Streams may report either the CLI ID or the display name.
            if ((base && reported === `${base}-${effort}`)
                || reported === `${model.id.slice('antigravity-'.length)}-${effort}`
                || reported === antigravityDisplayModelId(model, effort)) {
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
