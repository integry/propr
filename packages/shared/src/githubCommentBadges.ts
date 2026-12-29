/** Static navigation badges for GitHub Markdown. The image URLs are public,
 * shared assets: no task ID, repository ID, or instance data is sent with an
 * image request. The anchor contains only an existing, read-only task link.
 */
const ASSETS = 'https://raw.githubusercontent.com/integry/propr/main/docs/static/img/github-comment-badges';
const BADGES = {
    review: { file: 'view-in-propr', label: 'View in ProPR', width: 136 },
    task: { file: 'view-task', label: 'View task', width: 108 },
} as const;

type TaskLinkLabel = 'View Task' | 'View Task Details' | 'View Task Progress' | 'View Task Execution' | 'Track Task Execution' | 'View task';

function escapeAttribute(value: string): string {
    return value.replace(/[&<>"']/g, character => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character]!);
}

/** Return null rather than adding an unsafe/broken navigation link. Both task
 * route forms already used by ProPR are supported, including self-hosted HTTP
 * instances and configured base paths. Never accept arbitrary action URLs.
 */
export function githubTaskNavigation(taskUrl: string | undefined, label: TaskLinkLabel, kind: keyof typeof BADGES = 'task'): { text: string; badge: string } | null {
    if (!taskUrl || /[\s\\]/u.test(taskUrl) || Array.from(taskUrl).some(character => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127)) return null;
    let url: URL;
    try { url = new URL(taskUrl); } catch { return null; }
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) return null;
    const pathMatch = /\/tasks\/([^/]+)$/u.exec(url.pathname);
    let taskPath = false;
    if (pathMatch) {
        // React Router matches the reserved creation route case-insensitively
        // after decoding path segments, so treat every equivalent URL as an
        // action route, not a read-only task detail.
        try { taskPath = decodeURIComponent(pathMatch[1]).toLowerCase() !== 'new'; }
        catch { return null; }
    }
    const taskQuery = /\/tasks\/?$/u.test(url.pathname) && Boolean(url.searchParams.get('task'));
    if (!taskPath && !taskQuery) return null;

    const { file, label: alt, width } = BADGES[kind];
    const href = escapeAttribute(url.href);
    // Encode Markdown's parenthesis delimiters too. For simple existing task
    // URLs, retain the exact plain-text Markdown link as a fallback.
    const markdownHref = href.replace(/\(/g, '%28').replace(/\)/g, '%29');
    return {
        text: `[${label}](${markdownHref})`,
        badge: `<a href="${href}"><picture><source media="(prefers-color-scheme: dark)" srcset="${ASSETS}/${file}-dark.svg"><img align="right" src="${ASSETS}/${file}-light.svg" alt="${alt}" width="${width}" height="30"></picture></a>`,
    };
}

export function githubTaskNavigationBlock(taskUrl: string | undefined, label: TaskLinkLabel, kind: keyof typeof BADGES = 'task'): string {
    const navigation = githubTaskNavigation(taskUrl, label, kind);
    return navigation?.badge ?? '';
}

/** Keep the host-generated status/title at byte zero (consumed by receipt and
 * review parsers). Float the named, clickable image on that same first line.
 * Never scan the report or remove links from agent-authored Markdown. */
export function withGithubTaskBadge(heading: string, taskUrl: string | undefined, kind: keyof typeof BADGES = 'task'): string {
    const badge = githubTaskNavigationBlock(taskUrl, 'View task', kind);
    return badge ? heading.replace(/^[^\r\n]+/u, line => `${line} ${badge}`) : heading;
}
