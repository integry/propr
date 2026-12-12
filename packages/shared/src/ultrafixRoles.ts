/** Options that may cross a slash-command, MCP or plan boundary. Never interpolate unchecked text. */
export interface UltrafixRoles { reviewModel?: string; fixModel?: string; independent?: boolean }
export interface UltrafixAgentPin { agentId: string; agentAlias: string; provider: string; model: string }
export interface UltrafixPins { reviewer: UltrafixAgentPin; fixer: UltrafixAgentPin }
export const ULTRAFIX_MODEL_TOKEN = /^[a-zA-Z0-9][a-zA-Z0-9_./~:+@-]{0,255}$/;
export function ultrafixRoleOptions(value: Record<string, unknown> | null | undefined): UltrafixRoles {
    const roles: UltrafixRoles = {};
    for (const key of ['reviewModel', 'fixModel'] as const) {
        const model = value?.[key];
        if (model === undefined || model === null) continue;
        if (typeof model !== 'string' || !ULTRAFIX_MODEL_TOKEN.test(model)) throw new Error(`Invalid Ultrafix ${key}`);
        roles[key] = model;
    }
    if (value?.independent != null) {
        if (typeof value.independent !== 'boolean') throw new Error('Ultrafix independent must be a boolean');
        roles.independent = value.independent;
    }
    return roles;
}
export function ultrafixRoleArgs(roles: UltrafixRoles): string {
    const { reviewModel, fixModel, independent } = ultrafixRoleOptions({ ...roles });
    return `${reviewModel ? ` model=${reviewModel}` : ''}${fixModel ? ` fixModel=${fixModel}` : ''}${independent !== undefined ? ` independent=${independent}` : ''}`;
}

/** Safe projection of a persisted pin pair for the status line, not an execution route. */
export function ultrafixPinLabels(raw: unknown): { reviewer: string; fixer: string } | undefined {
    if (!raw || typeof raw !== 'object') return undefined;
    const label = (pin: unknown) => {
        if (!pin || typeof pin !== 'object' || !('model' in pin) || !('agentAlias' in pin)) return undefined;
        return typeof pin.model === 'string' && ULTRAFIX_MODEL_TOKEN.test(pin.model) && typeof pin.agentAlias === 'string' && ULTRAFIX_MODEL_TOKEN.test(pin.agentAlias)
            ? `${pin.agentAlias}:${pin.model}` : undefined;
    };
    const reviewer = 'reviewer' in raw && label(raw.reviewer), fixer = 'fixer' in raw && label(raw.fixer);
    return reviewer && fixer ? { reviewer, fixer } : undefined;
}

export interface StoredUltrafixRoles { fixModel?: string; pins?: UltrafixPins }

export function restoredUltrafixRoles(state: StoredUltrafixRoles) {
    return { ...(state.fixModel && { fixModel: state.fixModel }), ...(state.pins && { pins: state.pins, independent: true }) };
}

export function ultrafixHistoryPins(meta?: { pins?: UltrafixPins }) {
    return meta?.pins ? { ultrafixPins: meta.pins } : {};
}

export function optionalUltrafixRoles(settings: UltrafixRoles) {
    const roles = ultrafixRoleOptions({ ...settings });
    return Object.keys(roles).length ? { roles } : {};
}
