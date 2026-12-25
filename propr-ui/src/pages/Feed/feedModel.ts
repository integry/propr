import type { Notification, NotificationKind } from '@propr/shared';
import { compareNewestFirst, notificationRepository } from '../inboxUtils';

export interface FeedGroup {
  key: string;
  repository: string;
  entity: 'pr' | 'issue' | 'task' | 'plan' | 'indexing' | 'system';
  reference?: number;
  latest: Notification;
  events: Notification[];
  unread: number;
}

export type FeedKindFilter = 'all' | NotificationKind;
export type FeedView = 'all' | 'unread' | 'attention';

const identity = (parts: readonly unknown[]): string => JSON.stringify(parts);

function targetTaskId(event: Notification): string | undefined {
  if (event.target.type === 'task' || event.target.type === 'review') return event.target.taskId;
  const taskId = event.metadata?.completedImplementationTaskId;
  return event.target.type === 'pull_request' && typeof taskId === 'string' && taskId ? taskId : undefined;
}

function targetPrNumber(event: Notification): number | undefined {
  const { target } = event;
  return target.type === 'task' || target.type === 'review' || target.type === 'pull_request' ? target.prNumber : undefined;
}

export function feedTaskId(group: FeedGroup): string | undefined {
  return group.events.map(targetTaskId).find(Boolean);
}

/** Alias exact task IDs or explicitly linked issue IDs observed in the same
 * repository with exactly one explicit PR number. Never infer ownership from titles, issue/PR number
 * coincidences, repo basename, or a task in another repository. */
function subjectPrAliases(events: readonly Notification[]): Map<string, Set<number>> {
  const aliases = new Map<string, Set<number>>();
  for (const event of events) {
    if (event.target.type === 'system_failure') continue;
    const taskId = targetTaskId(event), pr = targetPrNumber(event);
    if (pr === undefined) continue;
    const subjects = [
      ...(taskId ? [identity([event.target.repository, 'task', taskId])] : []),
      ...(event.target.type === 'task' && event.target.issueNumber !== undefined ? [identity([event.target.repository, 'issue', event.target.issueNumber])] : []),
    ];
    for (const key of subjects) {
      const options = aliases.get(key) ?? new Set<number>();
      options.add(pr);
      aliases.set(key, options);
    }
  }
  return aliases;
}

function groupIdentity(event: Notification, aliases: ReturnType<typeof subjectPrAliases>): Pick<FeedGroup, 'key' | 'repository' | 'entity' | 'reference'> {
  const { target } = event;
  if (target.type === 'system_failure') {
    // A component alone is not evidence that separate incidents are the same.
    return { key: identity(['system', target.component, target.correlationId ?? event.id]), repository: notificationRepository(event), entity: 'system' };
  }
  const repository = target.repository;
  const taskId = targetTaskId(event);
  const known = taskId ? aliases.get(identity([repository, 'task', taskId])) : undefined;
  const knownIssue = target.type === 'task' && target.issueNumber !== undefined
    ? aliases.get(identity([repository, 'issue', target.issueNumber])) : undefined;
  const candidates = new Set([...(known ?? []), ...(knownIssue ?? [])]);
  const pr = targetPrNumber(event) ?? (candidates.size === 1 ? [...candidates][0] : undefined);
  if (pr !== undefined) return { key: identity([repository, 'pr', pr]), repository, entity: 'pr', reference: pr };
  if (target.type === 'task') {
    if (target.issueNumber !== undefined) return { key: identity([repository, 'issue', target.issueNumber]), repository, entity: 'issue', reference: target.issueNumber };
    return { key: identity([repository, 'task', target.taskId]), repository, entity: 'task' };
  }
  if (target.type === 'plan') return { key: identity([repository, 'plan', target.draftId]), repository, entity: 'plan' };
  if (target.type === 'indexing') return { key: identity([repository, 'indexing', target.branch ?? null]), repository, entity: 'indexing' };
  return { key: identity([repository, event.id]), repository, entity: 'task' };
}

export function groupFeedEvents(events: readonly Notification[]): FeedGroup[] {
  const ordered = [...events].sort(compareNewestFirst);
  const aliases = subjectPrAliases(ordered);
  const groups = new Map<string, FeedGroup>();
  for (const event of ordered) {
    const target = groupIdentity(event, aliases);
    let group = groups.get(target.key);
    if (!group) {
      group = { ...target, latest: event, events: [], unread: 0 };
      groups.set(target.key, group);
    }
    group.events.push(event);
    if (event.readAt === null) group.unread++;
  }
  return [...groups.values()];
}

export function matchesFeedGroup(group: FeedGroup, repository: string, kind: FeedKindFilter, view: FeedView, attention: ReadonlySet<string>): boolean {
  return (repository === 'all' || group.repository === repository)
    && (kind === 'all' || group.events.some(event => event.kind === kind))
    && (view === 'all' || view === 'unread' && group.unread > 0 || view === 'attention' && attention.has(group.key));
}

function dayKey(date: Date): string {
  return [date.getFullYear(), date.getMonth() + 1, date.getDate()].join('-');
}

export function feedDayLabel(timestamp: string, now = new Date()): string {
  const date = new Date(timestamp);
  if (dayKey(date) === dayKey(now)) return 'Today';
  const yesterday = new Date(now);
  yesterday.setDate(yesterday.getDate() - 1);
  if (dayKey(date) === dayKey(yesterday)) return 'Yesterday';
  return new Intl.DateTimeFormat(undefined, { weekday: 'short', day: 'numeric', month: 'short', ...(date.getFullYear() === now.getFullYear() ? {} : { year: 'numeric' }) }).format(date);
}

export interface FeedDay { key: string; label: string; groups: FeedGroup[] }

export function feedDays(groups: readonly FeedGroup[], now = new Date()): FeedDay[] {
  const days = new Map<string, FeedDay>();
  for (const group of groups) {
    const key = dayKey(new Date(group.latest.occurredAt));
    let day = days.get(key);
    if (!day) {
      day = { key, label: feedDayLabel(group.latest.occurredAt, now), groups: [] };
      days.set(key, day);
    }
    day.groups.push(group);
  }
  return [...days.values()];
}
