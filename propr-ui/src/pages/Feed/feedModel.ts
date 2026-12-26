import type { Notification, NotificationKind } from '@propr/shared';
import { formatDayHeading } from '../../utils/dateFormat';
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

// GitHub owner/name is case-insensitive; task IDs, branches and other subject IDs are not.
export const feedRepoKey = (repository: string): string => repository.trim().toLowerCase();
const repoIdentity = (repository: string, ...parts: unknown[]): string => identity([feedRepoKey(repository), ...parts]);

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
      ...(taskId ? [repoIdentity(event.target.repository, 'task', taskId)] : []),
      ...(event.target.type === 'task' && event.target.issueNumber !== undefined ? [repoIdentity(event.target.repository, 'issue', event.target.issueNumber)] : []),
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
  const known = taskId ? aliases.get(repoIdentity(repository, 'task', taskId)) : undefined;
  const knownIssue = target.type === 'task' && target.issueNumber !== undefined
    ? aliases.get(repoIdentity(repository, 'issue', target.issueNumber)) : undefined;
  const candidates = new Set([...(known ?? []), ...(knownIssue ?? [])]);
  const pr = targetPrNumber(event) ?? (candidates.size === 1 ? [...candidates][0] : undefined);
  if (pr !== undefined) return { key: repoIdentity(repository, 'pr', pr), repository, entity: 'pr', reference: pr };
  if (target.type === 'task') {
    if (target.issueNumber !== undefined) return { key: repoIdentity(repository, 'issue', target.issueNumber), repository, entity: 'issue', reference: target.issueNumber };
    return { key: repoIdentity(repository, 'task', target.taskId), repository, entity: 'task' };
  }
  if (target.type === 'plan') return { key: repoIdentity(repository, 'plan', target.draftId), repository, entity: 'plan' };
  if (target.type === 'indexing') return { key: repoIdentity(repository, 'indexing', target.branch ?? null), repository, entity: 'indexing' };
  return { key: repoIdentity(repository, event.id), repository, entity: 'task' };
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

/** Groups are newest-first; retain that spelling as the label, not as the selection key. */
export function feedRepositoryOptions(groups: readonly FeedGroup[]): { value: string; label: string }[] {
  const labels = new Map<string, string>();
  for (const group of groups) {
    const key = feedRepoKey(group.repository);
    if (group.entity !== 'system' && !labels.has(key)) labels.set(key, group.repository);
  }
  return [...labels.keys()].sort().map(value => ({ value, label: labels.get(value)! }));
}

export function matchesFeedGroup(group: FeedGroup, repository: string, kind: FeedKindFilter, view: FeedView, attention: ReadonlySet<string>): boolean {
  return (repository === 'all' || feedRepoKey(group.repository) === feedRepoKey(repository))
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
  return formatDayHeading(date, date.getFullYear() !== now.getFullYear());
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
