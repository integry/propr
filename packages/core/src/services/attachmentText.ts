const MAX_TEXT_CHARS = 100000;
const HEAD_CHARS = 5000;
const TAIL_CHARS = 20000;

export function decodeUploadedText(bytes: Buffer, options: { planImport?: boolean; fullTextRequired?: boolean }): string {
  let content: string;
  try {
    content = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new Error('Invalid UTF-8 text is not supported. Save the file as UTF-8 and reattach it.');
  }
  if (content.includes('\0')) {
    throw new Error('Binary files are not supported. The file appears to contain binary data.');
  }
  if (content.length <= MAX_TEXT_CHARS) return content;
  if (options.planImport || options.fullTextRequired) {
    throw new Error(`Text files over ${MAX_TEXT_CHARS} characters are not supported for ${options.planImport ? 'plan import' : 'plan generation'}. Shorten the attachment before uploading it.`);
  }
  const removed = content.length - (HEAD_CHARS + TAIL_CHARS);
  return `${content.slice(0, HEAD_CHARS)}\n\n... [TRUNCATED BY PROPR: REMOVED ${removed} CHARS] ...\n\n${content.slice(-TAIL_CHARS)}`;
}

// Match the exact splice made by the legacy uploader, not prose that mentions the marker.
export function isPartialTextUpload(content: string): boolean {
  const splice = content.slice(HEAD_CHARS, -TAIL_CHARS);
  return /^\n\n\.\.\. \[TRUNCATED BY PROPR: REMOVED \d+ CHARS\] \.\.\.\n\n$/.test(splice);
}
