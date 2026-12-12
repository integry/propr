export interface IssueReference { repository: string; number: string }
const slug = '[a-z0-9][a-z0-9.-]*/[a-z0-9_.-]+';
const validRepo = new RegExp(`^${slug}$`, 'i');
const repoAtStart = new RegExp(`^\\s+(?:in|of)\\s+(${slug})`, 'i');

/** Common GitHub Issue URLs, owner/repo#n, and issue #n in the selected or explicitly named repository. */
export function promptIssueReferences(prompt: string, selectedRepo: string): IssueReference[] {
  const pattern = new RegExp(`https?://github\\.com/(${slug})/issues/(\\d+)\\b|(?<![\\w/.-])(${slug})#(\\d+)\\b|(?<![\\w/#-])#(\\d+)\\b`, 'gi');
  const found = new Map<string, IssueReference>();
  for (const match of prompt.matchAll(pattern)) {
    const number = (match[2] || match[4] || match[5]).replace(/^0+/, '');
    const repository = (match[1] || match[3] || repoAtStart.exec(prompt.slice(match.index + match[0].length))?.[1] || selectedRepo).replace(/\.$/, '');
    if (number && validRepo.test(repository)) found.set(`${repository.toLowerCase()}#${number}`, { repository, number });
  }
  return [...found.values()];
}
