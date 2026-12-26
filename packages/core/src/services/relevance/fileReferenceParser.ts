import { cappedText } from '@propr/shared';
import logger from '../../utils/logger.js';
import { listTrackedFiles } from './pathScorer.js';

export interface FileReference {
  /** The original reference string from the prompt (e.g., "@tab-top.html") */
  original: string;
  /** The resolved full path in the repo, or null if not found */
  resolvedPath: string | null;
  /** Whether the reference was successfully resolved */
  resolved: boolean;
}

export interface ParseResult {
  /** File references found and resolved */
  references: FileReference[];
  /** The prompt with @references removed (cleaned for keyword extraction) */
  cleanedPrompt: string;
}

// null means an ambiguous alias; undefined means no known alias at all.
type AliasMap = Map<string, string | null>;
interface FileAliases {
  fullPaths: Set<string>;
  foldedFullPaths: AliasMap;
  byBasename: Map<string, string[]>;
  lengths: number[];
}

function rememberAlias(map: AliasMap, alias: string, filePath: string): void {
  const previous = map.get(alias);
  if (previous === undefined) map.set(alias, filePath);
  else if (previous !== filePath) map.set(alias, null);
}

/** Full paths, and component-aligned suffixes (including basenames). A short
 * name is useful only when it denotes exactly one file, never an arbitrary
 * partial substring or a basename from a different requested directory. */
function buildFileAliases(files: string[]): FileAliases {
  const fullPaths = new Set(files);
  const foldedFullPaths: AliasMap = new Map();
  const byBasename = new Map<string, string[]>();
  const lengths = new Set<number>();

  for (const filePath of fullPaths) {
    const lower = filePath.toLowerCase();
    rememberAlias(foldedFullPaths, lower, filePath);
    const basename = lower.slice(lower.lastIndexOf('/') + 1);
    const candidates = byBasename.get(basename);
    if (candidates) candidates.push(filePath);
    else byBasename.set(basename, [filePath]);
    // Git paths always use '/' between components; a backslash can be a
    // literal filename character, so do not use host-OS path normalization.
    // Record possible suffix lengths, not duplicate strings for every suffix
    // of every file in a large repository.
    for (const spelling of [filePath, lower]) {
      for (let offset = 0; offset < spelling.length;) {
        lengths.add(spelling.length - offset);
        const slash = spelling.indexOf('/', offset);
        if (slash < 0) break;
        offset = slash + 1;
      }
    }
  }
  return { fullPaths, foldedFullPaths, byBasename, lengths: [...lengths].sort((a, b) => b - a) };
}

function uniqueMatch(paths: string[]): string | null | undefined {
  return paths.length === 0 ? undefined : paths.length === 1 ? paths[0] : null;
}

function resolveAlias(reference: string, aliases: FileAliases, rooted = false): string | null | undefined {
  if (aliases.fullPaths.has(reference)) return reference;
  const lower = reference.toLowerCase();
  if (rooted) return aliases.foldedFullPaths.get(lower);
  const candidates = aliases.byBasename.get(lower.slice(lower.lastIndexOf('/') + 1)) ?? [];
  const literal = uniqueMatch(candidates.filter(file => file.endsWith(`/${reference}`)));
  if (literal !== undefined) return literal;
  return uniqueMatch(candidates.filter(file => {
    const folded = file.toLowerCase();
    return folded === lower || folded.endsWith(`/${lower}`);
  }));
}

interface Mention {
  end: number;
  resolvedPath: string | null;
  /** Incomplete quoting does not turn the remaining prose into a file path. */
  preserveText?: boolean;
}

const START_PUNCTUATION = '([{<"\'`:,;!?=';
const END_PUNCTUATION = '.,;:!?';
const PROSE_WRAPPERS = new Map([['(', ')'], ['[', ']'], ['{', '}'], ['<', '>'], ['"', '"'], ["'", "'"], ['`', '`']]);

function isMentionStart(prompt: string, offset: number): boolean {
  const previous = prompt[offset - 1];
  return offset === 0 || /\s/u.test(previous) || START_PUNCTUATION.includes(previous);
}

function isMentionEnd(prompt: string, offset: number, referenceStart: number): boolean {
  // Sentence punctuation may follow a reference only at its end. A closing
  // bracket or quote is a prose boundary only if the mention is wrapped in
  // that delimiter; otherwise it could be part of a literal filename.
  const closingWrapper = PROSE_WRAPPERS.get(prompt[referenceStart - 2]);
  let end = offset;
  let closedWrapper = false;
  while (end < prompt.length) {
    if (END_PUNCTUATION.includes(prompt[end])) end++;
    else if (!closedWrapper && prompt[end] === closingWrapper) { closedWrapper = true; end++; }
    else break;
  }
  return end === prompt.length || /\s/u.test(prompt[end]) || (end > offset && prompt[end] === '@');
}

function tokenEnd(prompt: string, offset: number): number {
  while (offset < prompt.length && !/\s/u.test(prompt[offset])) {
    // Literal tracked paths were checked first. In the unknown-token fallback,
    // a comma/semicolon before another @ separates distinct mentions.
    if ((prompt[offset] === ',' || prompt[offset] === ';') && prompt[offset + 1] === '@') break;
    offset++;
  }
  return offset;
}

function parseQuotedMention(prompt: string, start: number, aliases: FileAliases): Mention {
  const quote = prompt[start];
  let reference = '';
  for (let i = start + 1; i < prompt.length; i++) {
    const character = prompt[i];
    const next = prompt[i + 1];
    if (character === '\\' && (next === quote || next === '\\')) {
      reference += next;
      i++;
    } else if (character === quote) {
      const end = i + 1;
      if (!isMentionEnd(prompt, end, start)) return { end: tokenEnd(prompt, end), resolvedPath: null };
      const rooted = reference.startsWith('./');
      return { end, resolvedPath: resolveAlias(rooted ? reference.slice(2) : reference, aliases, rooted) ?? null };
    } else {
      reference += character;
    }
  }
  // An unclosed quote is an unresolved mention, not a series of shorter
  // candidates (including @ signs inside the malformed reference). Retain
  // trailing prose for context extraction rather than deleting it.
  return { end: prompt.length, resolvedPath: null, preserveText: true };
}

function parseUnquotedMention(prompt: string, start: number, aliases: FileAliases): Mention | undefined {
  if (start >= prompt.length || /\s/u.test(prompt[start])) return undefined;
  const rooted = prompt.startsWith('./', start);
  const pathStart = rooted ? start + 2 : start;

  // Look longest-first, including tracked paths containing whitespace. A
  // candidate has to end at a real token boundary; a missing or ambiguous
  // longer filename must never resolve to a file matching only its prefix.
  for (const length of aliases.lengths) {
    const end = pathStart + length;
    if (end > prompt.length || !isMentionEnd(prompt, end, start)) continue;
    const resolved = resolveAlias(prompt.slice(pathStart, end), aliases, rooted);
    if (resolved !== undefined) return { end, resolvedPath: resolved };
  }

  // An unknown @username is not a file reference. Keep the whole unknown
  // file-like token as unresolved, rather than trying progressively shorter
  // spellings. Unknown paths with whitespace need explicit quotes.
  const end = tokenEnd(prompt, start);
  let contentEnd = end;
  while (contentEnd > start && END_PUNCTUATION.includes(prompt[contentEnd - 1])) contentEnd--;
  return /[./\\]/u.test(prompt.slice(start, contentEnd)) ? { end, resolvedPath: null } : undefined;
}

function readMention(prompt: string, offset: number, aliases: FileAliases): Mention | undefined {
  if (!isMentionStart(prompt, offset)) return undefined;
  const start = offset + 1;
  return prompt[start] === '"' || prompt[start] === "'"
    ? parseQuotedMention(prompt, start, aliases)
    : parseUnquotedMention(prompt, start, aliases);
}

/** Parses explicit file references, including quoted paths and exact Unicode
 * filenames. A missing/ambiguous path is reported as unresolved. */
export async function parseFileReferences(
  prompt: string,
  repoPath: string,
  options: { correlationId?: string } = {}
): Promise<ParseResult> {
  const { correlationId } = options;
  const correlatedLogger = correlationId ? logger.withCorrelation(correlationId) : logger;
  let allFiles: string[];
  try {
    allFiles = await listTrackedFiles(repoPath);
  } catch (error) {
    correlatedLogger.warn({ repoPath, error: (error as Error).message }, 'Failed to list files for reference parsing');
    return { references: [], cleanedPrompt: prompt };
  }

  const aliases = buildFileAliases(allFiles);
  const references: FileReference[] = [];
  const retainedText: string[] = [];
  const unresolvedDiagnostics: string[] = [];
  let unresolvedCount = 0;
  let cursor = 0;
  let offset = prompt.indexOf('@');
  while (offset !== -1) {
    const mention = readMention(prompt, offset, aliases);
    if (mention) {
      const original = prompt.slice(offset, mention.end);
      references.push({ original, resolvedPath: mention.resolvedPath, resolved: mention.resolvedPath !== null });
      if (mention.resolvedPath === null) {
        unresolvedCount++;
        if (unresolvedDiagnostics.length < 20) unresolvedDiagnostics.push(mention.preserveText
          ? '@<unclosed quoted reference>' : cappedText(original, 256));
      }
      retainedText.push(prompt.slice(cursor, mention.preserveText ? mention.end : offset));
      cursor = mention.end;
    }
    offset = prompt.indexOf('@', mention ? mention.end : offset + 1);
  }
  retainedText.push(prompt.slice(cursor));
  const cleanedPrompt = retainedText.join('').replace(/\s+/g, ' ').trim();

  if (references.length > 0) {
    correlatedLogger.info({
      totalReferences: references.length,
      resolved: references.length - unresolvedCount,
      unresolvedCount,
      unresolved: unresolvedDiagnostics
    }, 'Parsed file references from prompt');
  }
  return { references, cleanedPrompt };
}

/** Extracts resolved file paths from parse result. */
export function getResolvedPaths(result: ParseResult): string[] {
  return result.references
    .filter(r => r.resolved && r.resolvedPath !== null)
    .map(r => r.resolvedPath!);
}
