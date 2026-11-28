/**
 * Pi model discovery: what `pi --list-models` reports for an agent's own
 * credentials. Pi 1.6.1 has no machine-readable listing, so its table is
 * parsed defensively: a row is kept only when every column has the shape Pi
 * prints (`provider  model  context  max-out  thinking  images`).
 */
import type { ModelInfo } from './modelDefinitions.js';

export interface PiDiscoveredModel {
  /** Pi provider id, e.g. `openai-codex`. */
  provider: string;
  /** The model id as Pi names it for the provider, e.g. `gpt-6-luna`. */
  model: string;
  /** Context window in tokens, when Pi reported one. */
  contextWindow?: number;
  /** Maximum output tokens, when Pi reported one. */
  maxOutput?: number;
  thinking: boolean;
  images: boolean;
}

const PROVIDER_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const MODEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,199}$/;
const TOKEN_COUNT_PATTERN = /^(\d+(?:\.\d+)?)([KMB])?$/i;
const HEADER = ['provider', 'model', 'context', 'max-out', 'thinking', 'images'];
// Bounded: an OpenRouter key lists hundreds of models, never tens of thousands.
const MAX_DISCOVERED_MODELS = 5000;

/** `272K` → 272000, `1.1M` → 1100000; undefined for anything else. */
export function parsePiTokenCount(value: string): number | undefined {
  const match = TOKEN_COUNT_PATTERN.exec(value.trim());
  if (!match) return undefined;
  const multiplier = { K: 1_000, M: 1_000_000, B: 1_000_000_000 }[(match[2] ?? '').toUpperCase() as 'K' | 'M' | 'B'] ?? 1;
  const count = Math.round(Number(match[1]) * multiplier);
  return Number.isFinite(count) && count > 0 ? count : undefined;
}

function parseFlag(value: string): boolean | undefined {
  const lower = value.toLowerCase();
  if (['yes', 'true', 'y', '✓', '✔'].includes(lower)) return true;
  if (['no', 'false', 'n', '-', '✗', '✘'].includes(lower)) return false;
  return undefined;
}

// eslint-disable-next-line no-control-regex
const ANSI_PATTERN = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;

/**
 * Parses `pi --list-models` stdout. Header, banner and message lines (e.g.
 * "No models available") are skipped; duplicate provider/model rows are
 * kept once. Rows are returned sorted by provider, then model.
 */
export function parsePiListModelsOutput(stdout: string): PiDiscoveredModel[] {
  const seen = new Set<string>();
  const models: PiDiscoveredModel[] = [];
  for (const rawLine of stdout.replace(ANSI_PATTERN, '').split(/\r?\n/)) {
    const columns = rawLine.trim().split(/\s+/);
    if (columns.length !== HEADER.length) continue;
    if (columns.every((column, index) => column.toLowerCase() === HEADER[index])) continue;
    const [provider, model, context, maxOut, thinkingText, imagesText] = columns;
    const thinking = parseFlag(thinkingText);
    const images = parseFlag(imagesText);
    if (!PROVIDER_PATTERN.test(provider) || !MODEL_PATTERN.test(model) || thinking === undefined || images === undefined) continue;
    const contextWindow = parsePiTokenCount(context);
    const maxOutput = parsePiTokenCount(maxOut);
    // A column that is neither a count nor a placeholder means the row is not Pi's table.
    if ((contextWindow === undefined && context !== '-') || (maxOutput === undefined && maxOut !== '-')) continue;
    const key = `${provider}/${model}`;
    if (seen.has(key)) continue;
    seen.add(key);
    models.push({ provider, model, ...(contextWindow && { contextWindow }), ...(maxOutput && { maxOutput }), thinking, images });
    if (models.length >= MAX_DISCOVERED_MODELS) break;
  }
  return models.sort((a, b) => a.provider.localeCompare(b.provider) || a.model.localeCompare(b.model));
}

/** The ProPR model id a discovered model is stored as: `pi-<provider>/<model>`. */
export function piDiscoveredModelId(model: Pick<PiDiscoveredModel, 'provider' | 'model'>): string {
  return `pi-${model.provider}/${model.model}`;
}

/** `272000` → `272K`, `1050000` → `1.05M`, as ProPR's catalog writes context windows. */
export function formatPiTokenCount(count: number | undefined): string {
  if (!count || count <= 0) return '';
  if (count >= 1_000_000) return `${Number((count / 1_000_000).toFixed(2))}M`;
  if (count >= 1_000) return `${Number((count / 1_000).toFixed(1))}K`;
  return String(count);
}

/**
 * Catalog details for Pi models that ProPR's static catalog does not list,
 * learned from discovery: context window and limits come from Pi. Catalog
 * entries always win (see `getModelInfoWithAntigravityCompatibility`).
 */
const DISCOVERED_MODEL_INFO = new Map<string, ModelInfo>();
const MAX_REGISTERED_DISCOVERED_MODELS = 20_000;

export function registerDiscoveredModelInfo(info: ModelInfo): void {
  if (!DISCOVERED_MODEL_INFO.has(info.id) && DISCOVERED_MODEL_INFO.size >= MAX_REGISTERED_DISCOVERED_MODELS) return;
  DISCOVERED_MODEL_INFO.set(info.id, info);
}

export function getDiscoveredModelInfo(id: string): ModelInfo | undefined {
  return DISCOVERED_MODEL_INFO.get(id);
}

/** Test helper: forget every registered discovered model. */
export function clearDiscoveredModelInfo(): void {
  DISCOVERED_MODEL_INFO.clear();
}
