/** Punctuation and openers that read as unfinished when a shortened text ends on them. */
const TRAILING_PUNCTUATION = /[\s.,;:!?…\-–—/\\([{'"`]+$/u;

/**
 * Shortens `text` to at most `max` characters without cutting a word in half.
 * The text is cut at the last whitespace within the first `max` characters
 * (so the `…` still fits), trailing punctuation is dropped, and `…` marks the
 * cut. A single word longer than the limit is
 * the one case that is cut mid-word, since there is no boundary to cut at.
 */
export function truncateAtWord(text: string, max: number): string {
  if (text.length <= max) return text;
  if (max <= 1) return '…'.slice(0, Math.max(0, max));
  const prefix = cappedText(text, max);
  const boundary = prefix.search(/\s\S*$/u);
  const head = boundary > 0 ? prefix.slice(0, boundary) : cappedText(text, max - 1);
  return `${head.replace(TRAILING_PUNCTUATION, '') || head}…`;
}

/** True only when the UTF-16 offset lies inside a supplementary code point. */
function splitsSurrogatePair(text: string, offset: number): boolean {
  const before = text.charCodeAt(offset - 1);
  const after = text.charCodeAt(offset);
  return before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff;
}

/** Keep at most `maxUnits` UTF-16 code units from one end, never half of a surrogate pair. */
export function cappedText(text: string, maxUnits: number, end: 'head' | 'tail' = 'head'): string {
  if (maxUnits >= text.length) return text;
  const units = Math.max(0, Math.trunc(maxUnits));
  if (end === 'head') return text.slice(0, splitsSurrogatePair(text, units) ? units - 1 : units);
  const start = text.length - units;
  return text.slice(splitsSurrogatePair(text, start) ? start + 1 : start);
}
