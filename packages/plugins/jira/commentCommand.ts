import type { PluginContext } from '@propr/shared';
import { commandBody, commandTimeOk, executeTrackerCommand, ignoredCommand, recordOf, type CommandResult } from '../_shared/trackerCommand.js';
import { uniqueTicketWithKey } from '../_shared/trackerRecords.js';
import { adfComment } from './adf.js';
import { JiraApiError, commentOnTicket, deliveryFailure, getCommandTicket, jiraSite, siteTicketId, ticketOnSite } from './api.js';
import { ticketRepository } from './settings.js';

const NUMBER = /^\d{1,18}$/;
const ACCOUNT = /^[A-Za-z0-9:-]{1,128}$/;
const id = (v: unknown, pattern: RegExp): string | null => typeof v === 'string' && pattern.test(v) ? v : null;
const str = (v: unknown): string | null => typeof v === 'string' ? v : null;

// Support a literal command in plain text, or plain ADF paragraphs. A quotation,
// linked mention/display name or code sample is not a request from its author.
function plainText(body: unknown): string | null {
  if (typeof body === 'string') return body;
  const doc = recordOf(body);
  if (doc.type !== 'doc' || doc.version !== 1 || !Array.isArray(doc.content) || doc.content.length > 50) return null;
  const parts: string[] = [];
  for (const raw of doc.content) {
    const p = recordOf(raw);
    if (p.type !== 'paragraph' || !Array.isArray(p.content) || p.content.length > 100) return null;
    let line = '';
    for (const inline of p.content) {
      const node = recordOf(inline);
      if (node.type !== 'text' || typeof node.text !== 'string' || (node.marks !== undefined && (!Array.isArray(node.marks) || node.marks.length))) return null;
      line += node.text;
    }
    parts.push(line);
  }
  return parts.join('\n');
}

// Jira can omit the issue object in comment events. The comment self URL is
// the authoritative tenant + issue + comment tuple; never request that URL.
function commentIssue(site: string, self: unknown, commentId: string): string | null {
  if (typeof self !== 'string' || !self.startsWith(site + '/rest/api/')) return null;
  const match = /^\/rest\/api\/[23]\/issue\/(\d{1,18}|[A-Z][A-Z0-9_]{0,254}-\d{1,18})\/comment\/(\d{1,18})$/.exec(self.slice(site.length));
  return match && match[2] === commentId ? match[1] : null;
}

export async function jiraCommentCommand(body: unknown, received: number, ctx: PluginContext): Promise<CommandResult> {
  const payload = recordOf(body);
  const issue = recordOf(payload.issue);
  const comment = recordOf(payload.comment);
  const author = recordOf(comment.author);
  const user = recordOf(payload.user);
  const authorId = id(author.accountId, ACCOUNT);
  const commentId = id(comment.id, NUMBER);
  const site = jiraSite(ctx.settings);
  const ref = site && commentId ? commentIssue(site, comment.self, commentId) : null;
  const text = commandBody(plainText(comment.body));
  if (text === null) return ignoredCommand('not_a_command');
  if (!ref || !commentId || !site) return ignoredCommand('unknown_ticket');
  if (!authorId || author.accountType !== 'atlassian' || author.active === false ||
      (payload.user !== undefined && (user.accountId !== authorId || (user.accountType !== undefined && user.accountType !== 'atlassian')))) return ignoredCommand('not_human_author');
  if (comment.visibility || comment.jsdPublic === false) return ignoredCommand('restricted_comment');
  const created = Date.parse(str(comment.created) ?? '');
  if (!commandTimeOk(created, received) || (comment.updated !== undefined && Date.parse(str(comment.updated) ?? '') !== created)) return ignoredCommand('old_or_edited');
  const numeric = NUMBER.test(ref);
  // A signed numeric issue ID is preferred. Without it, resolve a key only from
  // one existing handoff on this site; the key alone never authorizes a target.
  const explicit = id(issue.id, NUMBER);
  const known = !numeric && !explicit ? await uniqueTicketWithKey(ctx, new URL(site).host + '/', ref) : null;
  const issueId = numeric ? ref : explicit ?? (known ? ticketOnSite(ctx.settings, known.t) : null);
  if (!issueId || (issue.id !== undefined && issue.id !== issueId)) return ignoredCommand('unknown_ticket');
  const key = siteTicketId(site, issueId);
  try {
    return await executeTrackerCommand(ctx, {
      id: key, source: `jira:${key}:${commentId}`, author: authorId, text,
      currentRoute: async () => {
        const ticket = await getCommandTicket(ctx, issueId);
        if (!ticket || typeof ticket.key !== 'string' || (!numeric && ticket.key !== ref)) return null;
        const project = { id: str(ticket.fields.project?.id), key: str(ticket.fields.project?.key) };
        const { repository } = ticketRepository(ctx.settings, project);
        return repository ? { repository, audience: JSON.stringify([site, issueId, ticket.key, project.id, project.key, 'software']) } : null;
      },
      rateLimited: error => error instanceof JiraApiError && error.code === 'RATE_LIMITED',
      reply: message => commentOnTicket(ctx, issueId, adfComment(message, null)),
    });
  } catch (error) { throw deliveryFailure(error, 'handling a linked ticket command'); }
}
