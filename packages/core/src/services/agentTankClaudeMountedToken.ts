/** Serialized only for the daemon-side preflight. Never return the token to the backend. */
function hasMountedClaudeToken(settingsPath: string, fs: typeof import('node:fs')): boolean {
    try {
        const stat = fs.lstatSync(settingsPath);
        if (!stat.isFile() || stat.size > 1024 * 1024) return false;
        const settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8')) as { env?: Record<string, unknown> };
        const token = settings?.env?.CLAUDE_CODE_OAUTH_TOKEN;
        return typeof token === 'string' && !!token.trim();
    } catch {
        return false;
    }
}

// Wrap only the daemon-side program. Local and remote refreshes do not share
// that mount; Docker must check the same settings file its probe will read.
export function guardMountedClaudeRefresh(settingsPath: string, program: string): string {
    return [
        // Development transpilers wrap named functions in this helper.
        'const __name = fn => fn;',
        `if ((${hasMountedClaudeToken.toString()})(${JSON.stringify(settingsPath)}, require("node:fs"))) {`,
        '  console.log(JSON.stringify({ status: "pasted", mtimeMs: null }));',
        '} else {',
        program,
        '}',
    ].join('\n');
}
