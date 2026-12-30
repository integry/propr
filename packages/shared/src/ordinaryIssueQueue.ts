/** Opt-in policy for independent, label-triggered issues in durable dispatch mode. */
export interface OrdinaryIssueQueueSettings {
    priorityLabels: string[];
    respectBlockedBy: boolean;
}

export const MAX_ISSUE_PRIORITY_LABELS = 32;
const MAX_GITHUB_LABEL_LENGTH = 50;

/** Strict at the API boundary and when reading persisted explicit configuration. */
export function parseOrdinaryIssueQueueSettings(value: unknown): OrdinaryIssueQueueSettings {
    if (value === undefined) return { priorityLabels: [], respectBlockedBy: false };
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('ordinaryIssueQueue must be an object');
    const { priorityLabels, respectBlockedBy } = value as Partial<OrdinaryIssueQueueSettings>;
    if (typeof respectBlockedBy !== 'boolean') throw new Error('ordinaryIssueQueue.respectBlockedBy must be a boolean');
    if (!Array.isArray(priorityLabels) || priorityLabels.length > MAX_ISSUE_PRIORITY_LABELS) {
        throw new Error(`ordinaryIssueQueue.priorityLabels must contain at most ${MAX_ISSUE_PRIORITY_LABELS} labels`);
    }
    const labels: string[] = [];
    for (const raw of priorityLabels) {
        if (typeof raw !== 'string' || !raw.trim() || raw.trim().length > MAX_GITHUB_LABEL_LENGTH || /[\r\n\x00]/u.test(raw)) {
            throw new Error('Each issue priority label must be a non-empty GitHub label of at most 50 characters');
        }
        const label = raw.trim();
        if (!labels.some(existing => existing.toLowerCase() === label.toLowerCase())) labels.push(label);
    }
    return { priorityLabels: labels, respectBlockedBy };
}

export function ordinaryIssueQueueEnabled(settings: OrdinaryIssueQueueSettings): boolean {
    return settings.respectBlockedBy || settings.priorityLabels.length > 0;
}

/** Explicit branch entries are synchronized by the server; a conflicting persisted policy is not safe to guess. */
export function resolveOrdinaryIssueQueueSettings(repos: readonly { name: string; ordinaryIssueQueue?: OrdinaryIssueQueueSettings }[], repository: string): OrdinaryIssueQueueSettings {
    const explicit = repos.filter(repo => repo.name.toLowerCase() === repository.toLowerCase() && repo.ordinaryIssueQueue !== undefined)
        .map(repo => parseOrdinaryIssueQueueSettings(repo.ordinaryIssueQueue));
    if (explicit.some(settings => JSON.stringify(settings) !== JSON.stringify(explicit[0]))) {
        throw new Error('Conflicting ordinary issue queue settings for repository; save one policy across its branch entries');
    }
    return explicit[0] ?? parseOrdinaryIssueQueueSettings(undefined);
}
