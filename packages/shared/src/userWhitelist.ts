/** Read the initial allowlist from the setup environment. */
export function getGithubUserWhitelist(): string[] {
    return (process.env.GITHUB_USER_WHITELIST ?? '')
        .split(',')
        .map((entry) => entry.trim())
        .filter((entry) => entry.length > 0);
}

export function isGithubUserWhitelisted(login: string | undefined | null, whitelist = getGithubUserWhitelist()): boolean {
    if (whitelist.length === 0) {
        return true;
    }
    if (!login) {
        return false;
    }
    const lower = login.toLowerCase();
    return whitelist.some((entry) => entry.toLowerCase() === lower);
}
