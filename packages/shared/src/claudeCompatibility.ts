import { CLAUDE_RETAINED_MODELS, MODEL_INFO_MAP } from './modelDefinitions.js';
import { compareStableVersions, normalizeStableVersion } from './proprRelease.js';

/** The explicit Claude 5.6 IDs, including the dated and [1m] forms the CLI accepts. */
export function claude56MinimumVersion(model?: string): string | undefined {
    const id = model?.split(':').pop()?.trim().toLowerCase().replace(/\[1m\]$/, '').replace(/-\d{8}$/, '');
    return id === 'claude-opus-5-6' || id === 'claude-sonnet-5-6' ? MODEL_INFO_MAP[id]?.minAgentVersion : undefined;
}

/** An unparseable/custom/unreported version is unknown, not proof of support. */
export function meetsClaudeCliMinimum(version: string | null | undefined, minimum: string): boolean | undefined {
    const normalized = normalizeStableVersion(version);
    return normalized ? compareStableVersions(normalized, minimum) >= 0 : undefined;
}

/** The lowest known pin wins while a requested upgrade and its resolution disagree. */
export function configuredClaudeCliVersion(config: { cliVersionType?: string; cliVersion?: string; cliVersionResolved?: string }): string | undefined {
    const versions = [config.cliVersionResolved, config.cliVersionType === 'specific' ? config.cliVersion : undefined]
        .map(normalizeStableVersion).filter((version): version is string => !!version);
    return versions.sort(compareStableVersions)[0];
}

// Anthropic publishes a retirement date for each deprecated Claude model
// (https://docs.claude.com/en/docs/about-claude/model-deprecations). A
// deprecated model stays selectable until that date; from then on the API no
// longer serves it, so a Claude run launched with it uses the recommended
// replacement instead.
interface ClaudeModelRetirement {
    /** First UTC day the model is no longer served (YYYY-MM-DD). */
    retiresOn: string;
    successor: string;
}

const CLAUDE_MODEL_RETIREMENTS: Record<string, ClaudeModelRetirement> = {
    // Deprecated 2026-09-30, retired 2026-11-30; Anthropic recommends Sonnet 5.5.
    'claude-sonnet-4-5-20250929': { retiresOn: '2026-11-30', successor: 'claude-sonnet-5-5' },
    // Retires 2027-01-22; Anthropic recommends Opus 5.5.
    'claude-opus-4-5-20251101': { retiresOn: '2027-01-22', successor: 'claude-opus-5-5' },
};

function cleanClaudeModelId(id: string): string {
    const clean = id.trim().toLowerCase().replace(/^claude:/, '');
    if (CLAUDE_MODEL_RETIREMENTS[clean]) return clean;
    // The undated form (claude-sonnet-4-5) names the same snapshot.
    return Object.keys(CLAUDE_MODEL_RETIREMENTS).find(dated => dated.replace(/-\d{8}$/, '') === clean) ?? clean;
}

/** The retirement scheduled for a Claude model ID, dated or undated; undefined for active models. */
export function claudeModelRetirement(id: string): (ClaudeModelRetirement & { id: string }) | undefined {
    const clean = cleanClaudeModelId(id);
    const retirement = CLAUDE_MODEL_RETIREMENTS[clean];
    return retirement ? { id: clean, ...retirement } : undefined;
}

/** True once `now` is on or after the model's retirement date. */
export function isClaudeModelRetired(id: string, now: Date = new Date()): boolean {
    const retirement = claudeModelRetirement(id);
    return !!retirement && now.getTime() >= Date.parse(`${retirement.retiresOn}T00:00:00Z`);
}

/** The model a saved Claude ID runs on: its successor once retired, otherwise the ID unchanged. */
export function currentClaudeModel(id: string, now: Date = new Date()): string {
    return isClaudeModelRetired(id, now) ? claudeModelRetirement(id)!.successor : id;
}

/** The retained Claude model a GitHub label (with or without `llm-`) names once the model has left the selectable catalog. */
export function claudeRetainedModelForLabel(label: string): string | undefined {
    const githubLabel = `llm-${label.trim().toLowerCase().replace(/^llm-/, '')}`;
    return CLAUDE_RETAINED_MODELS.find(model => model.githubLabel === githubLabel)?.id;
}
