/** The web UI page for a task, as linked from PR comments. */
export function taskPageUrl(taskId: string): string;
export function taskPageUrl(taskId: string | undefined): string | undefined;
export function taskPageUrl(taskId: string | undefined): string | undefined {
    if (!taskId) return undefined;
    const webUiUrl = process.env.WEB_UI_URL || process.env.FRONTEND_URL || 'https://gitfix.dev';
    return dashboardTaskUrl(webUiUrl, taskId);
}

/** Issue start/replacement notices retain their existing frontend origin and development fallback. */
export function issueTaskPageUrl(taskId: string): string {
    return dashboardTaskUrl(process.env.FRONTEND_URL || 'http://localhost:5173', taskId);
}

function dashboardTaskUrl(origin: string, taskId: string): string {
    // A dotted task ID in the pathname can be treated as a static asset by the same-origin server.
    return `${origin.replace(/\/+$/, '')}/tasks?task=${encodeURIComponent(taskId)}`;
}
