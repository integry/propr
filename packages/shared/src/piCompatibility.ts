// A Pi preset whose model the provider no longer serves fails at run time.
// Saved selections, aliases and labels of a retired Pi preset run on its
// successor. Routes are deliberately absent from the selectable catalog.
const RETIRED_PI_MODELS: ReadonlyArray<readonly [id: string, shortAlias: string, successor: string]> = [
    // Mistral retired devstral-2512 on 2026-07-31 and names Mistral Medium 3.5
    // as its replacement; OpenRouter no longer serves it and Pi 1.9.0 drops it.
    ['pi-openrouter/mistralai/devstral-2512', 'devstral2', 'pi-openrouter/mistralai/mistral-medium-3-5'],
];

/** Retired Pi model ID → the model it runs on. */
export const PI_RETIRED_MODEL_ROUTES: Record<string, string> = Object.create(null);
/** Retired `pi-<shortAlias>` (its GitHub label without `llm-`) → the model it runs on. */
export const PI_RETIRED_MODEL_ALIASES: Record<string, string> = Object.create(null);
for (const [id, shortAlias, successor] of RETIRED_PI_MODELS) {
    PI_RETIRED_MODEL_ROUTES[id] = successor;
    PI_RETIRED_MODEL_ALIASES[`pi-${shortAlias}`] = successor;
}

const THINKING_SUFFIX = /:(off|minimal|low|medium|high|xhigh|max)$/i;

/**
 * The model a saved Pi ID runs on. An `<alias>:` routing prefix and a
 * `:<thinking>` suffix are kept; IDs that are not retired are returned unchanged.
 */
export function currentPiModel(id: string): string {
    const trimmed = id.trim();
    const separator = trimmed.indexOf(':');
    const routed = separator > 0 && trimmed.slice(separator + 1).toLowerCase().startsWith('pi-') && !trimmed.toLowerCase().startsWith('pi-');
    const prefix = routed ? trimmed.slice(0, separator + 1) : '';
    const rest = routed ? trimmed.slice(separator + 1) : trimmed;
    const suffix = rest.match(THINKING_SUFFIX)?.[0] ?? '';
    const base = suffix ? rest.slice(0, -suffix.length) : rest;
    const successor = PI_RETIRED_MODEL_ROUTES[base.toLowerCase()];
    return successor ? `${prefix}${successor}${suffix}` : id;
}
