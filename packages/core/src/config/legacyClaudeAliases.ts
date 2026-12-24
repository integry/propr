/**
 * Static model aliases for backwards compatibility.
 * These map short names to full Claude model IDs.
 * Default aliases (fable, opus, sonnet, haiku) point to the latest versions for each tier.
 * Use opus45/sonnet45 aliases for older Claude Code versions.
 */
export const MODEL_ALIASES: Record<string, string> = {
    // Fable aliases (top tier, above Opus)
    'fable': 'claude-fable-5-2',
    'claude-fable': 'claude-fable-5-2',

    'fable52': 'claude-fable-5-2',
    'fable-5-2': 'claude-fable-5-2',
    'claude-fable-5-2': 'claude-fable-5-2',

    // Explicit Fable 5.1 aliases (legacy)
    'fable51': 'claude-fable-5-1',
    'fable-5-1': 'claude-fable-5-1',
    'claude-fable-5-1': 'claude-fable-5-1',

    // Explicit Fable 5 aliases
    'fable5': 'claude-fable-5',
    'fable-5': 'claude-fable-5',
    'claude-fable-5': 'claude-fable-5',

    // Default aliases point to latest tier models
    'opus': 'claude-opus-5-6',
    'claude-opus': 'claude-opus-5-6',

    // Explicit 5.6 aliases
    'opus56': 'claude-opus-5-6',
    'opus-5-6': 'claude-opus-5-6',
    'claude-opus-5-6': 'claude-opus-5-6',

    // Explicit 5.5 aliases (legacy)
    'opus55': 'claude-opus-5-5',
    'opus-5-5': 'claude-opus-5-5',
    'claude-opus-5-5': 'claude-opus-5-5',

    // Explicit 5 aliases
    'opus5': 'claude-opus-5',
    'opus-5': 'claude-opus-5',
    'claude-opus-5': 'claude-opus-5',

    // Explicit 4.8 aliases
    'opus48': 'claude-opus-4-8',
    'opus-4-8': 'claude-opus-4-8',
    'claude-opus-4-8': 'claude-opus-4-8',

    'sonnet': 'claude-sonnet-5-6',
    'claude-sonnet': 'claude-sonnet-5-6',

    'sonnet56': 'claude-sonnet-5-6',
    'sonnet-5-6': 'claude-sonnet-5-6',
    'claude-sonnet-5-6': 'claude-sonnet-5-6',

    // Explicit Sonnet 5.5 aliases (legacy)
    'sonnet55': 'claude-sonnet-5-5',
    'sonnet-5-5': 'claude-sonnet-5-5',
    'claude-sonnet-5-5': 'claude-sonnet-5-5',

    'sonnet5': 'claude-sonnet-5',
    'sonnet-5': 'claude-sonnet-5',
    'claude-sonnet-5': 'claude-sonnet-5',

    // Explicit 4.7 aliases
    'opus47': 'claude-opus-4-7',
    'opus-4-7': 'claude-opus-4-7',
    'claude-opus-4-7': 'claude-opus-4-7',

    // Explicit 4.6 aliases
    'opus46': 'claude-opus-4-6',
    'opus-4-6': 'claude-opus-4-6',
    'claude-opus-4-6': 'claude-opus-4-6',

    'sonnet46': 'claude-sonnet-4-6',
    'sonnet-4-6': 'claude-sonnet-4-6',
    'claude-sonnet-4-6': 'claude-sonnet-4-6',

    // Explicit 4.5 aliases (for older Claude Code versions). Sonnet 4.5 is
    // deprecated; from its 2026-11-30 retirement it runs on Sonnet 5.5.
    'opus45': 'claude-opus-4-5-20251101',
    'opus-4-5': 'claude-opus-4-5-20251101',
    'claude-opus-4-5': 'claude-opus-4-5-20251101',

    'sonnet45': 'claude-sonnet-4-5-20250929',
    'sonnet-4-5': 'claude-sonnet-4-5-20250929',
    'claude-sonnet-4-5': 'claude-sonnet-4-5-20250929',

    // Haiku aliases: the plain alias points to the latest Haiku
    'haiku': 'claude-haiku-5-5',
    'claude-haiku': 'claude-haiku-5-5',

    'haiku55': 'claude-haiku-5-5',
    'haiku-5-5': 'claude-haiku-5-5',
    'claude-haiku-5-5': 'claude-haiku-5-5',

    'haiku45': 'claude-haiku-4-5-20251001',
    'haiku-4-5': 'claude-haiku-4-5-20251001',
    'claude-haiku-4-5': 'claude-haiku-4-5-20251001'
};
