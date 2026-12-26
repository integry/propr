import { stripVTControlCharacters } from 'node:util';
import { AGENT_DISPLAY, agentFailureLine, type AgentType } from '@propr/shared';
import { parseResetTimeDetails } from '../utils/scheduling.js';
import { redactSecrets } from '../utils/secretRedaction.js';

/** A refusal observed for this exact physical member, never inferred from an aggregate error. */
export interface MemberUsageLimit {
  provider: AgentType;
  resetTimestamp?: number;
  minimumRetryDelayMs?: number;
}

export interface UsageLimitRetry extends Pick<Error, 'name' | 'message'> {
  resetTimestamp?: number;
  minimumRetryDelayMs?: number;
  rawErrorMessage?: string;
  providers?: readonly AgentType[];
  /** All active members of a synthetic pool were refused for quota. */
  pool?: true;
}

const QUOTA_CODES = new Set(['usage_limit_reached', 'usage_limit_exceeded', 'quota_exceeded', 'insufficient_quota']);
const KNOWN_LIMIT_LINE = /^(?:(?:you(?:['’]ve| have) (?:hit|reached) your usage limit)|(?:(?:the |provider (?:subscription )?|claude(?: ai)? |codex |grok )?usage limit (?:has been )?(?:reached|exceeded))|(?:provider usage quota exceeded))(?:[.!:]| \(|$)/i;
const CONTRADICTORY_FAILURE = /failed to authenticate|authentication failed|oauth|unauthori[sz]ed|invalid (?:api[ -]?key|credentials)|session expired|\b401\b|\b403\b|connection (?:failed|reset)|timed out|\b(?:cancelled|canceled|aborted)\b/i;

function validReset(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 && value <= 8_640_000_000_000 ? value : undefined;
}

function validMinimumDelay(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

interface PhysicalFailure {
  name?: unknown;
  errorName?: unknown;
  code?: unknown;
  errorCode?: unknown;
  error?: unknown;
  message?: unknown;
  resetTimestamp?: unknown;
  minimumRetryDelayMs?: unknown;
  status?: unknown;
  terminationReason?: unknown;
}

function actualFailureLine(value: PhysicalFailure): string {
  const raw = typeof value.error === 'string' ? value.error : typeof value.message === 'string' ? value.message : '';
  // Analysis adapters wrap their actual failure field once; unwrap that fixed
  // prefix (and the existing Error: prefix), never search arbitrary prose.
  return raw.length <= 4096 && !/[\r\n]/.test(raw)
    ? stripVTControlCharacters(raw).trim().replace(/^Analysis failed: /, '').replace(/^error: /i, '') : '';
}

function isPhysicalUsageLimit(value: PhysicalFailure, line: string): boolean {
  if (value.terminationReason || value.status === 401 || value.status === 403) return false;
  if (value.name === 'UsageLimitError' || value.errorName === 'UsageLimitError') return true;
  if (CONTRADICTORY_FAILURE.test(line)) return false;
  const code = value.errorCode ?? value.code;
  return (typeof code === 'string' && QUOTA_CODES.has(code.toLowerCase())) || KNOWN_LIMIT_LINE.test(line);
}

/** Recognize the actual failure field from the adapter, not logs, transcripts or arbitrary substrings. */
export function physicalUsageLimit(failure: unknown, provider: AgentType): MemberUsageLimit | undefined {
  if (!failure || typeof failure !== 'object') return undefined;
  const value = failure as PhysicalFailure;
  const line = actualFailureLine(value);
  if (!isPhysicalUsageLimit(value, line)) return undefined;
  // Only parse an actual recognized limit line. Typed/provider-supplied Unix
  // timestamps take precedence. An unknown reset (e.g. unzoned Codex prose)
  // uses the ordinary one-hour retry fallback, never an invented UTC instant.
  const explicit = validReset(value.resetTimestamp);
  const timestamp = /\bresets at timestamp ([1-9]\d{0,12})\./i.exec(line)?.[1];
  const codexReset = provider === 'codex' ? explicitCodexReset(line) : undefined;
  const parsed = explicit === undefined && timestamp === undefined && codexReset === undefined && line ? parseResetTimeDetails(line) : null;
  const resetTimestamp = explicit ?? validReset(Number(timestamp)) ?? codexReset ?? validReset(parsed?.timestamp);
  return { provider, resetTimestamp, minimumRetryDelayMs: validMinimumDelay(value.minimumRetryDelayMs) ?? (parsed?.recentlyElapsedTimeOnly ? 15_000 : undefined) };
}

// Only a date with an explicit UTC/GMT zone is unambiguous. The CLI may run
// in a different timezone from the worker or the operator.
function explicitCodexReset(line: string): number | undefined {
  const match = /\btry again at ([a-z]{3}) (\d{1,2})(?:st|nd|rd|th)?, (\d{4}) (\d{1,2}):(\d{2}) (am|pm) (?:\((?:UTC|GMT)\)|UTC|GMT)(?:[.!]|$)/i.exec(line);
  if (!match) return undefined;
  const [, month, day, year, hour, minute, meridiem] = match;
  const monthIndex = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'].indexOf(month.toLowerCase());
  const dayNumber = Number(day), hourNumber = Number(hour), minutes = Number(minute);
  if (monthIndex < 0 || dayNumber < 1 || dayNumber > 31 || Number(year) < 1970 || hourNumber < 1 || hourNumber > 12 || minutes > 59) return undefined;
  const date = new Date(Date.UTC(Number(year), monthIndex, dayNumber, hourNumber % 12 + (meridiem.toLowerCase() === 'pm' ? 12 : 0), minutes));
  return date.getUTCDate() === dayNumber ? validReset(date.getTime() / 1000) : undefined;
}

function redactFailureText(raw: string): string {
  // Strip terminal formatting before redaction so a token split by ANSI/OSC
  // sequences cannot become a visible secret later. Do not truncate first.
  return redactSecrets(stripVTControlCharacters(raw)).replace(/\b(?:https?|ssh):\/\/[^/\s@]+@/gi, match => match.slice(0, match.indexOf('://') + 3) + '[REDACTED]@');
}

/** The detail is safe to copy to another attempt/task notice, without retaining its raw error object. */
export function safeMemberFailureReason(failure: unknown): string {
  const value = failure as { error?: unknown; message?: unknown } | null;
  const raw = typeof value?.error === 'string' ? value.error : typeof value?.message === 'string' ? value.message : 'Physical agent execution failed';
  const line = agentFailureLine(redactFailureText(raw)).replaceAll('`', "'");
  return /<!doctype html|<html\b/i.test(line) ? 'Provider returned an HTML error; see restricted logs' : line || 'Physical agent execution failed';
}

/** When every enabled member is limited, the next usable member's reset is enough. */
export function earliestUsageLimit(limits: readonly MemberUsageLimit[], nowMs = Date.now()): MemberUsageLimit {
  const due = (limit: MemberUsageLimit) => Math.max(nowMs + (limit.minimumRetryDelayMs ?? 0), limit.resetTimestamp === undefined ? nowMs + 3_600_000 : limit.resetTimestamp * 1000);
  return limits.reduce((first, next) => due(next) < due(first) ? next : first);
}

export function usageLimitProviderLabel(error: Pick<UsageLimitRetry, 'providers'>): string {
  const labels = [...new Set(error.providers?.map(provider => AGENT_DISPLAY[provider].label) ?? [])];
  return labels.length ? labels.join(' and ') : 'the coding agent';
}

/** Keep the direct path's existing typed and legacy PR-message semantics, with
 * neutral wording if the message gives no trustworthy provider identity. */
export function directUsageLimitRetry(error: unknown, allowLegacyMessage = false): UsageLimitRetry | undefined {
  const value = error as (Error & { resetTimestamp?: unknown; minimumRetryDelayMs?: unknown; rawErrorMessage?: unknown }) | null;
  if (!value || typeof value.message !== 'string' || value.name === 'SyntheticPoolExhaustedError' || isSyntheticPoolFailureMessage(value.message)) return undefined;
  const directLine = stripVTControlCharacters(value.message).trim().replace(/^(?:Agent execution failed|Task failed|Error): /i, '');
  const legacy = allowLegacyMessage && directLine.length <= 4096 && !/[\r\n]/.test(directLine) && !CONTRADICTORY_FAILURE.test(directLine)
    && (KNOWN_LIMIT_LINE.test(directLine) || /^usage limit[.!]?$/i.test(directLine));
  if (value.name !== 'UsageLimitError' && !legacy) return undefined;
  const match = /^(?:Agent execution failed: )?(Claude|Codex|Grok|Antigravity|OpenCode|Vibe|Pi)\b/i.exec(value.message);
  const provider = match?.[1].toLowerCase() as AgentType | undefined;
  return { name: 'UsageLimitError', message: value.message,
    resetTimestamp: validReset(value.resetTimestamp), minimumRetryDelayMs: validMinimumDelay(value.minimumRetryDelayMs),
    ...(provider && { providers: [provider] }),
    ...(typeof value.rawErrorMessage === 'string' && { rawErrorMessage: redactFailureText(value.rawErrorMessage) }),
  };
}

/** Formatted aggregate diagnostics may reach presentation-only consumers as text.
 * They are never authority to schedule a quota retry. */
export function isSyntheticPoolFailureMessage(message: unknown): boolean {
  return typeof message === 'string' && /(?:Synthetic pool exhausted|Provider account group unavailable) for '/.test(message);
}
