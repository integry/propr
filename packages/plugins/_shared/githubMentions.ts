const MENTION_AT = /(?<![A-Za-z0-9])@(?=[A-Za-z0-9])/g;
const MAILBOX_LOCAL_END = /[A-Za-z0-9_.%+'!-]+$/;
// One to three closing emphasis delimiters are outside the email, not part of its host.
const MAILBOX_DOMAIN_START = /^(?:[A-Za-z0-9-]+\.)+[A-Za-z]{2,}(?=_{0,3}(?![\w-]))/;

function hasMailboxLocalPart(text: string, offset: number): boolean {
  // At most 64 local-part characters, each potentially Markdown-escaped once;
  // inspect one additional character so a longer atom can't pass by truncation.
  const before = text.slice(Math.max(0, offset - 129), offset).replace(/\\([_!])/g, '$1');
  const local = MAILBOX_LOCAL_END.exec(before)?.[0];
  return local !== undefined && local.length <= 64 && /[A-Za-z0-9]/.test(local)
    && !local.startsWith('.') && !local.includes('..');
}

/**
 * Underscores can open emphasis before a GitHub mention, so an underscore is
 * not a word boundary exception unless it is part of an ordinary email
 * address. Preserve recognizable local parts with a dotted host, not bare
 * Markdown delimiters. Jira may already have escaped literal underscores.
 */
export function neutralizeGitHubMentions(text: string): string {
  return text.replace(MENTION_AT, (at: string, offset: number) => {
    if (text[offset - 1] === '_' && hasMailboxLocalPart(text, offset)
      && MAILBOX_DOMAIN_START.test(text.slice(offset + 1, offset + 256))) return at;
    return '@\u2060';
  });
}
