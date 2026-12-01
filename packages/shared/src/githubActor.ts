/** Format a GitHub login for Markdown, linking app bots without mentioning a user. */
export function formatGitHubActor(login: string): string {
    const botSuffix = '[bot]';
    if (login.toLowerCase().endsWith(botSuffix)) {
        const slug = login.slice(0, -botSuffix.length);
        return `[${slug}](https://github.com/apps/${slug})`;
    }
    return `@${login}`;
}
