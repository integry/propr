import { cappedText } from '@propr/shared';
import { AttachmentContentValidationError } from './attachmentContentValidation.js';

const MAX_TEXT_CHARS = 100000;
const HEAD_CHARS = 5000;
const TAIL_CHARS = 20000;

export function decodeUploadedText(bytes: Buffer, options: { planImport?: boolean; fullTextRequired?: boolean }): string {
  let content: string;
  try {
    content = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new AttachmentContentValidationError('Invalid UTF-8 text is not supported. Save the file as UTF-8 and reattach it.');
  }
  if (content.includes('\0')) {
    throw new AttachmentContentValidationError('Binary files are not supported. The file appears to contain binary data.');
  }
  if (content.length <= MAX_TEXT_CHARS) return content;
  if (options.planImport || options.fullTextRequired) {
    throw new AttachmentContentValidationError(`Text files over ${MAX_TEXT_CHARS} characters are not supported for ${options.planImport ? 'plan import' : 'plan generation'}. Shorten the attachment before uploading it.`);
  }
  const head = cappedText(content, HEAD_CHARS);
  const tail = cappedText(content, TAIL_CHARS, 'tail');
  const removed = content.length - head.length - tail.length;
  return `${head}\n\n... [TRUNCATED BY PROPR: REMOVED ${removed} CHARS] ...\n\n${tail}`;
}

// Legacy splices retained both exact budgets. Each Unicode-safe end can be one unit shorter.
export function isPartialTextUpload(content: string): boolean {
  for (const head of [HEAD_CHARS, HEAD_CHARS - 1]) {
    for (const tail of [TAIL_CHARS, TAIL_CHARS - 1]) {
      const match = /^\n\n\.\.\. \[TRUNCATED BY PROPR: REMOVED (\d+) CHARS\] \.\.\.\n\n$/.exec(content.slice(head, -tail));
      if (!match) continue;
      if (head === HEAD_CHARS && tail === TAIL_CHARS) return true;
      // Only accept the new offsets for a removed count an oversized upload could produce.
      const removed = Number(match[1]);
      if (Number.isSafeInteger(removed) && String(removed) === match[1] && head + removed + tail > MAX_TEXT_CHARS) return true;
    }
  }
  return false;
}
