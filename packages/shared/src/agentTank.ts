/**
 * Agent Tank integration modes.
 *
 * `disabled` - no usage tracking at all (the default; nothing is contacted).
 * `bundled`  - ProPR runs the Agent Tank CLI inside the unified agent image.
 * `external` - ProPR talks HTTP to an Agent Tank instance the operator runs.
 */
export const AGENT_TANK_MODES = ['disabled', 'bundled', 'external'] as const;
export type AgentTankMode = typeof AGENT_TANK_MODES[number];

export const DEFAULT_AGENT_TANK_MODE: AgentTankMode = 'disabled';

export const AGENT_TANK_ORIGIN_MAX_LENGTH = 2048;
export const AGENT_TANK_ORIGIN_ERROR = 'Use an HTTP(S) origin without credentials, path, query or fragment';

/** Validate the existing provider-origin format without contacting the service. */
export function isAgentTankOrigin(value: unknown): boolean {
  if (typeof value !== 'string' || value.length > AGENT_TANK_ORIGIN_MAX_LENGTH) return false;
  try {
    const url = new URL(value);
    return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password
      && !url.search && !url.hash && url.pathname === '/';
  } catch {
    return false;
  }
}

/**
 * Coerce an unknown persisted/requested value into a valid mode.
 *
 * This is deliberately total (never throws): it is called on the read path for
 * configuration that may predate this feature, and a corrupt value must degrade
 * to "off" rather than break settings loading for the whole installation.
 */
export function normalizeAgentTankMode(value: unknown): AgentTankMode {
  return typeof value === 'string' && (AGENT_TANK_MODES as readonly string[]).includes(value)
    ? value as AgentTankMode
    : DEFAULT_AGENT_TANK_MODE;
}

/** True when `value` is already one of the three modes. */
export function isAgentTankMode(value: unknown): value is AgentTankMode {
  return typeof value === 'string' && (AGENT_TANK_MODES as readonly string[]).includes(value);
}

/**
 * Migrate the pre-mode persisted shape. Historically the only two states were
 * "off" and "talk HTTP to a host install", so a legacy `enabled: true` means
 * `external` and never `bundled` - we must not silently change what an existing
 * installation is pointed at.
 */
export function agentTankModeFromLegacyEnabled(enabled: unknown): AgentTankMode {
  return enabled === true ? 'external' : 'disabled';
}

/**
 * Build the body for `POST /api/config/agent-tank`.
 *
 * `enabled` travels next to `mode` on purpose. A backend that predates
 * integration modes reads only `{ enabled, url }`, so a mode-only body makes it
 * persist `enabled: false` and still answer `{ success: true }`: tracking is
 * switched off while the client reports the mode the operator picked. Current
 * backends treat `mode` as authoritative and ignore `enabled`, so one body is
 * correct against both.
 *
 * `bundled` has no legacy equivalent at all - callers must refuse it against a
 * pre-mode backend (see `supportsAgentTankModes`) instead of sending a body
 * that backend would reinterpret as "external, at whatever URL is saved".
 */
export function buildAgentTankSettingsRequest(
  mode: AgentTankMode,
  url?: string
): { mode: AgentTankMode; enabled: boolean; url?: string } {
  const enabled = mode !== 'disabled';
  return url === undefined ? { mode, enabled } : { mode, enabled, url };
}

/**
 * Whether the backend that produced this `/api/config/agent-tank` (or
 * `/detect`) response understands integration modes. A pre-mode backend answers
 * with no `mode` key at all, and cannot honor a `bundled` request.
 */
export function supportsAgentTankModes(response: unknown): boolean {
  return !!response
    && typeof response === 'object'
    && isAgentTankMode((response as { mode?: unknown }).mode);
}

/**
 * Shown instead of reporting a successful change when the operator asks for a
 * mode the connected backend cannot express.
 */
export const AGENT_TANK_LEGACY_BACKEND_MESSAGE =
  'This ProPR backend is too old to support bundled Agent Tank mode. '
  + 'Upgrade the backend, or choose external mode.';

/** One rate-limit window in Agent Tank 0.10's canonical provider shape. */
export interface AgentTankUsageWindow {
    /** `session`, `five_hour` or `weekly` upstream; kept open for new cycles. */
    type: string;
    label: string;
    /** Model or model group the window is specific to; null for all models. */
    model: string | null;
    used_percent: number | null;
    remaining_percent: number | null;
    resets_at: string | null;
    resets_in_seconds: number | null;
    /** Stable key for the history series; part of ProPR’s normalized projection. */
    metricKey?: string;
    /** A legacy text countdown, kept separate from scheduler reset evidence. */
    displayResetInSeconds?: number;
    /** Whether a model session cycle came from the provider, not a series-key fallback. */
    modelSessionCycleReported?: boolean;
}

/**
 * A legacy provider may expose only compact reset text. Read the entire
 * duration (such as "3d 4h" or "1m5s"), not incidental numbers in error copy.
 * The result is relative to the provider's original capture time.
 */
export function parseAgentTankResetCountdown(value: unknown): number | undefined {
    if (typeof value !== 'string' || value.length > 64) return undefined;
    const units: Record<string, number> = { d: 86400, h: 3600, m: 60, s: 1 };
    const tokens = value.toLowerCase().trim().match(/\d+(?:\.\d+)?\s*[dhms]|\S/g);
    if (!tokens) return undefined;
    let seconds = 0;
    for (const token of tokens) {
        const unit = units[token.slice(-1)];
        const count = Number.parseFloat(token);
        if (!unit || !Number.isFinite(count)) return undefined;
        seconds += count * unit;
    }
    return Number.isFinite(seconds) ? seconds : undefined;
}

export type AgentTankAccountState = 'fresh' | 'stale' | 'unknown' | 'error';

/** Metric identity is shared by the recorder and the sidebar drill-down. */
export function agentTankWindowKey(provider: string, window: AgentTankUsageWindow): string {
  if (window.metricKey) return window.metricKey;
  const { type, model } = window;
  if (provider === 'agy' || provider === 'antigravity') {
    // Canonical labels can be the same ("Weekly") on unrelated model pools.
    // A matched legacy quota retains its historical metricKey; otherwise scope wins.
    if (model) return JSON.stringify(['model', model, type, window.label]);
  }
  if (provider === 'claude' && type === 'weekly') {
    if (!model) return 'weeklyAll';
    if (/^(sonnet|fable)$/i.test(model)) return `weekly${model[0].toUpperCase()}${model.slice(1).toLowerCase()}`;
  }
  const key = type === 'five_hour' ? 'fiveHour' : type;
  return model ? `${model}:${key}` : key;
}
