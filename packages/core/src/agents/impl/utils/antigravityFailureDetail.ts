/**
 * The provider's own failure in an Antigravity run's stderr.
 *
 * Antigravity's stderr also holds the entrypoint's diagnostics (credential
 * checks, a missing GH_TOKEN, ownership fixes, a config directory listing) and
 * any repository setup output, all written before agy starts. Reviews show the
 * first line of a failure, so one of those lines would replace the real cause.
 * The entrypoint prints {@link ANTIGRAVITY_AGENT_START_MARKER} right before it
 * starts agy: only what follows the marker is the provider's. Images built
 * before the marker existed are handled by dropping known entrypoint lines.
 */

/** Kept in sync with ANTIGRAVITY_AGENT_START_MARKER in scripts/antigravity-entrypoint.sh. */
export const ANTIGRAVITY_AGENT_START_MARKER = 'ProPR: starting the Antigravity CLI';

const MAX_DETAIL_LINES = 40;
const MAX_DETAIL_CHARS = 4000;

/** Lines scripts/antigravity-entrypoint.sh and the repository setup wrapper print themselves. */
const ENTRYPOINT_LINE_PATTERNS: readonly RegExp[] = [
    /^Warning: GH_TOKEN environment variable not set\.?$/,
    /^GitHub operations may fail$/,
    /^GitHub token not provided to this run/,
    /^GitHub token detected/,
    /^GitHub CLI will use GH_TOKEN/,
    /^Using disposable Antigravity runtime state$/,
    /^Configured (?:run MCP servers for Antigravity|confined repository scout MCP permissions)$/,
    /^Antigravity config directory mounted at /,
    /^Contents of \S+:?$/,
    // `ls -la` of the config directory.
    /^total \d+$/,
    /^[-dlcbps][-rwxsStT]{9}[.+@]?\s/,
    /^Creating missing directory: /,
    /^Could not create .* \(permission issue\)$/,
    /^Fixing ownership of Antigravity config files/,
    /^Could not change ownership$/,
    /^WARNING: Antigravity config directory not mounted/,
    /^Antigravity authentication-related configuration found$/,
    /^Warning: no obvious Antigravity authentication files found/,
    /^Ensure the Antigravity config directory is properly mounted/,
    /^agy stores its login in the OS keyring/,
    /^Git safe directory config already set$/,
    /^Setting up GitHub CLI wrapper/,
    /^Running as correct user/,
    /^Workspace ownership is correct$/,
    /^Warning: Workspace files not owned by container user$/,
    /^This may cause permission issues during execution$/,
    /^Warning: Running as UID \d+ instead of expected 1000$/,
    /^Skipping workspace chown/,
    // The command echo spans lines: the shell command carries a newline.
    /^Executing command: /,
    /^exec agy /,
    /^Switching to node user/,
    /^Running ProPR repo setup hook: /,
    /^ProPR repo setup hook completed$/,
    // Written after the task, during the credential and transcript write-back.
    /^Warning: no Antigravity transcript found to export$/,
    /^Warning: could not export transient Antigravity transcript$/,
    /^Warning: could not sync refreshed Antigravity state file /,
    /^Antigravity host token changed during the run/,
];

function isEntrypointLine(line: string): boolean {
    return line === ANTIGRAVITY_AGENT_START_MARKER || ENTRYPOINT_LINE_PATTERNS.some(pattern => pattern.test(line));
}

/**
 * The meaningful part of an Antigravity run's stderr, or undefined when it
 * holds nothing but entrypoint and setup output.
 */
export function extractAntigravityFailureDetail(stderr: string | undefined): string | undefined {
    if (!stderr) return undefined;
    const lines = stderr.replace(/\r\n?/g, '\n').split('\n');
    const markerIndex = lines.map(line => line.trim()).lastIndexOf(ANTIGRAVITY_AGENT_START_MARKER);
    const relevant = (markerIndex >= 0 ? lines.slice(markerIndex + 1) : lines)
        .map(line => line.trimEnd())
        .filter(line => line.trim() && !isEntrypointLine(line.trim()));
    if (!relevant.length) return undefined;
    // Keep the start of the error (reviews show its first line) and stay bounded.
    const detail = relevant.slice(0, MAX_DETAIL_LINES).join('\n').trim();
    return detail.length > MAX_DETAIL_CHARS ? `${detail.slice(0, MAX_DETAIL_CHARS)}…` : detail;
}

/** Why an Antigravity run failed, from its stderr, never naming entrypoint output as the cause. */
export function describeAntigravityRunFailure(result: { stderr?: string; exitCode: number | null }): string {
    return extractAntigravityFailureDetail(result.stderr)
        ?? (result.exitCode === null
            ? 'Antigravity CLI stopped without an exit status or error message'
            : `Antigravity CLI exited with code ${result.exitCode} without an error message`);
}

/** An analysis failure message. Entrypoint output on stderr (a missing GH_TOKEN, say) never stands in for the provider's failure. */
export function formatAntigravityAnalysisFailure(protocolError: string | undefined, result: { stderr?: string; exitCode: number | null }, loginFailure?: string): string {
    return `Analysis failed: ${loginFailure || protocolError || describeAntigravityRunFailure(result)}`;
}

function isMarkerLine(line: string): boolean {
    return line.trim() === ANTIGRAVITY_AGENT_START_MARKER;
}

const SETUP_HOOK_START = /^Running ProPR repo setup hook: /;
const SETUP_HOOK_END = /^ProPR repo setup hook (?:completed$|failed with exit code \d+$)/;
const SETUP_HOOK_CONTINUE = /^Continuing so the agent can inspect and repair repository setup\/build issues$/;

/**
 * An Antigravity run's stdout without entrypoint output a runtime merged into
 * it, for parsing before the model's answer is extracted.
 *
 * The entrypoint prints {@link ANTIGRAVITY_AGENT_START_MARKER} right before agy
 * starts. When the marker is in stderr, stdout was never merged with the
 * entrypoint's diagnostics and is returned unchanged, even if the model quotes
 * the marker itself. Otherwise stdout is read only through its leading
 * preamble: blank lines, known entrypoint lines and the repository setup
 * hook's output. A marker there ends the preamble and everything after it is
 * agy's own output, kept verbatim even where it looks like an entrypoint line.
 * The first other line is the start of the answer, so a marker after it is the
 * model quoting it (an image older than the marker has none of its own), and
 * only the known entrypoint lines before it are dropped. JSON lines never
 * match them, so structured responses stay intact.
 */
export function stripAntigravityEntrypointOutput(stdout: string, stderr?: string): string {
    if (!stdout) return stdout;
    // Checked first: with the marker in stderr, a marker line in stdout is the model quoting it.
    if (stderr && stderr.replace(/\r\n?/g, '\n').split('\n').some(isMarkerLine)) return stdout;
    const lines = stdout.split('\n');
    let start = 0;
    let inSetupHook = false;
    for (; start < lines.length; start++) {
        const line = lines[start].trim();
        if (line === ANTIGRAVITY_AGENT_START_MARKER) return lines.slice(start + 1).join('\n');
        if (inSetupHook) {
            if (SETUP_HOOK_END.test(line)) inSetupHook = false;
            continue;
        }
        if (SETUP_HOOK_START.test(line)) {
            inSetupHook = true;
            continue;
        }
        if (line && !isEntrypointLine(line) && !SETUP_HOOK_CONTINUE.test(line)) break;
    }
    return start === 0 ? stdout : lines.slice(start).join('\n');
}
