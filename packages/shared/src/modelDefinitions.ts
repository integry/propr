// Shared model definitions for AI agents
// This file provides a single source of truth for model information
// Both backend (packages/core) and frontend (propr-ui) import from this package

export type AgentType = 'claude' | 'codex' | 'antigravity' | 'opencode' | 'vibe' | 'pi' | 'grok' | 'dot';
export const AGENT_TYPES: AgentType[] = ['claude', 'codex', 'antigravity', 'opencode', 'vibe', 'pi', 'grok', 'dot'];
export const LOCAL_AGENT_TYPES = AGENT_TYPES.filter(type => type !== 'dot');

export interface ModelInfo {
  id: string;
  name: string;           // Human-readable name
  shortName: string;      // Human readable short name for PR titles
  shortAlias: string;     // Short alias like "opus55", "sonnet55", "haiku55"
  githubLabel: string;    // Format: llm-<agent-alias>-<model-alias>
  contextWindow: string;  // Display badge value (e.g., "200K", "1M")
  maxTokens: number;      // Numeric limit for calculations
  openRouterId: string;   // OpenRouter model ID for pricing lookups (e.g., "anthropic/claude-opus-4.5")
  minAgentVersion?: string; // Minimum agent CLI version that supports this model (e.g., "2.1.45")
  /**
   * Antigravity only: the pinned `agy` accepts `--effort` for this model. Set it
   * only when supported by provider documentation or signed-in `agy` evidence.
   * Without it, `agy --model <base>` uses the model's default level.
   */
  cliEffort?: boolean;
}

export interface AgentDisplayInfo {
  label: string;
  order: number;
}

// Claude models (default Claude model first, then newest first within each tier,
// then by capability: Fable > Opus > Sonnet > Haiku)
// Claude 5 and 4.8/4.7/4.6 models require newer Claude Code versions; 4.5 models work with older versions
export const CLAUDE_MODELS: ModelInfo[] = [
  // Claude Opus 5.6 - the default Claude model and the canonical "opus" alias target.
  // Claude Code 2.1.354 is the first release whose bundled catalog lists the 5.6
  // models; until it reaches npm `stable`, minAgentVersion records the pinned
  // 2.1.352, which receives the explicit model ID from ProPR.
  { id: 'claude-opus-5-6', name: 'Claude Opus 5.6', shortName: 'Claude Opus 5.6', shortAlias: 'opus56', githubLabel: 'llm-claude-opus56', contextWindow: '1M', maxTokens: 1000000, openRouterId: 'anthropic/claude-opus-5.6', minAgentVersion: '2.1.352' },
  // Claude Fable 5.2 - the canonical "fable" alias target (top tier, above Opus)
  { id: 'claude-fable-5-2', name: 'Claude Fable 5.2', shortName: 'Claude Fable 5.2', shortAlias: 'fable52', githubLabel: 'llm-claude-fable52', contextWindow: '1M', maxTokens: 1000000, openRouterId: 'anthropic/claude-fable-5.2', minAgentVersion: '2.1.321' },
  // Claude Sonnet 5.6 - the canonical "sonnet" alias target
  { id: 'claude-sonnet-5-6', name: 'Claude Sonnet 5.6', shortName: 'Claude Sonnet 5.6', shortAlias: 'sonnet56', githubLabel: 'llm-claude-sonnet56', contextWindow: '1M', maxTokens: 1000000, openRouterId: 'anthropic/claude-sonnet-5.6', minAgentVersion: '2.1.352' },
  // Claude Haiku 5.5 - the canonical "haiku" alias target
  { id: 'claude-haiku-5-5', name: 'Claude Haiku 5.5', shortName: 'Claude Haiku 5.5', shortAlias: 'haiku55', githubLabel: 'llm-claude-haiku55', contextWindow: '1M', maxTokens: 1000000, openRouterId: 'anthropic/claude-haiku-5.5', minAgentVersion: '2.1.293' },
  // Legacy Opus/Sonnet 5.5 releases (still served; superseded by the 5.6 models)
  { id: 'claude-opus-5-5', name: 'Claude Opus 5.5', shortName: 'Claude Opus 5.5', shortAlias: 'opus55', githubLabel: 'llm-claude-opus55', contextWindow: '1M', maxTokens: 1000000, openRouterId: 'anthropic/claude-opus-5.5', minAgentVersion: '2.1.280' },
  { id: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5', shortName: 'Claude Sonnet 5.5', shortAlias: 'sonnet55', githubLabel: 'llm-claude-sonnet55', contextWindow: '1M', maxTokens: 1000000, openRouterId: 'anthropic/claude-sonnet-5.5', minAgentVersion: '2.1.284' },
  // Legacy Fable releases (still served; superseded by Fable 5.2)
  { id: 'claude-fable-5-1', name: 'Claude Fable 5.1', shortName: 'Claude Fable 5.1', shortAlias: 'fable51', githubLabel: 'llm-claude-fable51', contextWindow: '1M', maxTokens: 1000000, openRouterId: 'anthropic/claude-fable-5.1', minAgentVersion: '2.1.257' },
  { id: 'claude-fable-5', name: 'Claude Fable 5', shortName: 'Claude Fable 5', shortAlias: 'fable5', githubLabel: 'llm-claude-fable5', contextWindow: '1M', maxTokens: 1000000, openRouterId: 'anthropic/claude-fable-5', minAgentVersion: '2.1.170' },
  // Claude 5 series
  { id: 'claude-opus-5', name: 'Claude Opus 5', shortName: 'Claude Opus 5', shortAlias: 'opus5', githubLabel: 'llm-claude-opus5', contextWindow: '1M', maxTokens: 1000000, openRouterId: 'anthropic/claude-opus-5', minAgentVersion: '2.1.219' },
  { id: 'claude-sonnet-5', name: 'Claude Sonnet 5', shortName: 'Claude Sonnet 5', shortAlias: 'sonnet5', githubLabel: 'llm-claude-sonnet5', contextWindow: '1M', maxTokens: 1000000, openRouterId: 'anthropic/claude-sonnet-5', minAgentVersion: '2.1.201' },
  // Claude 4.8 series
  { id: 'claude-opus-4-8', name: 'Claude Opus 4.8', shortName: 'Claude Opus 4.8', shortAlias: 'opus48', githubLabel: 'llm-claude-opus48', contextWindow: '1M', maxTokens: 1000000, openRouterId: 'anthropic/claude-opus-4.8' },
  // Claude 4.7 series
  { id: 'claude-opus-4-7', name: 'Claude Opus 4.7', shortName: 'Claude Opus 4.7', shortAlias: 'opus47', githubLabel: 'llm-claude-opus47', contextWindow: '1M', maxTokens: 1000000, openRouterId: 'anthropic/claude-opus-4.7' },
  // Claude 4.6 series (1M context for Opus/Sonnet)
  { id: 'claude-opus-4-6', name: 'Claude Opus 4.6', shortName: 'Claude Opus 4.6', shortAlias: 'opus46', githubLabel: 'llm-claude-opus46', contextWindow: '1M', maxTokens: 1000000, openRouterId: 'anthropic/claude-opus-4.6', minAgentVersion: '2.1.50' },
  { id: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6', shortName: 'Claude Sonnet 4.6', shortAlias: 'sonnet46', githubLabel: 'llm-claude-sonnet46', contextWindow: '1M', maxTokens: 1000000, openRouterId: 'anthropic/claude-sonnet-4.6', minAgentVersion: '2.1.45' },
  // Claude 4.5 series (200K context, works with all Claude Code versions).
  // Opus 4.5 is deprecated: Anthropic retires it on 2027-01-22, after which
  // Claude runs launched with it use Opus 5.5 (see claudeCompatibility.ts).
  { id: 'claude-opus-4-5-20251101', name: 'Claude Opus 4.5', shortName: 'Claude Opus 4.5', shortAlias: 'opus45', githubLabel: 'llm-claude-opus45', contextWindow: '200K', maxTokens: 200000, openRouterId: 'anthropic/claude-opus-4.5' },
  { id: 'claude-haiku-4-5-20251001', name: 'Claude Haiku 4.5', shortName: 'Claude Haiku 4.5', shortAlias: 'haiku45', githubLabel: 'llm-claude-haiku45', contextWindow: '200K', maxTokens: 200000, openRouterId: 'anthropic/claude-haiku-4.5' },
];

// Retired Claude models left out of the selectable catalog. Saved IDs, aliases
// and labels still resolve, and runs use the successor (claudeCompatibility.ts).
export const CLAUDE_RETAINED_MODELS: ModelInfo[] = [
  // Retired 2026-11-30; runs use Sonnet 5.5.
  { id: 'claude-sonnet-4-5-20250929', name: 'Claude Sonnet 4.5', shortName: 'Claude Sonnet 4.5', shortAlias: 'sonnet45', githubLabel: 'llm-claude-sonnet45', contextWindow: '200K', maxTokens: 200000, openRouterId: 'anthropic/claude-sonnet-4.5' },
];

// Codex (OpenAI) models - availability depends on account type (ChatGPT login vs API key)
// Recommended: gpt-6.3-astra (default), gpt-6.2-sol (balanced), gpt-6.1-terra (lower cost), gpt-6-luna (fast/low-cost)
// GPT-6.3 Astra is in the Codex CLI 0.177.0 bundled catalog. GPT-6.2 Astra and
// Sol are in the 0.170.0 catalog and also run on 0.169.0, which lacks them,
// because signed-in accounts take the model list from the server (live run, #3679).
export const CODEX_MODELS: ModelInfo[] = [
  { id: 'gpt-6.3-astra', name: 'GPT-6.3 Astra', shortName: 'GPT-6.3 Astra', shortAlias: 'astra', githubLabel: 'llm-codex-astra', contextWindow: '1.05M', maxTokens: 1050000, openRouterId: 'openai/gpt-6.3-astra', minAgentVersion: '0.177.0' },
  { id: 'gpt-6.2-sol', name: 'GPT-6.2 Sol', shortName: 'GPT-6.2 Sol', shortAlias: 'gpt62-sol', githubLabel: 'llm-codex-gpt62-sol', contextWindow: '1.05M', maxTokens: 1050000, openRouterId: 'openai/gpt-6.2-sol', minAgentVersion: '0.169.0' },
  { id: 'gpt-6.1-terra', name: 'GPT-6.1 Terra', shortName: 'GPT-6.1 Terra', shortAlias: 'gpt61-terra', githubLabel: 'llm-codex-gpt61-terra', contextWindow: '1.05M', maxTokens: 1050000, openRouterId: 'openai/gpt-6.1-terra', minAgentVersion: '0.165.0' },
  { id: 'gpt-6-luna', name: 'GPT-6 Luna', shortName: 'GPT-6 Luna', shortAlias: 'gpt6-luna', githubLabel: 'llm-codex-gpt6-luna', contextWindow: '1.05M', maxTokens: 1050000, openRouterId: 'openai/gpt-6-luna', minAgentVersion: '0.155.0' },
  // Legacy Opus/Sonnet 5.5 (still served; superseded by the 5.6 models) stay selectable
  { id: 'pi-anthropic/claude-opus-5-5', name: 'Pi Claude Opus 5.5', shortName: 'Claude Opus 5.5', shortAlias: 'opus55', githubLabel: 'llm-pi-opus55', contextWindow: '1M', maxTokens: 1000000, openRouterId: 'anthropic/claude-opus-5.5' },
  { id: 'pi-anthropic/claude-sonnet-5-5', name: 'Pi Claude Sonnet 5.5', shortName: 'Claude Sonnet 5.5', shortAlias: 'sonnet55', githubLabel: 'llm-pi-sonnet55', contextWindow: '1M', maxTokens: 1000000, openRouterId: 'anthropic/claude-sonnet-5.5' },
  // Superseded by GPT-6.3 Astra; a legacy entry that stays selectable
  { id: 'gpt-6.2-astra', name: 'GPT-6.2 Astra', shortName: 'GPT-6.2 Astra', shortAlias: 'gpt62-astra', githubLabel: 'llm-codex-gpt62-astra', contextWindow: '1.05M', maxTokens: 1050000, openRouterId: 'openai/gpt-6.2-astra', minAgentVersion: '0.169.0' },
  // Superseded by GPT-6.2 Astra and GPT-6.2 Sol; legacy entries that stay selectable
  { id: 'gpt-6-astra', name: 'GPT-6 Astra', shortName: 'GPT-6 Astra', shortAlias: 'gpt6-astra', githubLabel: 'llm-codex-gpt6-astra', contextWindow: '1.05M', maxTokens: 1050000, openRouterId: 'openai/gpt-6-astra', minAgentVersion: '0.153.1' },
  { id: 'gpt-6.1-sol', name: 'GPT-6.1 Sol', shortName: 'GPT-6.1 Sol', shortAlias: 'gpt61-sol', githubLabel: 'llm-codex-gpt61-sol', contextWindow: '1.05M', maxTokens: 1050000, openRouterId: 'openai/gpt-6.1-sol', minAgentVersion: '0.153.0' },
  { id: 'gpt-6-sol', name: 'GPT-6 Sol', shortName: 'GPT-6 Sol', shortAlias: 'gpt6-sol', githubLabel: 'llm-codex-gpt6-sol', contextWindow: '1.05M', maxTokens: 1050000, openRouterId: 'openai/gpt-6-sol', minAgentVersion: '0.155.0' },
  { id: 'gpt-5.6-sol', name: 'GPT-5.6 Sol', shortName: 'GPT-5.6 Sol', shortAlias: 'gpt56-sol', githubLabel: 'llm-codex-gpt56-sol', contextWindow: '1.05M', maxTokens: 1050000, openRouterId: 'openai/gpt-5.6-sol', minAgentVersion: '0.144.0' },
  { id: 'gpt-5.6-terra', name: 'GPT-5.6 Terra', shortName: 'GPT-5.6 Terra', shortAlias: 'gpt56-terra', githubLabel: 'llm-codex-gpt56-terra', contextWindow: '1.05M', maxTokens: 1050000, openRouterId: 'openai/gpt-5.6-terra', minAgentVersion: '0.144.0' },
  { id: 'gpt-5.6-luna', name: 'GPT-5.6 Luna', shortName: 'GPT-5.6 Luna', shortAlias: 'gpt56-luna', githubLabel: 'llm-codex-gpt56-luna', contextWindow: '1.05M', maxTokens: 1050000, openRouterId: 'openai/gpt-5.6-luna', minAgentVersion: '0.144.0' },
  { id: 'gpt-5.5', name: 'GPT-5.5', shortName: 'GPT-5.5', shortAlias: 'gpt55', githubLabel: 'llm-codex-gpt55', contextWindow: '1M', maxTokens: 1050000, openRouterId: 'openai/gpt-5.5' },
  { id: 'gpt-5.5-pro', name: 'GPT-5.5 Pro', shortName: 'GPT-5.5 Pro', shortAlias: 'gpt55-pro', githubLabel: 'llm-codex-gpt55-pro', contextWindow: '1M', maxTokens: 1050000, openRouterId: 'openai/gpt-5.5-pro' },
  { id: 'gpt-5.4', name: 'GPT-5.4', shortName: 'GPT-5.4', shortAlias: 'gpt54', githubLabel: 'llm-codex-gpt54', contextWindow: '1M', maxTokens: 1050000, openRouterId: 'openai/gpt-5.4' },
  { id: 'gpt-5.4-pro', name: 'GPT-5.4 Pro', shortName: 'GPT-5.4 Pro', shortAlias: 'gpt54-pro', githubLabel: 'llm-codex-gpt54-pro', contextWindow: '1M', maxTokens: 1050000, openRouterId: 'openai/gpt-5.4-pro' },
  { id: 'gpt-5.4-mini', name: 'GPT-5.4 Mini', shortName: 'GPT-5.4 Mini', shortAlias: 'gpt54-mini', githubLabel: 'llm-codex-gpt54-mini', contextWindow: '400K', maxTokens: 400000, openRouterId: 'openai/gpt-5.4-mini' },
  { id: 'gpt-5.4-nano', name: 'GPT-5.4 Nano', shortName: 'GPT-5.4 Nano', shortAlias: 'gpt54-nano', githubLabel: 'llm-codex-gpt54-nano', contextWindow: '400K', maxTokens: 400000, openRouterId: 'openai/gpt-5.4-nano' },
  { id: 'gpt-5.3-codex', name: 'GPT-5.3 Codex', shortName: 'GPT-5.3 Codex', shortAlias: 'gpt53-codex', githubLabel: 'llm-codex-gpt53-codex', contextWindow: '400K', maxTokens: 400000, openRouterId: 'openai/gpt-5.3-codex' },
  { id: 'gpt-5.3-codex-spark', name: 'GPT-5.3 Codex Spark', shortName: 'Codex Spark', shortAlias: 'codex-spark', githubLabel: 'llm-codex-spark', contextWindow: '400K', maxTokens: 400000, openRouterId: 'openai/gpt-5.3-codex-spark' },
  { id: 'gpt-5.2', name: 'GPT-5.2', shortName: 'GPT-5.2', shortAlias: 'gpt52', githubLabel: 'llm-codex-gpt52', contextWindow: '400K', maxTokens: 400000, openRouterId: 'openai/gpt-5.2' },
  { id: 'gpt-5-mini', name: 'GPT-5 Mini', shortName: 'GPT-5 Mini', shortAlias: 'gpt5-mini', githubLabel: 'llm-codex-gpt5-mini', contextWindow: '400K', maxTokens: 400000, openRouterId: 'openai/gpt-5-mini' },
  { id: 'gpt-5-nano', name: 'GPT-5 Nano', shortName: 'GPT-5 Nano', shortAlias: 'gpt5-nano', githubLabel: 'llm-codex-gpt5-nano', contextWindow: '400K', maxTokens: 400000, openRouterId: 'openai/gpt-5-nano' },
];

// Antigravity models. Antigravity can route to multiple model families, so
// these IDs are intentionally namespaced instead of treating every model as a
// Google/Gemini model.
// agy decides per model from the signed-in
// account's model list whether `--effort` is accepted, so it cannot be checked
// offline. It rejects `--model gemini-3.8-flash --effort medium` with
// "--effort is not supported for model", and accepts every base model without
// `--effort`. Without `--effort`, agy runs a non-default model family at
// that family's server-configured default effort (before 1.5.31: `medium`).
// Last checked signed in on agy 1.5.32; the 1.6.1 pin was checked offline only.
export const ANTIGRAVITY_MODELS: ModelInfo[] = [
  // Gemini 4 Hydrogen ships in Antigravity CLI 1.5.8 as gemini-4-hydrogen-{low,medium,high,xhigh}.
  { id: 'antigravity-gemini-4-hydrogen', name: 'Antigravity Gemini 4 Hydrogen', shortName: 'Gemini 4 Hydrogen', shortAlias: 'hydrogen', githubLabel: 'llm-antigravity-hydrogen', contextWindow: '1M', maxTokens: 1000000, openRouterId: 'google/gemini-4-hydrogen', minAgentVersion: '1.5.8' },
  // Gemini 4 Neon ships in Antigravity CLI 1.5.12 as gemini-4-neon-{low,medium,high,xhigh};
  // `agy login` Google AI Pro accounts list it in /model.
  { id: 'antigravity-gemini-4-neon', name: 'Antigravity Gemini 4 Neon', shortName: 'Gemini 4 Neon', shortAlias: 'neon', githubLabel: 'llm-antigravity-neon', contextWindow: '1M', maxTokens: 1000000, openRouterId: 'google/gemini-4-neon', minAgentVersion: '1.5.12' },
  // Gemini 4 Carbon ships in Antigravity CLI 1.5.8 as gemini-4-carbon-{low,medium,high};
  // `agy login` lists it for Google AI Ultra subscribers only.
  { id: 'antigravity-gemini-4-carbon', name: 'Antigravity Gemini 4 Carbon', shortName: 'Gemini 4 Carbon', shortAlias: 'carbon', githubLabel: 'llm-antigravity-carbon', contextWindow: '1M', maxTokens: 1000000, openRouterId: 'google/gemini-4-carbon', minAgentVersion: '1.5.8' },
  // Antigravity's documented CLI contract (not the Gemini API's 1M ceiling):
  // https://antigravity.google/docs/models/#gemini-helium
  { id: 'antigravity-gemini-helium', name: 'Antigravity Gemini Helium', shortName: 'Gemini Helium', shortAlias: 'helium', githubLabel: 'llm-antigravity-helium', contextWindow: '512K', maxTokens: 512000, openRouterId: 'google/gemini-helium', minAgentVersion: '1.6.1', cliEffort: true },
  { id: 'antigravity-claude-sonnet-5.5', name: 'Antigravity Claude Sonnet 5.5', shortName: 'Claude Sonnet 5.5', shortAlias: 'sonnet55', githubLabel: 'llm-antigravity-sonnet55', contextWindow: '1M', maxTokens: 1000000, openRouterId: 'anthropic/claude-sonnet-5.5' },
  { id: 'antigravity-claude-opus-5.5', name: 'Antigravity Claude Opus 5.5', shortName: 'Claude Opus 5.5', shortAlias: 'opus55', githubLabel: 'llm-antigravity-opus55', contextWindow: '1M', maxTokens: 1000000, openRouterId: 'anthropic/claude-opus-5.5' },
  { id: 'antigravity-gpt-oss-120b', name: 'Antigravity GPT-OSS 120B', shortName: 'GPT-OSS 120B', shortAlias: 'gpt-oss-120b', githubLabel: 'llm-antigravity-gpt-oss-120b', contextWindow: '1M', maxTokens: 1000000, openRouterId: 'openai/gpt-oss-120b' },
];

// Retired models the pinned Antigravity CLI no longer serves. Saved references
// resolve through compatibility routes; metadata identifies historical runs.
export const ANTIGRAVITY_RETAINED_MODELS: ModelInfo[] = [
  // Discontinued; signed-in agy 1.5.32 rejects gemini-3.8-flash-* selections.
  { id: 'antigravity-gemini-3.8-flash', name: 'Antigravity Gemini 3.8 Flash', shortName: 'Gemini 3.8 Flash', shortAlias: 'flash38', githubLabel: 'llm-antigravity-flash38', contextWindow: '1M', maxTokens: 1000000, openRouterId: 'google/gemini-3.8-flash', minAgentVersion: '1.1.25' },
  { id: 'antigravity-gemini-4-argon', name: 'Antigravity Gemini 4 Argon', shortName: 'Gemini 4 Argon', shortAlias: 'argon', githubLabel: 'llm-antigravity-argon', contextWindow: '1M', maxTokens: 1000000, openRouterId: 'google/gemini-4-argon', minAgentVersion: '1.4.0' },
  { id: 'antigravity-gemini-3.7-flash', name: 'Antigravity Gemini 3.7 Flash', shortName: 'Gemini 3.7 Flash', shortAlias: 'flash37', githubLabel: 'llm-antigravity-flash37', contextWindow: '1M', maxTokens: 1000000, openRouterId: 'google/gemini-3.7-flash', minAgentVersion: '1.1.12' },
  { id: 'antigravity-gemini-3.6-flash', name: 'Antigravity Gemini 3.6 Flash', shortName: 'Gemini 3.6 Flash', shortAlias: 'flash36', githubLabel: 'llm-antigravity-flash36', contextWindow: '1M', maxTokens: 1000000, openRouterId: 'google/gemini-3.6-flash' },
];


// OpenCode built-in free models. IDs are namespaced for ProPR and converted
// back to OpenCode's provider/model syntax at CLI execution time.
// These are available from `opencode models` without provider login.
// The default CLI pin is 2.6.6; the live check is historical.
// `opencode models` and live runs used OpenCode CLI 1.19.6 (2026-11-17).
// Also checked against the OpenCode Zen `/models` list on 2026-11-18
// (11 free models; Inkling 2 Small Free is geo-blocked here and left out, and
// GLM 5.3 Flash Free is no longer served). OpenCode rotates these server-side; retired IDs route to a
// current model through openCodeCompatibility.ts.
export const OPENCODE_MODELS: ModelInfo[] = [
  { id: 'opencode-big-pickle', name: 'Big Pickle', shortName: 'Big Pickle', shortAlias: 'big-pickle', githubLabel: 'llm-opencode-big-pickle', contextWindow: '200K', maxTokens: 200000, openRouterId: 'opencode/big-pickle' },
  { id: 'opencode-deepseek-v4.1-flash-free', name: 'DeepSeek V4.1 Flash Free', shortName: 'DeepSeek V4.1 Flash Free', shortAlias: 'deepseek-v41-flash-free', githubLabel: 'llm-opencode-deepseek-v41-flash-free', contextWindow: '200K', maxTokens: 200000, openRouterId: 'deepseek/deepseek-v4.1-flash' },
  { id: 'opencode-flint-v1.1-free', name: 'Flint 1.1 Free', shortName: 'Flint 1.1 Free', shortAlias: 'flint11-free', githubLabel: 'llm-opencode-flint11-free', contextWindow: '262K', maxTokens: 262144, openRouterId: 'recursive/flint-v1.1:free' },
  { id: 'opencode-hy4-flash-free', name: 'Hy4 Flash Free', shortName: 'Hy4 Flash Free', shortAlias: 'hy4-flash-free', githubLabel: 'llm-opencode-hy4-flash-free', contextWindow: '1M', maxTokens: 1048576, openRouterId: 'tencent/hy4-flash' },
  { id: 'opencode-iceman-free', name: 'Iceman Free', shortName: 'Iceman Free', shortAlias: 'iceman-free', githubLabel: 'llm-opencode-iceman-free', contextWindow: '262K', maxTokens: 262144, openRouterId: 'opencode/iceman-free' },
  { id: 'opencode-mimo-v2.6-flash-free', name: 'MiMo V2.6 Flash Free', shortName: 'MiMo V2.6 Flash Free', shortAlias: 'mimo-v26-flash-free', githubLabel: 'llm-opencode-mimo-v26-flash-free', contextWindow: '200K', maxTokens: 200000, openRouterId: 'xiaomi/mimo-v2.6-flash' },
  { id: 'opencode-nemotron-3.5-lightning-free', name: 'Nemotron 3.5 Lightning Free', shortName: 'Nemotron 3.5 Lightning Free', shortAlias: 'nemotron35-lightning-free', githubLabel: 'llm-opencode-nemotron35-lightning-free', contextWindow: '262K', maxTokens: 262144, openRouterId: 'nvidia/nemotron-3.5-lightning:free' },
  { id: 'opencode-nemotron-3.5-super-vl-free', name: 'Nemotron 3.5 Super VL Free', shortName: 'Nemotron 3.5 Super VL Free', shortAlias: 'nemotron35-super-vl-free', githubLabel: 'llm-opencode-nemotron35-super-vl-free', contextWindow: '1M', maxTokens: 1048576, openRouterId: 'nvidia/nemotron-3.5-super-vl:free' },
];

// Mistral Vibe coding models
// Mistral deprecated GLM 5.2 in favor of 5.3. Keep this route independent
// of the rolling glm alias so saved selections stay on their successor.
export function currentVibeModel(id: string): string {
  return /^(?:zai-glm-5-2|glm-5-2|(?:llm-vibe-|vibe-)?glm52)$/i.test(id) ? 'zai-glm-5-3' : id;
}

// GLM presets are supplied at runtime; Medium remains the default.
export const VIBE_MODELS: ModelInfo[] = [
  { id: 'mistral-medium-3.5', name: 'Mistral Medium 3.5', shortName: 'Mistral Medium', shortAlias: 'mistral', githubLabel: 'llm-vibe-mistral', contextWindow: '256K', maxTokens: 256000, openRouterId: 'mistralai/mistral-medium-3-5' },
  { id: 'zai-glm-5-4', name: 'GLM 5.4', shortName: 'GLM 5.4', shortAlias: 'glm', githubLabel: 'llm-vibe-glm', contextWindow: '1M', maxTokens: 1000000, openRouterId: 'z-ai/glm-5.4', minAgentVersion: '2.25.8' },
  // Legacy model, still available through its explicit alias.
  { id: 'zai-glm-5-3', name: 'GLM 5.3', shortName: 'GLM 5.3', shortAlias: 'glm53', githubLabel: 'llm-vibe-glm53', contextWindow: '1M', maxTokens: 1000000, openRouterId: 'z-ai/glm-5.3', minAgentVersion: '2.25.8' },
];

// Pi coding agent models. ProPR IDs are `pi-<provider>/<model>` and run as
// `pi --model <provider>/<model>`; any provider/model Pi knows can be added to
// an agent's supportedModels the same way. Defaults use providers on Pi's
// egress allowlist, checked against the Pi 1.11.0 bundled catalog (2026-12-22).
export const PI_MODELS: ModelInfo[] = [
  // Claude Opus/Sonnet 5.6 first appear in the Pi 1.11.0 (pi-ai 1.11.0) `anthropic` catalog.
  { id: 'pi-anthropic/claude-opus-5-6', name: 'Pi Claude Opus 5.6', shortName: 'Claude Opus 5.6', shortAlias: 'opus56', githubLabel: 'llm-pi-opus56', contextWindow: '1M', maxTokens: 1000000, openRouterId: 'anthropic/claude-opus-5.6', minAgentVersion: '1.11.0' },
  { id: 'pi-anthropic/claude-sonnet-5-6', name: 'Pi Claude Sonnet 5.6', shortName: 'Claude Sonnet 5.6', shortAlias: 'sonnet56', githubLabel: 'llm-pi-sonnet56', contextWindow: '1M', maxTokens: 1000000, openRouterId: 'anthropic/claude-sonnet-5.6', minAgentVersion: '1.11.0' },
  // GPT-6.3 Astra rejects the `off` and `minimal` thinking levels; Pi runs send `low` instead (piModelIds.ts).
  { id: 'pi-openai-codex/gpt-6.3-astra', name: 'Pi GPT-6.3 Astra', shortName: 'GPT-6.3 Astra', shortAlias: 'astra', githubLabel: 'llm-pi-astra', contextWindow: '1.05M', maxTokens: 1050000, openRouterId: 'openai/gpt-6.3-astra' },
  { id: 'pi-google/gemini-4-argon', name: 'Pi Gemini 4 Argon', shortName: 'Gemini 4 Argon', shortAlias: 'argon', githubLabel: 'llm-pi-argon', contextWindow: '1M', maxTokens: 1000000, openRouterId: 'google/gemini-4-argon' },
  // Replaces Devstral 2, which Mistral retired; saved Devstral 2 IDs and the
  // `llm-pi-devstral2` label run on it (piCompatibility.ts).
  { id: 'pi-openrouter/mistralai/mistral-medium-3-5', name: 'Pi Mistral Medium 3.5 (OpenRouter)', shortName: 'Mistral Medium 3.5', shortAlias: 'mistral-medium35', githubLabel: 'llm-pi-mistral-medium35', contextWindow: '262K', maxTokens: 262144, openRouterId: 'mistralai/mistral-medium-3-5' },
  // Legacy Opus/Sonnet 5.5 (still served; superseded by the 5.6 models) stay selectable
  { id: 'pi-anthropic/claude-opus-5-5', name: 'Pi Claude Opus 5.5', shortName: 'Claude Opus 5.5', shortAlias: 'opus55', githubLabel: 'llm-pi-opus55', contextWindow: '1M', maxTokens: 1000000, openRouterId: 'anthropic/claude-opus-5.5' },
  { id: 'pi-anthropic/claude-sonnet-5-5', name: 'Pi Claude Sonnet 5.5', shortName: 'Claude Sonnet 5.5', shortAlias: 'sonnet55', githubLabel: 'llm-pi-sonnet55', contextWindow: '1M', maxTokens: 1000000, openRouterId: 'anthropic/claude-sonnet-5.5' },
  // Superseded by GPT-6.3 Astra; a legacy entry that stays selectable
  { id: 'pi-openai-codex/gpt-6.2-astra', name: 'Pi GPT-6.2 Astra', shortName: 'GPT-6.2 Astra', shortAlias: 'gpt62-astra', githubLabel: 'llm-pi-gpt62-astra', contextWindow: '1.05M', maxTokens: 1050000, openRouterId: 'openai/gpt-6.2-astra' },
];

export const GROK_MODELS: ModelInfo[] = ['4.7', '4.7-high', '4.6', '4.5'].map(version => {
  const id = `grok-${version}`;
  const name = `Grok ${version.replace('-high', ' High')}`;
  const shortAlias = version.replace(/[.-]/g, '');
  return { id, name, shortName: name, shortAlias, githubLabel: `llm-grok-${shortAlias}`,
    contextWindow: '500K', maxTokens: 500000, openRouterId: `x-ai/${id}` };
});

// Dot's model id is distinct from the Codex CLI route. A worker selects the
// actual OpenAI model; no provider pricing or CLI version is implied here.
export const DOT_MODEL_ID = 'dot-gpt-6.3-astra';
export const DOT_MODELS: ModelInfo[] = [
  { id: DOT_MODEL_ID, name: 'GPT-6.3 Astra (Dot)', shortName: 'Astra (Dot)', shortAlias: 'astra', githubLabel: 'llm-dot-astra', contextWindow: '', maxTokens: 0, openRouterId: '' },
];

// All models combined
export const ALL_MODELS: ModelInfo[] = [...CLAUDE_MODELS, ...CODEX_MODELS, ...ANTIGRAVITY_MODELS, ...OPENCODE_MODELS, ...VIBE_MODELS, ...PI_MODELS, ...GROK_MODELS, ...DOT_MODELS];

// Map of agent types to their models
export const AGENT_MODELS: Record<AgentType, ModelInfo[]> = {
  claude: CLAUDE_MODELS,
  codex: CODEX_MODELS,
  antigravity: ANTIGRAVITY_MODELS,
  opencode: OPENCODE_MODELS,
  vibe: VIBE_MODELS,
  grok: GROK_MODELS,
  pi: PI_MODELS,
  dot: DOT_MODELS,
};

export const AGENT_DISPLAY: Record<AgentType, AgentDisplayInfo> = {
  claude: { label: 'Claude', order: 10 },
  antigravity: { label: 'Antigravity', order: 20 },
  codex: { label: 'Codex (OpenAI)', order: 30 },
  opencode: { label: 'OpenCode', order: 40 },
  vibe: { label: 'Vibe', order: 50 },
  grok: { label: 'Grok', order: 70 },
  pi: { label: 'Pi', order: 60 },
  dot: { label: 'Dot', order: 80 },
};

export const AGENT_DISPLAY_ORDER: AgentType[] = (Object.keys(AGENT_DISPLAY) as AgentType[])
  .sort((a, b) => AGENT_DISPLAY[a].order - AGENT_DISPLAY[b].order);

// Lookup map for all models by ID
export const MODEL_INFO_MAP: Record<string, ModelInfo> = {};
[...ALL_MODELS, ...CLAUDE_RETAINED_MODELS].forEach(m => {
  MODEL_INFO_MAP[m.id] = m;
});

// Generate MODEL_SHORT_NAMES from MODEL_INFO_MAP for backwards compatibility
export const MODEL_SHORT_NAMES: Record<string, string> = {};
[...ALL_MODELS, ...CLAUDE_RETAINED_MODELS].forEach(m => {
  MODEL_SHORT_NAMES[m.id] = m.shortName;
});

// Agent default configurations
export const AGENT_DEFAULTS: Record<AgentType, {
  dockerImage: string;
  configPath: string;
  defaultModels: string[];
  defaultAlias: string;
  npmPackage: string;
  defaultCliVersion: string;
}> = {
  claude: {
    dockerImage: 'propr/agent:latest',
    configPath: '~/.claude',
    defaultModels: CLAUDE_MODELS.map(m => m.id),
    defaultAlias: 'claude',
    npmPackage: '@anthropic-ai/claude-code',
    defaultCliVersion: '2.1.352'
  },
  codex: {
    dockerImage: 'propr/agent:latest',
    configPath: '~/.codex',
    defaultModels: CODEX_MODELS.map(m => m.id),
    defaultAlias: 'codex',
    npmPackage: '@openai/codex',
    defaultCliVersion: '0.179.0'
  },
  antigravity: {
    dockerImage: 'propr/agent:latest',
    configPath: '~/.gemini',
    defaultModels: ANTIGRAVITY_MODELS.map(m => m.id),
    defaultAlias: 'antigravity',
    npmPackage: 'https://antigravity.google/cli/install.sh',
    defaultCliVersion: '1.6.1'
  },
  opencode: {
    dockerImage: 'propr/agent:latest',
    configPath: '~/.config/opencode',
    defaultModels: OPENCODE_MODELS.map(m => m.id),
    defaultAlias: 'opencode',
    npmPackage: '@opencode/cli',
    defaultCliVersion: '2.6.6'
  },
  vibe: {
    dockerImage: 'propr/agent:latest',
    configPath: '~/.vibe',
    defaultModels: VIBE_MODELS.map(m => m.id),
    defaultAlias: 'vibe',
    npmPackage: 'mistral-vibe',
    defaultCliVersion: '3.2.7'
  },
  dot: { dockerImage: '', configPath: '', defaultModels: [DOT_MODEL_ID], defaultAlias: 'dot', npmPackage: '', defaultCliVersion: '' },
  grok: {
    dockerImage: 'propr/agent:latest', configPath: '~/.grok',
    defaultModels: GROK_MODELS.map(m => m.id), defaultAlias: 'grok',
    npmPackage: 'https://x.ai/cli/unified/install.sh', defaultCliVersion: '2.0.25'
  },
  pi: {
    dockerImage: 'propr/agent:latest',
    configPath: '~/.pi/agent',
    defaultModels: PI_MODELS.map(m => m.id),
    defaultAlias: 'pi',
    npmPackage: '@earendil-works/pi-coding-agent',
    defaultCliVersion: '1.11.0'
  }
};

// Badge colors for each agent type (for UI)
export const typeBadgeColors: Record<AgentType, string> = {
  claude: 'bg-orange-100 text-orange-800 border-orange-300',
  codex: 'bg-green-100 text-green-800 border-green-300',
  antigravity: 'bg-violet-100 text-violet-800 border-violet-300',
  opencode: 'bg-cyan-100 text-cyan-800 border-cyan-300',
  vibe: 'bg-red-100 text-red-700 border-red-400',  // Mistral Vibe brand orange-red (#FA500F)
  grok: 'bg-neutral-100 text-neutral-800 border-neutral-300',
  dot: 'bg-blue-100 text-blue-800 border-blue-300',
  pi: 'bg-slate-100 text-slate-800 border-slate-300'
};
