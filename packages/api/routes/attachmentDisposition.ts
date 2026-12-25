import path from 'node:path';

/** RFC 6266 inline disposition with an ASCII fallback and RFC 8187 UTF-8 name.
 * Sanitize older persisted metadata too; never emit raw controls or non-ASCII
 * header bytes, and never percent-decode a name that the parser already decoded. */
export function inlineAttachmentDisposition(originalName: string): string {
  const basename = path.posix.basename((typeof originalName === 'string' ? originalName : '').replaceAll('\\', '/'));
  const sanitized = basename.toWellFormed().replace(/\p{Cc}/gu, '_');
  const name = sanitized && sanitized !== '.' && sanitized !== '..' ? sanitized : 'attachment';
  const fallback = name.replace(/[^\x20-\x7e]/gu, '_').replace(/["\\]/g, '\\$&');
  // encodeURIComponent leaves a few characters that are not RFC 8187 attr-char.
  const encoded = encodeURIComponent(name).replace(/[!'()*]/g, ch => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`);
  return `inline; filename="${fallback}"; filename*=UTF-8''${encoded}`;
}
